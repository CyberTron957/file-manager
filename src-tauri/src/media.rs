//! Media tools backed by an installed ffmpeg/ffprobe — video/audio
//! conversion & compression, trimming, audio extraction, GIF creation and
//! frame extraction. All outputs are new files (journaled as creates);
//! when ffmpeg isn't on PATH every command returns a clear "install
//! ffmpeg" error and the UI hides the actions.

use crate::util::{blocking, unique_dest};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::process::Command;
use tauri::command;

fn find_bin(name: &str) -> Option<PathBuf> {
    for dir in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"] {
        let p = Path::new(dir).join(name);
        if p.exists() {
            return Some(p);
        }
    }
    if let Some(path_var) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_var) {
            let p = dir.join(name);
            if p.exists() {
                return Some(p);
            }
        }
    }
    None
}

fn ffmpeg() -> Result<PathBuf, String> {
    find_bin("ffmpeg").ok_or_else(|| {
        "ffmpeg not found — install it with `brew install ffmpeg` to enable media tools".to_string()
    })
}

fn ffprobe() -> Result<PathBuf, String> {
    find_bin("ffprobe").ok_or_else(|| {
        "ffprobe not found — install it with `brew install ffmpeg` to enable media tools".to_string()
    })
}

fn stem_of(path: &Path) -> String {
    path.file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "media".into())
}

fn dest_for(source: &Path, suffix: &str, ext: &str) -> PathBuf {
    let dir = source.parent().unwrap_or(source);
    unique_dest(dir, &dest_name(&stem_of(source), suffix, ext))
}

/// `"{stem} {suffix}.{ext}"`, or `"{stem}.{ext}"` when there is no suffix
/// (a format conversion only changes the extension; `unique_dest` still
/// resolves a clash with the source).
fn dest_name(stem: &str, suffix: &str, ext: &str) -> String {
    if suffix.is_empty() {
        format!("{stem}.{ext}")
    } else {
        format!("{stem} {suffix}.{ext}")
    }
}

/// Run ffmpeg, treating exit status + stderr as the error channel.
fn run(bin: &Path, args: &[String]) -> Result<(), String> {
    let out = Command::new(bin)
        .args(args)
        .arg("-hide_banner")
        .arg("-loglevel")
        .arg("error")
        .output()
        .map_err(|e| format!("could not launch {}: {e}", bin.display()))?;
    if out.status.success() {
        Ok(())
    } else {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        Err(if err.is_empty() {
            format!("{} exited with {}", bin.display(), out.status)
        } else {
            err
        })
    }
}

// ─── probe ───────────────────────────────────────────────────

#[derive(Serialize, Clone, Debug)]
pub struct MediaInfo {
    pub duration_secs: f64,
    pub size: u64,
    pub bitrate: u64,
    pub width: u32,
    pub height: u32,
    pub video_codec: String,
    pub audio_codec: String,
    pub format_name: String,
}

fn probe(path: &Path) -> Result<MediaInfo, String> {
    let out = Command::new(ffprobe()?)
        .args([
            "-v", "quiet",
            "-print_format", "json",
            "-show_format",
            "-show_streams",
        ])
        .arg(path)
        .output()
        .map_err(|e| format!("ffprobe failed: {e}"))?;
    if !out.status.success() {
        return Err("ffprobe could not read this file".into());
    }
    let v: serde_json::Value =
        serde_json::from_slice(&out.stdout).map_err(|e| e.to_string())?;

    let fmt = &v["format"];
    let duration = fmt["duration"]
        .as_str()
        .and_then(|s| s.parse().ok())
        .unwrap_or(0.0);
    let size = fmt["size"].as_str().and_then(|s| s.parse().ok()).unwrap_or(0);
    let bitrate = fmt["bit_rate"].as_str().and_then(|s| s.parse().ok()).unwrap_or(0);

    let mut info = MediaInfo {
        duration_secs: duration,
        size,
        bitrate,
        width: 0,
        height: 0,
        video_codec: String::new(),
        audio_codec: String::new(),
        format_name: fmt["format_name"].as_str().unwrap_or("").to_string(),
    };
    if let Some(streams) = v["streams"].as_array() {
        for s in streams {
            match s["codec_type"].as_str() {
                Some("video") if info.video_codec.is_empty() => {
                    info.video_codec = s["codec_name"].as_str().unwrap_or("").to_string();
                    info.width = s["width"].as_u64().unwrap_or(0) as u32;
                    info.height = s["height"].as_u64().unwrap_or(0) as u32;
                }
                Some("audio") if info.audio_codec.is_empty() => {
                    info.audio_codec = s["codec_name"].as_str().unwrap_or("").to_string();
                }
                _ => {}
            }
        }
    }
    Ok(info)
}

