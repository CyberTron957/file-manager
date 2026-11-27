//! Convert Office and iWork files to PDF the way the app does when
//! LibreOffice isn't installed (Quick Look + WebKit), for trying it by hand:
//!
//!     cargo run --example office_pdf -- <out-dir> <file>...
//!
//! The conversion runs on a worker thread while this main thread runs the
//! run loop, as the app's does.

use std::ffi::c_void;
use std::path::PathBuf;

extern "C" {
    static kCFRunLoopDefaultMode: *const c_void;
    fn CFRunLoopRunInMode(mode: *const c_void, seconds: f64, return_after_source: u8) -> i32;
}

fn main() {
    let mut args = std::env::args().skip(1);
    let out = PathBuf::from(args.next().expect("usage: office_pdf <out-dir> <file>..."));
    let mut failed = false;
    for f in args {
        let src = PathBuf::from(&f);
        let dest = out.join(format!("{}.pdf", src.file_name().unwrap().to_string_lossy()));
        let _ = std::fs::remove_file(&dest);
        let t0 = std::time::Instant::now();
        let job = std::thread::spawn({
            let (s, d) = (src.clone(), dest.clone());
            move || tauri_app_lib::officepdf::to_pdf(&s, &d)
        });
        while !job.is_finished() {
            unsafe { CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.05, 0) };
        }
        match job.join().unwrap() {
            Ok(p) => println!("ok   {:.2}s  {} → {}", t0.elapsed().as_secs_f64(), src.display(), p.display()),
            Err(e) => { failed = true; println!("FAIL {:.2}s  {}: {e}", t0.elapsed().as_secs_f64(), src.display()) }
        }
    }
    std::process::exit(failed as i32);
}
