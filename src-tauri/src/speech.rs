//! Speech transcription via the Speech framework — audio/video files →
//! text, optionally on-device (SFSpeechRecognizer's offline path).
//! Requires speech-recognition permission; we request it on first use and
//! surface "open Settings" errors when denied.

use crate::util::{blocking, unique_dest};
use std::path::{Path, PathBuf};
use tauri::command;

fn stem_of(path: &Path) -> String {
    path.file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "audio".into())
}

#[cfg(target_os = "macos")]
mod imp {
    use block2::RcBlock;
    use objc2::rc::autoreleasepool;
    use objc2::AllocAnyThread;
    use objc2_foundation::{NSError, NSOperationQueue, NSString, NSURL};
    use objc2_speech::{
        SFSpeechRecognitionResult, SFSpeechRecognitionTaskHint, SFSpeechRecognizer,
        SFSpeechRecognizerAuthorizationStatus, SFSpeechURLRecognitionRequest,
    };
    use std::path::Path;
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    /// Text plus timed word segments (text, start s, duration s).
    pub type Transcript = Result<(String, Vec<(String, f64, f64)>), String>;

    /// Ask for speech-recognition permission if needed. Blocks on a channel.
    fn ensure_authorized() -> Result<(), String> {
        match unsafe { SFSpeechRecognizer::authorizationStatus() } {
            SFSpeechRecognizerAuthorizationStatus::Authorized => Ok(()),
            SFSpeechRecognizerAuthorizationStatus::Denied
            | SFSpeechRecognizerAuthorizationStatus::Restricted => {
                Err("Speech recognition denied — enable it in System Settings → Privacy & Security → Speech Recognition".into())
            }
            _ => {
                let (tx, rx) = mpsc::channel::<bool>();
                let block = RcBlock::new(move |status| {
                    let _ = tx.send(status == SFSpeechRecognizerAuthorizationStatus::Authorized);
                });
                unsafe { SFSpeechRecognizer::requestAuthorization(&block) };
                match rx.recv_timeout(Duration::from_secs(60)) {
                    Ok(true) => Ok(()),
                    Ok(false) => Err("speech recognition permission denied".into()),
                    Err(_) => Err("permission request timed out".into()),
                }
            }
        }
    }

    /// Transcribe `path`. Prefers on-device recognition when the recognizer
    /// supports it (privacy + no network), falling back to server-side.
    pub fn transcribe(path: &Path) -> Transcript {
        ensure_authorized()?;
        autoreleasepool(|_| unsafe {
            let recognizer = SFSpeechRecognizer::new();
            if !recognizer.isAvailable() {
                return Err("speech recognizer unavailable right now".into());
            }
            recognizer.setDefaultTaskHint(SFSpeechRecognitionTaskHint::Dictation);
            recognizer.setQueue(&NSOperationQueue::mainQueue());
            if recognizer.supportsOnDeviceRecognition() {
                // Best effort — the request flag below asks for on-device.
            }

            let url = NSURL::fileURLWithPath(&NSString::from_str(&path.to_string_lossy()));
            let req = SFSpeechURLRecognitionRequest::initWithURL(
                SFSpeechURLRecognitionRequest::alloc(),
                &url,
            );
            req.setShouldReportPartialResults(false);
            if recognizer.supportsOnDeviceRecognition() {
                req.setRequiresOnDeviceRecognition(true);
            }

            let (tx, rx) = mpsc::channel::<Transcript>();
            let handler = RcBlock::new(
                move |result: *mut SFSpeechRecognitionResult, err: *mut NSError| {
                    if let Some(r) = result.as_ref() {
                        if r.isFinal() {
                            let best = r.bestTranscription();
                            let text = best.formattedString().to_string();
                            let segs = best
                                .segments()
                                .iter()
                                .map(|g| (g.substring().to_string(), g.timestamp(), g.duration()))
                                .collect();
                            let _ = tx.send(Ok((text, segs)));
                        }
                    }
                    if let Some(e) = err.as_ref() {
                        let _ = tx.send(Err(e.localizedDescription().to_string()));
                    }
                },
            );
            let task = recognizer
                .recognitionTaskWithRequest_resultHandler(&req, &handler);

            // Wait up to 3 minutes for the final result.
            let start = Instant::now();
            loop {
                match rx.try_recv() {
                    Ok(r) => {
                        task.cancel();
                        return r;
                    }
                    Err(mpsc::TryRecvError::Empty) => {
                        if start.elapsed() > Duration::from_secs(180) {
                            task.cancel();
                            return Err("transcription timed out".into());
                        }
                        std::thread::sleep(Duration::from_millis(100));
                    }
                    Err(e) => {
                        task.cancel();
                        return Err(e.to_string());
                    }
                }
            }
        })
    }
}