#[command]
pub async fn media_probe(path: String) -> Result<MediaInfo, String> {
    let p = PathBuf::from(&path);
    blocking(move || probe(&p)).await
}

#[command]
pub async fn media_tools_available() -> Result<bool, String> {
    Ok(find_bin("ffmpeg").is_some())
}

// ─── convert / compress ──────────────────────────────────────

/// Format → (extension, extra args). Container-level transmux when codecs
/// already fit is intentionally not attempted — re-encoding is the common
/// case users want (smaller file, different codec support).
fn convert_args(format: &str) -> Result<(&'static str, Vec<&'static str>), String> {
    Ok(match format {
        "mp4" => ("mp4", vec!["-c:v", "libx264", "-preset", "medium", "-crf", "23", "-c:a", "aac", "-movflags", "+faststart"]),
        "mp4-h265" => ("mp4", vec!["-c:v", "libx265", "-preset", "medium", "-crf", "28", "-tag:v", "hvc1", "-c:a", "aac", "-movflags", "+faststart"]),
        "webm" => ("webm", vec!["-c:v", "libvpx-vp9", "-crf", "32", "-b:v", "0", "-c:a", "libopus"]),
        "mkv" => ("mkv", vec!["-c:v", "libx264", "-preset", "medium", "-crf", "23", "-c:a", "aac"]),
        "mov" => ("mov", vec!["-c:v", "libx264", "-preset", "medium", "-crf", "23", "-c:a", "aac"]),
        "mp3" => ("mp3", vec!["-vn", "-c:a", "libmp3lame", "-q:a", "4"]),
        "m4a" => ("m4a", vec!["-vn", "-c:a", "aac", "-b:a", "192k"]),
        "wav" => ("wav", vec!["-vn", "-c:a", "pcm_s16le"]),
        "flac" => ("flac", vec!["-vn", "-c:a", "flac"]),
        "ogg" => ("ogg", vec!["-vn", "-c:a", "libvorbis", "-q:a", "5"]),
        other => return Err(format!("unsupported target format \"{other}\"")),
    })
}

#[command]
pub async fn media_convert(path: String, format: String) -> Result<String, String> {
    let p = PathBuf::from(&path);
    if !p.is_file() {
        return Err("not a file".into());
    }
    blocking(move || {
        let (ext, extra) = convert_args(&format)?;
        let dest = dest_for(&p, "", ext);
        let mut args = vec!["-y".to_string(), "-i".to_string(), p.display().to_string()];
        args.extend(extra.iter().map(|s| s.to_string()));
        args.push(dest.display().to_string());
        run(&ffmpeg()?, &args)?;
        Ok(dest.display().to_string())
    })
    .await
}

/// CRF-based recompress. crf 23 = balanced; higher = smaller/lower quality.
#[command]
pub async fn media_compress(path: String, crf: u32) -> Result<String, String> {
    let p = PathBuf::from(&path);
    if !p.is_file() {
        return Err("not a file".into());
    }
    let crf = crf.clamp(18, 40);
    blocking(move || {
        let dest = dest_for(&p, "compressed", "mp4");
        let args = vec![
            "-y".to_string(), "-i".to_string(), p.display().to_string(),
            "-c:v".to_string(), "libx264".to_string(),
            "-preset".to_string(), "slow".to_string(),
            "-crf".to_string(), crf.to_string(),
            "-c:a".to_string(), "aac".to_string(),
            "-b:a".to_string(), "128k".to_string(),
            "-movflags".to_string(), "+faststart".to_string(),
            dest.display().to_string(),
        ];
        run(&ffmpeg()?, &args)?;
        Ok(dest.display().to_string())
    })
    .await
}

// ─── trim ────────────────────────────────────────────────────

