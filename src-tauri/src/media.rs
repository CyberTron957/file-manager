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

#[cfg(test)]
mod tests {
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