#[cfg(not(target_os = "macos"))]
mod imp {
    use std::path::Path;
    pub fn transcribe(_: &Path) -> Result<(String, Vec<(String, f64, f64)>), String> {
        Err("transcription is macOS-only".into())
    }
}

/// Transcribe an audio/video file → text. Writes `<stem> transcript.txt`
/// next to the source when `save` is true; returns the text either way.
fn srt_time(t: f64) -> String {
    let ms = (t.max(0.0) * 1000.0).round() as u64;
    format!("{:02}:{:02}:{:02},{:03}", ms / 3_600_000, (ms / 60_000) % 60, (ms / 1000) % 60, ms % 1000)
}

/// Group timed words into subtitle cues: at most ~7 words / 42 chars /
/// 4 s each, breaking early on a pause.
pub(crate) fn to_srt(segs: &[(String, f64, f64)]) -> String {
    let mut cues: Vec<(f64, f64, String)> = Vec::new();
    for (word, start, dur) in segs {
        let end = start + dur;
        let new_cue = match cues.last() {
            None => true,
            Some((s0, e0, text)) => {
                text.len() + word.len() > 42 || end - s0 > 4.0 || start - e0 > 0.8 || text.split(' ').count() >= 7
            }
        };
        if new_cue {
            cues.push((*start, end, word.clone()));
        } else if let Some(c) = cues.last_mut() {
            c.1 = end;
            c.2.push(' ');
            c.2.push_str(word);
        }
    }
    cues.iter()
        .enumerate()
        .map(|(i, (a, b, t))| format!("{}\n{} --> {}\n{}\n", i + 1, srt_time(*a), srt_time(b.max(a + 0.5)), t))
        .collect::<Vec<_>>()
        .join("\n")
}

/// Transcribe; `save` writes "<stem> transcript.txt", `format: "srt"`
/// writes "<stem>.srt" subtitles instead.
#[command]
pub async fn transcribe_file(path: String, save: bool, format: Option<String>) -> Result<String, String> {
    let p = PathBuf::from(&path);
    if !p.is_file() {
        return Err("not a file".into());
    }
    blocking(move || {
        let (text, segs) = imp::transcribe(&p)?;
        let dir = p.parent().unwrap_or(&p).to_path_buf();
        if format.as_deref() == Some("srt") {
            if segs.is_empty() {
                return Err("no speech found".into());
            }
            let dest = unique_dest(&dir, &format!("{}.srt", stem_of(&p)));
            std::fs::write(&dest, to_srt(&segs)).map_err(|e| e.to_string())?;
            return Ok(dest.to_string_lossy().to_string());
        }
        if save && !text.trim().is_empty() {
            let dest = unique_dest(&dir, &format!("{} transcript.txt", stem_of(&p)));
            std::fs::write(&dest, &text).map_err(|e| e.to_string())?;
        }
        Ok(text)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn srt_cues() {
        let segs: Vec<(String, f64, f64)> = ["hello", "there", "how", "are", "you"]
            .iter()
            .enumerate()
            .map(|(i, w)| (w.to_string(), i as f64 * 0.4, 0.3))
            .collect();
        let mut more = segs.clone();
        more.push(("again".into(), 5.0, 0.4));
        let s = to_srt(&more);
        assert!(s.starts_with("1\n00:00:00,000 --> 00:00:01,900\nhello there how are you\n"), "{s}");
        assert!(s.contains("2\n00:00:05,000 --> 00:00:05,500\nagain"), "{s}");
        assert_eq!(srt_time(3725.5), "01:02:05,500");
    }
}