/// Cut [start, end] (seconds) into a new file. Uses stream copy for speed
/// (keyframe-accurate); callers wanting frame-exact cuts re-encode instead.
#[command]
pub async fn media_trim(path: String, start: f64, end: f64) -> Result<String, String> {
    let p = PathBuf::from(&path);
    if !p.is_file() || start < 0.0 || end <= start {
        return Err("bad trim range".into());
    }
    blocking(move || {
        let ext = p.extension().map(|e| e.to_string_lossy().to_string()).unwrap_or_else(|| "mp4".into());
        let dest = dest_for(&p, "trimmed", &ext);
        let args = vec![
            "-y".to_string(),
            "-ss".to_string(), format!("{start:.3}"),
            "-to".to_string(), format!("{end:.3}"),
            "-i".to_string(), p.display().to_string(),
            "-c".to_string(), "copy".to_string(),
            "-avoid_negative_ts".to_string(), "make_zero".to_string(),
            dest.display().to_string(),
        ];
        run(&ffmpeg()?, &args)?;
        // A stream copy can only cut at keyframes; in a clip with few of them
        // the "trim" can come back as nearly the whole file. When it misses
        // by more than half a second, cut exactly by re-encoding instead.
        let want = end - start;
        let got = probe(&dest).map(|i| i.duration_secs).unwrap_or(want);
        let reencodable = matches!(ext.to_lowercase().as_str(), "mp4" | "mov" | "m4v" | "mkv");
        if (got - want).abs() > 0.5 && reencodable {
            let has_video = probe(&p).map(|i| !i.video_codec.is_empty()).unwrap_or(true);
            let mut exact = vec![
                "-y".to_string(),
                "-ss".to_string(), format!("{start:.3}"),
                "-i".to_string(), p.display().to_string(),
                "-t".to_string(), format!("{want:.3}"),
            ];
            if has_video {
                exact.extend(["-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p"].map(String::from));
            }
            exact.extend(["-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart"].map(String::from));
            exact.push(dest.display().to_string());
            run(&ffmpeg()?, &exact)?;
        }
        Ok(dest.display().to_string())
    })
    .await
}

// ─── audio extraction ────────────────────────────────────────

#[command]
pub async fn media_extract_audio(path: String, format: String) -> Result<String, String> {
    let p = PathBuf::from(&path);
    if !p.is_file() {
        return Err("not a file".into());
    }
    blocking(move || {
        let (ext, extra) = convert_args(&format)?;
        if !["mp3", "m4a", "wav", "flac", "ogg"].contains(&ext) {
            return Err(format!("\"{format}\" isn't an audio format"));
        }
        let dest = dest_for(&p, "audio", ext);
        let mut args = vec!["-y".to_string(), "-i".to_string(), p.display().to_string()];
        args.extend(extra.iter().map(|s| s.to_string()));
        args.push(dest.display().to_string());
        run(&ffmpeg()?, &args)?;
        Ok(dest.display().to_string())
    })
    .await
}

// ─── GIF + frames ────────────────────────────────────────────

/// High-quality GIF via the palettegen/paletteuse two-pass.
#[command]
pub async fn video_to_gif(path: String, fps: u32, width: u32) -> Result<String, String> {
    let p = PathBuf::from(&path);
    if !p.is_file() {
        return Err("not a file".into());
    }
    let fps = fps.clamp(1, 30);
    let width = width.clamp(64, 1920);
    blocking(move || {
        let ff = ffmpeg()?;
        let palette = std::env::temp_dir().join(format!("fm-palette-{}.png", std::process::id()));
        let pal = palette.display().to_string();
        let src = p.display().to_string();
        let filters = format!("fps={fps},scale={width}:-1:flags=lanczos");

        run(&ff, &[
            "-y".into(), "-i".into(), src.clone(),
            "-vf".into(), format!("{filters},palettegen"),
            pal.clone(),
        ])?;
        let dest = dest_for(&p, "", "gif");
        let r = run(&ff, &[
            "-y".into(), "-i".into(), src, "-i".into(), pal.clone(),
            "-lavfi".into(), format!("{filters} [x]; [x][1:v] paletteuse"),
            dest.display().to_string(),
        ]);
        let _ = std::fs::remove_file(&palette);
        r?;
        Ok(dest.display().to_string())
    })
    .await
}

