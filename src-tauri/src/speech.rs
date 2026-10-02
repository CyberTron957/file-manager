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

    type Transcript = Result<String, String>;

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
    pub fn transcribe(path: &Path) -> Result<String, String> {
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
                    if let Some(r) = unsafe { result.as_ref() } {
                        if unsafe { r.isFinal() } {
                            let text = unsafe {
                                r.bestTranscription().formattedString().to_string()
                            };
                            let _ = tx.send(Ok(text));
                        }
                    }
                    if let Some(e) = unsafe { err.as_ref() } {
                        let _ = tx.send(Err(unsafe {
                            e.localizedDescription().to_string()
                        }));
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
                        unsafe { task.cancel() };
                        return r;
                    }
                    Err(mpsc::TryRecvError::Empty) => {
                        if start.elapsed() > Duration::from_secs(180) {
                            unsafe { task.cancel() };
                            return Err("transcription timed out".into());
                        }
                        std::thread::sleep(Duration::from_millis(100));
                    }
                    Err(e) => {
                        unsafe { task.cancel() };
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
    pub fn transcribe(_: &Path) -> Result<String, String> {
        Err("transcription is macOS-only".into())
    }
}

/// Transcribe an audio/video file → text. Writes `<stem> transcript.txt`
/// next to the source when `save` is true; returns the text either way.
#[command]
pub async fn transcribe_file(path: String, save: bool) -> Result<String, String> {
    let p = PathBuf::from(&path);
    if !p.is_file() {
        return Err("not a file".into());
    }
    blocking(move || {
        let text = imp::transcribe(&p)?;
        if save && !text.trim().is_empty() {
            let dest = unique_dest(
                p.parent().unwrap_or(&p),
                &format!("{} transcript.txt", stem_of(&p)),
            );
            std::fs::write(&dest, &text).map_err(|e| e.to_string())?;
        }
        Ok(text)
    })
    .await
}
