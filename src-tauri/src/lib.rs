mod ai;
mod ai_tools;
mod appmenu;
mod archive;
#[cfg(debug_assertions)]
mod browser_bridge;
mod bulkdir;
mod chatgpt;
mod commands;
mod datatools;
#[cfg(debug_assertions)]
mod debug;
mod docs;
mod dupes;
mod fstools;
mod git;
mod images;
mod journal;
#[cfg(target_os = "macos")]
mod macwin;
mod media;
mod meta;
mod models;
#[doc(hidden)] // public only for examples/office_pdf.rs
pub mod officepdf;
mod packfilter;
mod pdf;
mod pdftools;
mod prefs;
mod printing;
mod remote;
mod rename;
mod rules;
mod security;
mod semantic;
mod smartfind;
mod speech;
mod terminal;
mod thumbs;
mod toolwin;
mod transfer;
mod util;
mod vision;
mod watch;
mod window;
mod winstate;

use commands::{edit, fs as fs_cmd, locations, preview, system};
use journal::Journal;
use transfer::TransferManager;
use watch::WatchState;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .manage(TransferManager::default())
        .manage(Journal::default())
        .manage(WatchState::default())
        .manage(window::SharedClipboard::default())
        .manage(fs_cmd::FolderSizesState::default())
        .manage(appmenu::MenuHandles::default())
        .setup(|app| {
            // Debug builds only: file-driven eval/snapshot loop for UI
            // automation (see debug.rs). Never compiled into release.
            #[cfg(debug_assertions)]
            debug::start_poller(app.handle().clone());
            // Folder Rules: sort new files in folders that have rules.
            rules::start(app.handle().clone());
            // Servers keep their list in the config folder, fetched files in the cache.
            {
                use tauri::Manager;
                if let (Ok(config), Ok(cache)) = (app.path().app_config_dir(), app.path().app_cache_dir()) {
                    remote::init(config, cache);
                }
            }
            // The menu bar: File, Edit, View, Go, Tools… (appmenu.rs).
            if let Err(e) = appmenu::install(app.handle()) {
                eprintln!("menu bar: {e}");
            }
            // The configured window starts hidden (tauri.conf.json) so it can
            // be put where the user left the last one before it appears.
            #[allow(unused_mut)]
            let mut show_main = true;
            // Debug builds only, opt-in via FILES_BROWSER_BRIDGE: serve the
            // backend over localhost so the UI can run in a plain browser
            // (see browser_bridge.rs).
            #[cfg(debug_assertions)]
            if let Some(port) = browser_bridge::configured_port() {
                browser_bridge::start(app.handle().clone(), port);
                // The backend keeps one directory watcher; keep the native
                // window hidden so it stays idle and the browser tab owns it.
                if std::env::var_os("FILES_BROWSER_BRIDGE_SHOW_WINDOW").is_none() {
                    show_main = false;
                }
            }
            {
                use tauri::Manager;
                if let Some(w) = app.get_webview_window("main") {
                    winstate::restore(&w);
                    winstate::track(&w);
                    if show_main {
                        let _ = w.show();
                        let _ = w.set_focus();
                    }
                }
            }
            // Evict old thumbnails in the background so a big disk cache
            // never delays startup.
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                use tauri::Manager;
                if let Ok(dir) = handle.path().app_cache_dir() {
                    thumbs::prune_thumb_cache(
                        &dir.join("thumbs"),
                        256 * 1024 * 1024,
                        192 * 1024 * 1024,
                    );
                }
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            // Listing and metadata
            fs_cmd::list_directory,
            fs_cmd::path_exists,
            fs_cmd::free_names,
            fs_cmd::parent_path,
            fs_cmd::get_item_info,
            fs_cmd::get_total_size,
            fs_cmd::volume_space,
            fs_cmd::folder_sizes,
            fs_cmd::cancel_folder_sizes,
            // Mutations
            fs_cmd::create_folder,
            fs_cmd::create_file,
            fs_cmd::rename_item,
            // Servers and cloud storage (remote/)
            remote::remote_connections,
            remote::remote_open,
            remote::remote_connect,
            remote::remote_disconnect,
            remote::remote_remove,
            remote::remote_delete,
            remote::remote_fetch,
            fs_cmd::trash_items,
            fs_cmd::copy_item,
            fs_cmd::move_item,
            fs_cmd::transfer_items,
            // Transfer engine (progress, pause, cancel, conflicts)
            transfer::start_transfer,
            transfer::pause_transfer,
            transfer::resume_transfer,
            transfer::cancel_transfer,
            transfer::resolve_transfer_conflict,
            // Undo journal
            journal::journal_record,
            journal::journal_state,
            journal::undo_op,
            journal::redo_op,
            // Filesystem watching
            watch::watch_dir,
            watch::unwatch_dir,
            // Archives
            archive::compress_items,
            archive::extract_archive,
            archive::extract_archive_member,
            archive::analyze_archive,
            packfilter::pack_plan,
            fstools::space_usage,
            fstools::find_large_old,
            fstools::organize_folder,
            fstools::compare_folders,
            fstools::sync_copy,
            fstools::export_file_list,
            fstools::split_file,
            fstools::join_parts,
            fstools::make_link,
            fstools::toggle_tag,
            fstools::clear_tags,
            fstools::add_tags,
            fstools::set_file_dates,
            fstools::encrypt_to_dmg,
            fstools::remove_quarantine,
            fstools::is_quarantined,
            fstools::choose_folder,
            fstools::choose_files,
            datatools::data_convert,
            datatools::data_preview,
            datatools::data_format,
            datatools::data_validate,
            datatools::text_stats,
            datatools::text_info,
            datatools::text_convert,
            datatools::replace_in_files,
            datatools::markdown_export,
            datatools::rich_text_to_pdf,
            // Git
            git::git_status,
            git::git_log,
            git::git_commit_detail,
            git::git_branches,
            git::git_checkout,
            // Terminals & agent launchers
            terminal::list_terminals,
            terminal::launch_in_terminal,
            terminal::check_commands,
            // Local tool utilities (PDF / images / dupes / batch rename)
            pdf::pdf_merge,
            pdf::pdf_extract,
            pdf::pdf_rotate,
            pdf::pdf_compress,
            pdf::pdf_organize,
            pdf::pdf_compose,
            pdf::pdf_text,
            pdf::pdf_page_count,
            pdf::pdf_detect_sensitive,
            pdf::pdf_redact,
            pdf::pdf_to_images,
            pdf::images_to_pdf,
            pdftools::pdf_info,
            pdftools::pdf_split,
            pdftools::pdf_protect,
            pdftools::pdf_unlock,
            pdftools::pdf_stamp,
            pdftools::pdf_sign,
            pdftools::pdf_flatten,
            pdftools::pdf_grayscale,
            pdftools::pdf_page_image,
            pdftools::pdf_page_text,
            printing::printers,
            printing::print_open_settings,
            printing::print_sources,
            printing::print_render,
            printing::print_send,
            printing::print_dialog,
            pdftools::pdf_crop,
            pdftools::pdf_export_text,
            pdftools::pdf_form_fields,
            pdftools::pdf_form_fill,
            images::image_convert,
            images::image_compress,
            images::image_strip_metadata,
            images::image_transform,
            images::image_size,
            images::image_save_edited,
            images::image_make_icon,
            images::file_data_uri,
            images::qr_generate,
            images::qr_preview,
            vision::qr_read,
            dupes::find_duplicates,
            rename::rename_preview,
            rename::apply_renames,
            // Security & integrity
            security::hash_file,
            security::verify_hash,
            security::secure_delete,
            // Document conversion & comparison
            docs::detect_tools,
            docs::document_text,
            docs::convert_to_pdf,
            docs::doc_compare,
            // Vision OCR & background removal
            vision::ocr_extract,
            vision::ocr_searchable_pdf,
            vision::image_remove_background,
            // Media tools (ffmpeg)
            media::media_probe,
            media::media_tools_available,
            media::media_convert,
            media::media_compress,
            media::media_trim,
            media::media_extract_audio,
            media::video_to_gif,
            media::video_extract_frames,
            media::media_transform,
            media::media_compress_to_size,
            media::media_join,
            media::media_burn_subtitles,
            media::media_ringtone,
            media::media_waveform,
            // Metadata & sharing
            meta::file_metadata,
            meta::sanitize_file,
            meta::share_files,
            // AI assistant (Sign in with ChatGPT + agent CLIs)
            ai::ai_agents,
            ai::ai_ask,
            ai::ai_cancel,
            ai_tools::ai_suggest_names,
            ai_tools::ai_suggest_tags,
            ai_tools::ai_ask_folder,
            rules::rules_get,
            rules::rules_set,
            rules::rules_activity,
            rules::rules_preview,
            rules::rules_apply,
            rules::rules_accept,
            rules::rules_dismiss,
            rules::rules_undo,
            semantic::semantic_search,
            smartfind::smart_find,
            smartfind::smart_find_warm,
            chatgpt::chatgpt_status,
            chatgpt::chatgpt_sign_in,
            chatgpt::chatgpt_cancel_sign_in,
            chatgpt::chatgpt_sign_out,
            chatgpt::chatgpt_models,
            chatgpt::chatgpt_set_model,
            chatgpt::chatgpt_ack_welcome,
            chatgpt::chatgpt_open_usage,
            // Thumbnails + Spotlight
            thumbs::thumbnail,
            thumbs::content_search,
            // Speech transcription
            speech::transcribe_file,
            // Preview panel
            preview::read_text_preview,
            preview::quicklook_preview,
            // Editing
            edit::write_text_file,
            // Sidebar locations
            locations::get_quick_locations,
            locations::get_volumes,
            locations::get_cloud_locations,
            locations::get_home_dir,
            locations::eject_volume,
            // External applications
            system::open_file,
            system::apps_for_file,
            system::open_with,
            system::choose_application,
            system::open_in_terminal,
            system::open_external,
            // Menu bar
            appmenu::menu_sync,
            prefs::set_app_theme,
            prefs::default_folder_app,
            appmenu::menu_native_edit,
            // Windows & shared clipboard
            window::open_new_window,
            window::quicklook_open,
            window::quicklook_close,
            window::quicklook_reveal,
            // Tool dialogs in their own windows
            toolwin::tool_window_open,
            toolwin::tool_window_ready,
            toolwin::tool_window_reveal,
            toolwin::tool_window_fit,
            toolwin::tool_window_close,
            toolwin::tool_window_prewarm,
            window::clipboard_set,
            window::clipboard_get,
            // Dev tools (debug builds only)
            #[cfg(debug_assertions)]
            debug::debug_snapshot,
            #[cfg(debug_assertions)]
            debug::debug_eval,
            // Native drag & drop
            system::start_file_drag,
            system::current_modifiers,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| match event {
            // Dock click with no windows → open one (Finder behaviour).
            tauri::RunEvent::Reopen { has_visible_windows, .. } => {
                if !has_visible_windows {
                    let _ = window::spawn_window(app, Some(&window::home_dir().to_string_lossy()));
                }
            }
            // "Open With → Files" on a folder (or any file — open its parent).
            tauri::RunEvent::Opened { urls } => {
                for url in urls {
                    let Ok(p) = url.to_file_path() else { continue };
                    let dir = if p.is_dir() { p } else {
                        p.parent().map(|x| x.to_path_buf()).unwrap_or(p)
                    };
                    let _ = window::spawn_window(app, Some(&dir.to_string_lossy()));
                }
            }
            _ => {}
        });
}