/// Extract a frame at `at_secs` (PNG), or every `every_secs` when > 0 into
/// a sibling folder of numbered JPEGs.
#[command]
pub async fn video_extract_frames(
    path: String,
    at_secs: f64,
    every_secs: f64,
) -> Result<Vec<String>, String> {
    let p = PathBuf::from(&path);
    if !p.is_file() || at_secs < 0.0 {
        return Err("bad frame request".into());
    }
    blocking(move || {
        let ff = ffmpeg()?;
        if every_secs > 0.0 {
            let dir = unique_dest(
                p.parent().unwrap_or(&p),
                &format!("{} frames", stem_of(&p)),
            );
            std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            let pattern = dir.join("frame-%04d.jpg").display().to_string();
            run(&ff, &[
                "-y".into(), "-i".into(), p.display().to_string(),
                "-vf".into(), format!("fps=1/{every_secs}"),
                "-q:v".to_string(), "3".into(),
                pattern,
            ])?;
            let mut files: Vec<String> = std::fs::read_dir(&dir)
                .map_err(|e| e.to_string())?
                .filter_map(|e| e.ok().map(|e| e.path().display().to_string()))
                .collect();
            files.sort();
            files.insert(0, dir.display().to_string());
            Ok(files)
        } else {
            let dest = dest_for(&p, &format!("{:.1}s", at_secs), "png");
            run(&ff, &[
                "-y".into(),
                "-ss".into(), format!("{at_secs:.3}"),
                "-i".into(), p.display().to_string(),
                "-frames:v".to_string(), "1".into(),
                dest.display().to_string(),
            ])?;
            Ok(vec![dest.display().to_string()])
        }
    })
    .await
}

// ─── tests ───────────────────────────────────────────────────


// ─── more tools: size target, transforms, join, subtitles, ringtone ──

fn sv(v: &[&str]) -> Vec<String> {
    v.iter().map(|s| s.to_string()).collect()
}

/// Video containers we can re-encode into with H.264 + AAC; anything else
/// comes out as MP4.
fn video_out_ext(p: &Path) -> String {
    let ext = p.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
    match ext.as_str() {
        "mp4" | "mov" | "m4v" | "mkv" => ext,
        _ => "mp4".into(),
    }
}

fn audio_ext(p: &Path) -> String {
    let ext = p.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
    match ext.as_str() {
        "mp3" | "m4a" | "wav" | "flac" | "aac" | "ogg" | "aiff" => ext,
        _ => "m4a".into(),
    }
}

fn h264() -> Vec<String> {
    sv(&["-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p", "-movflags", "+faststart"])
}

/// atempo accepts 0.5–2.0 per stage on older ffmpeg: chain stages.
fn atempo_chain(mut f: f64) -> String {
    let mut parts = Vec::new();
    while f > 2.0 { parts.push("atempo=2.0".to_string()); f /= 2.0; }
    while f < 0.5 { parts.push("atempo=0.5".to_string()); f /= 0.5; }
    parts.push(format!("atempo={f:.4}"));
    parts.join(",")
}

#[derive(serde::Deserialize, Debug, Clone)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum MediaOp {
    Rotate { degrees: i32 },
    Flip { vertical: bool },
    /// Output height; width follows the aspect.
    Resize { height: u32 },
    Crop { x: u32, y: u32, w: u32, h: u32 },
    Mute,
    Speed { factor: f64 },
    Normalize,
}

fn transform_args(src: &Path, info: &MediaInfo, op: &MediaOp) -> Result<(String, String, Vec<String>), String> {
    let video = info.width > 0;
    let vext = video_out_ext(src);
    let need_video = |what: &str| if video { Ok(()) } else { Err(format!("{what} needs a video file")) };
    Ok(match op {
        MediaOp::Rotate { degrees } => {
            need_video("rotating")?;
            let vf = match degrees.rem_euclid(360) {
                90 => "transpose=1",
                270 => "transpose=2",
                180 => "transpose=1,transpose=1",
                _ => return Err("rotate by 90, 180 or 270 degrees".into()),
            };
            let mut a = sv(&["-vf", vf]);
            a.extend(h264());
            a.extend(sv(&["-c:a", "aac", "-b:a", "192k"]));
            ("rotated".into(), vext, a)
        }
        MediaOp::Flip { vertical } => {
            need_video("flipping")?;
            let mut a = sv(&["-vf", if *vertical { "vflip" } else { "hflip" }]);
            a.extend(h264());
            a.extend(sv(&["-c:a", "aac", "-b:a", "192k"]));
            ("flipped".into(), vext, a)
        }
        MediaOp::Resize { height } => {
            need_video("resizing")?;
            if *height < 16 { return Err("height is too small".into()); }
            let mut a = vec!["-vf".to_string(), format!("scale=-2:{}", height - height % 2)];
            a.extend(h264());
            a.extend(sv(&["-c:a", "aac", "-b:a", "160k"]));
            (format!("{height}p"), vext, a)
        }
        MediaOp::Crop { x, y, w, h } => {
            need_video("cropping")?;
            if *w < 16 || *h < 16 || x + w > info.width || y + h > info.height {
                return Err(format!("the crop must fit inside {}×{}", info.width, info.height));
            }
            let mut a = vec!["-vf".to_string(), format!("crop={}:{}:{}:{}", w - w % 2, h - h % 2, x, y)];
            a.extend(h264());
            a.extend(sv(&["-c:a", "aac", "-b:a", "192k"]));
            ("cropped".into(), vext, a)
        }
        MediaOp::Mute => {
            need_video("removing the sound")?;
            let ext = src.extension().map(|e| e.to_string_lossy().to_string()).unwrap_or_else(|| "mp4".into());
            ("muted".into(), ext, sv(&["-an", "-c:v", "copy"]))
        }
        MediaOp::Speed { factor } => {
            if !(*factor >= 0.25 && *factor <= 4.0) { return Err("speed must be between 0.25× and 4×".into()); }
            let label = format!("{}x", (factor * 100.0).round() / 100.0);
            if video {
                let mut a = vec!["-vf".to_string(), format!("setpts=PTS/{factor}")];
                if !info.audio_codec.is_empty() {
                    a.extend(["-af".to_string(), atempo_chain(*factor)]);
                    a.extend(sv(&["-c:a", "aac", "-b:a", "192k"]));
                }
                a.extend(h264());
                (label, vext, a)
            } else {
                (label, audio_ext(src), vec!["-af".to_string(), atempo_chain(*factor)])
            }
        }
        MediaOp::Normalize => {
            if info.audio_codec.is_empty() { return Err("this file has no sound".into()); }
            let mut a = sv(&["-af", "loudnorm=I=-16:TP=-1.5:LRA=11"]);
            if video {
                a.extend(sv(&["-c:v", "copy", "-c:a", "aac", "-b:a", "192k"]));
                ("normalized".into(), vext, a)
            } else {
                let ext = audio_ext(src);
                if ext == "m4a" || ext == "aac" { a.extend(sv(&["-c:a", "aac", "-b:a", "192k"])); }
                ("normalized".into(), ext, a)
            }
        }
    })
}

#[command]
pub async fn media_transform(path: String, op: MediaOp) -> Result<String, String> {
    let p = PathBuf::from(&path);
    if !p.is_file() { return Err("not a file".into()); }
    blocking(move || {
        let info = probe(&p)?;
        let (suffix, ext, extra) = transform_args(&p, &info, &op)?;
        let dest = dest_for(&p, &suffix, &ext);
        let mut args = vec!["-y".to_string(), "-i".to_string(), p.display().to_string()];
        args.extend(extra);
        args.push(dest.display().to_string());
        run(&ffmpeg()?, &args)?;
        Ok(dest.display().to_string())
    })
    .await
}

/// Bitrate plan for a size target: (video kbps, audio kbps, scale height).
fn size_plan(target_mb: f64, duration: f64, has_audio: bool, height: u32) -> Result<(u32, u32, Option<u32>), String> {
    if duration <= 0.0 { return Err("couldn't read the video's length".into()); }
    let total_kbps = target_mb * 8.0 * 1024.0 * 0.96 / duration; // 4% container overhead
    let audio = if has_audio { if total_kbps > 600.0 { 128.0 } else { 64.0 } } else { 0.0 };
    let video = total_kbps - audio;
    if video < 60.0 {
        let min_mb = ((60.0 + audio) * duration / 8.0 / 1024.0 / 0.96).ceil();
        return Err(format!("{target_mb} MB is too small for {:.0} s of video — try at least {min_mb} MB", duration));
    }
    // Low bitrates look better at a lower resolution.
    let scale = if video < 400.0 && height > 480 { Some(480) } else if video < 1000.0 && height > 720 { Some(720) } else if video < 2500.0 && height > 1080 { Some(1080) } else { None };
    Ok((video as u32, audio as u32, scale))
}

/// Re-encode to land just under `target_mb` (two-pass H.264), the "must be
/// under 25 MB" case. Audio-only files get an AAC bitrate that fits.
#[command]
pub async fn media_compress_to_size(path: String, target_mb: f64) -> Result<String, String> {
    let p = PathBuf::from(&path);
    if !p.is_file() { return Err("not a file".into()); }
    blocking(move || {
        let info = probe(&p)?;
        let bin = ffmpeg()?;
        let src = p.display().to_string();
        if info.width == 0 {
            let kbps = ((target_mb * 8.0 * 1024.0 * 0.96 / info.duration_secs.max(0.1)) as u32).clamp(24, 320);
            let dest = dest_for(&p, &format!("{target_mb}MB"), "m4a");
            run(&bin, &[sv(&["-y", "-i"]), vec![src, "-vn".into(), "-c:a".into(), "aac".into(), "-b:a".into(), format!("{kbps}k"), dest.display().to_string()]].concat())?;
            return Ok(dest.display().to_string());
        }
        let (vk, ak, scale) = size_plan(target_mb, info.duration_secs, !info.audio_codec.is_empty(), info.height)?;
        let dest = dest_for(&p, &format!("{target_mb}MB"), "mp4");
        let log = std::env::temp_dir().join(format!("fm-2pass-{}", std::process::id()));
        let log_s = log.display().to_string();
        let mut common = sv(&["-c:v", "libx264", "-preset", "medium", "-pix_fmt", "yuv420p"]);
        common.extend(["-b:v".to_string(), format!("{vk}k"), "-passlogfile".to_string(), log_s.clone()]);
        if let Some(h) = scale { common.extend(["-vf".to_string(), format!("scale=-2:{h}")]); }
        let mut pass1 = vec!["-y".to_string(), "-i".to_string(), src.clone()];
        pass1.extend(common.clone());
        pass1.extend(sv(&["-pass", "1", "-an", "-f", "mp4", "/dev/null"]));
        let r1 = run(&bin, &pass1);
        let mut pass2 = vec!["-y".to_string(), "-i".to_string(), src];
        pass2.extend(common);
        pass2.extend(sv(&["-pass", "2", "-movflags", "+faststart"]));
        if ak > 0 { pass2.extend(["-c:a".to_string(), "aac".to_string(), "-b:a".to_string(), format!("{ak}k")]); } else { pass2.push("-an".into()); }
        pass2.push(dest.display().to_string());
        let r2 = r1.and_then(|_| run(&bin, &pass2));
        for ext in ["-0.log", "-0.log.mbtree"] { let _ = std::fs::remove_file(format!("{log_s}{ext}")); }
        r2?;
        Ok(dest.display().to_string())
    })
    .await
}

/// Join clips in order. Same-format clips are joined losslessly; mixed
/// ones are re-encoded to the first clip's size.
#[command]
pub async fn media_join(paths: Vec<String>) -> Result<String, String> {
    if paths.len() < 2 { return Err("select at least two files".into()); }
    blocking(move || {
        let bin = ffmpeg()?;
        let first = PathBuf::from(&paths[0]);
        let infos: Vec<MediaInfo> = paths.iter().map(|p| probe(Path::new(p))).collect::<Result<_, _>>()?;
        let video = infos[0].width > 0;
        let ext = if video { video_out_ext(&first) } else { audio_ext(&first) };
        let dest = dest_for(&first, "joined", &ext);

        // 1) Lossless concat demuxer.
        let list = std::env::temp_dir().join(format!("fm-join-{}.txt", std::process::id()));
        let body: String = paths.iter().map(|p| format!("file '{}'\n", p.replace('\'', "'\\''"))).collect();
        std::fs::write(&list, body).map_err(|e| e.to_string())?;
        let same = infos.iter().all(|i| i.video_codec == infos[0].video_codec && i.audio_codec == infos[0].audio_codec
            && i.width == infos[0].width && i.height == infos[0].height);
        let copy = if same {
            run(&bin, &[sv(&["-y", "-f", "concat", "-safe", "0", "-i"]), vec![list.display().to_string()], sv(&["-c", "copy"]), vec![dest.display().to_string()]].concat())
        } else {
            Err("formats differ".into())
        };
        let _ = std::fs::remove_file(&list);
        if copy.is_ok() { return Ok(dest.display().to_string()); }

        // 2) Re-encode with the concat filter.
        let n = paths.len();
        let audio = infos.iter().all(|i| !i.audio_codec.is_empty());
        let mut args = vec!["-y".to_string()];
        for p in &paths { args.extend(["-i".to_string(), p.clone()]); }
        let mut graph = String::new();
        let mut inputs = String::new();
        if video {
            let (w, h) = (infos[0].width - infos[0].width % 2, infos[0].height - infos[0].height % 2);
            for i in 0..n {
                graph.push_str(&format!("[{i}:v]scale={w}:{h}:force_original_aspect_ratio=decrease,pad={w}:{h}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30,format=yuv420p[v{i}];"));
                if audio { graph.push_str(&format!("[{i}:a]aresample=48000,aformat=channel_layouts=stereo[a{i}];")); }
                inputs.push_str(&format!("[v{i}]"));
                if audio { inputs.push_str(&format!("[a{i}]")); }
            }
            graph.push_str(&format!("{inputs}concat=n={n}:v=1:a={}[v]{}", audio as u8, if audio { "[a]" } else { "" }));
            args.extend(["-filter_complex".to_string(), graph, "-map".to_string(), "[v]".to_string()]);
            if audio { args.extend(sv(&["-map", "[a]", "-c:a", "aac", "-b:a", "192k"])); }
            args.extend(h264());
        } else {
            for i in 0..n {
                graph.push_str(&format!("[{i}:a]aresample=48000,aformat=channel_layouts=stereo[a{i}];"));
                inputs.push_str(&format!("[a{i}]"));
            }
            graph.push_str(&format!("{inputs}concat=n={n}:v=0:a=1[a]"));
            args.extend(["-filter_complex".to_string(), graph, "-map".to_string(), "[a]".to_string()]);
            if ext == "m4a" { args.extend(sv(&["-c:a", "aac", "-b:a", "192k"])); }
        }
        args.push(dest.display().to_string());
        run(&bin, &args)?;
        Ok(dest.display().to_string())
    })
    .await
}

/// Escape a path for use inside an ffmpeg filter argument.
fn filter_path(p: &str) -> String {
    p.replace('\\', "\\\\\\\\").replace('\'', "\\\\\\'").replace(':', "\\\\:").replace(',', "\\\\,")
}

/// Burn a subtitle file (.srt/.vtt/.ass) into the picture.
#[command]
pub async fn media_burn_subtitles(path: String, subtitles: String) -> Result<String, String> {
    let p = PathBuf::from(&path);
    if !p.is_file() || !Path::new(&subtitles).is_file() { return Err("pick a video and a subtitle file".into()); }
    blocking(move || {
        let dest = dest_for(&p, "subtitled", &video_out_ext(&p));
        let mut args = vec!["-y".to_string(), "-i".to_string(), p.display().to_string(), "-vf".to_string(),
            format!("subtitles=filename={}", filter_path(&subtitles))];
        args.extend(h264());
        args.extend(sv(&["-c:a", "copy"]));
        args.push(dest.display().to_string());
        run(&ffmpeg()?, &args).map_err(|e| if e.contains("No such filter") {
            "this ffmpeg was built without subtitle support (libass)".to_string()
        } else { e })?;
        Ok(dest.display().to_string())
    })
    .await
}

/// An iPhone ringtone (.m4r, max 40 s) from any audio or video.
#[command]
pub async fn media_ringtone(path: String, start: f64, duration: f64) -> Result<String, String> {
    let p = PathBuf::from(&path);
    if !p.is_file() { return Err("not a file".into()); }
    blocking(move || {
        let dur = duration.clamp(1.0, 40.0);
        let dest = dest_for(&p, "ringtone", "m4r");
        let args = vec!["-y".to_string(), "-ss".to_string(), format!("{:.3}", start.max(0.0)), "-t".to_string(), format!("{dur:.3}"),
            "-i".to_string(), p.display().to_string(), "-vn".to_string(), "-c:a".to_string(), "aac".to_string(), "-b:a".to_string(),
            "192k".to_string(), "-af".to_string(), format!("afade=t=out:st={:.3}:d=1", (dur - 1.0).max(0.0)),
            "-f".to_string(), "ipod".to_string(), dest.display().to_string()];
        run(&ffmpeg()?, &args)?;
        Ok(dest.display().to_string())
    })
    .await
}

/// Peak levels (0–1) in `buckets` slices — the waveform for trimming.
#[command]
pub async fn media_waveform(path: String, buckets: usize) -> Result<Vec<f32>, String> {
    let p = PathBuf::from(&path);
    blocking(move || {
        let info = probe(&p)?;
        if info.audio_codec.is_empty() { return Err("no sound".into()); }
        let rate = if info.duration_secs > 900.0 { 800 } else if info.duration_secs > 120.0 { 2000 } else { 8000 };
        let out = Command::new(ffmpeg()?)
            .args(["-v", "quiet", "-i"]).arg(&p)
            .args(["-ac", "1", "-ar", &rate.to_string(), "-f", "s16le", "-"])
            .output().map_err(|e| e.to_string())?;
        let samples: Vec<i16> = out.stdout.chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]])).collect();
        let n = buckets.clamp(10, 4000);
        if samples.is_empty() { return Ok(vec![0.0; n]); }
        let per = (samples.len() as f64 / n as f64).max(1.0);
        let mut peaks = Vec::with_capacity(n);
        for i in 0..n {
            let a = (i as f64 * per) as usize;
            let b = (((i + 1) as f64 * per) as usize).min(samples.len());
            let m = samples.get(a..b.max(a)).map(|s| s.iter().map(|v| v.unsigned_abs()).max().unwrap_or(0)).unwrap_or(0);
            peaks.push(m as f32 / 32768.0);
        }
        Ok(peaks)
    })
    .await
}

#[cfg(test)]
mod tests {

    /// A clip with one keyframe: a stream copy can't cut inside it, so the
    /// trim has to fall back to an exact re-encode.
    #[test]
    fn trim_is_exact_even_with_one_keyframe() {
        let Ok(ff) = super::ffmpeg() else { return };
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("clip.mp4");
        let made = std::process::Command::new(&ff)
            .args(["-y", "-f", "lavfi", "-i", "testsrc=duration=6:size=160x120:rate=25", "-c:v", "libx264", "-g", "1000", "-pix_fmt", "yuv420p"])
            .arg(&src)
            .output();
        if !made.map(|o| o.status.success()).unwrap_or(false) {
            return;
        }
        let out = tauri::async_runtime::block_on(super::media_trim(src.to_string_lossy().to_string(), 3.1, 6.0)).unwrap();
        let got = super::probe(std::path::Path::new(&out)).unwrap().duration_secs;
        assert!((got - 2.9).abs() < 0.3, "asked for 2.9 s, got {got}");
    }
    #[test]
    fn plans() {
        assert_eq!(atempo_chain(1.5), "atempo=1.5000");
        assert_eq!(atempo_chain(4.0), "atempo=2.0,atempo=2.0000");
        assert_eq!(atempo_chain(0.25), "atempo=0.5,atempo=0.5000");
        let (v, a, scale) = size_plan(25.0, 60.0, true, 1080).unwrap();
        assert!(v > 2500 && v < 3500 && a == 128 && scale.is_none(), "{v} {a} {scale:?}");
        let (v, _, scale) = size_plan(8.0, 300.0, true, 1080).unwrap();
        assert!(v < 400 && scale == Some(480), "{v} {scale:?}");
        assert!(size_plan(1.0, 3600.0, true, 1080).is_err());
        assert_eq!(filter_path("/a/b:c's.srt"), "/a/b\\\\:c\\\\\\'s.srt");
    }

    use super::*;

    #[test]
    fn convert_args_covers_formats() {
        for f in ["mp4", "mp4-h265", "webm", "mkv", "mov", "mp3", "m4a", "wav", "flac", "ogg"] {
            assert!(convert_args(f).is_ok(), "{f}");
        }
        assert!(convert_args("exe").is_err());
    }

    #[test]
    fn dest_name_has_no_stray_space_without_suffix() {
        assert_eq!(dest_name("clip", "", "gif"), "clip.gif");
        assert_eq!(dest_name("clip", "trimmed", "mp4"), "clip trimmed.mp4");
    }

    #[test]
    fn dest_for_same_extension_does_not_clobber_source() {
        let dir = std::env::temp_dir().join(format!("fm-media-dest-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("clip.mp4");
        std::fs::write(&src, b"x").unwrap();
        assert_eq!(dest_for(&src, "", "webm"), dir.join("clip.webm"));
        assert_eq!(dest_for(&src, "", "mp4"), dir.join("clip copy.mp4"));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn convert_args_audio_only_for_audio() {
        let (ext, args) = convert_args("mp3").unwrap();
        assert_eq!(ext, "mp3");
        assert!(args.contains(&"-vn"));
    }
}
