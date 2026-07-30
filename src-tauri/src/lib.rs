mod commands;
mod models;
mod util;

use commands::{edit, fs as fs_cmd, locations, preview, system};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            // Listing and metadata
            fs_cmd::list_directory,
            fs_cmd::path_exists,
            fs_cmd::parent_path,
            fs_cmd::get_item_info,
            fs_cmd::get_total_size,
            // Mutations
            fs_cmd::create_folder,
            fs_cmd::create_file,
            fs_cmd::rename_item,
            fs_cmd::trash_items,
            fs_cmd::copy_item,
            fs_cmd::move_item,
            fs_cmd::transfer_items,
            // Preview panel
            preview::read_text_preview,
            // Editing
            edit::write_text_file,
            // Sidebar locations
            locations::get_quick_locations,
            locations::get_volumes,
            locations::get_home_dir,
            // External applications
            system::open_file,
            system::open_in_terminal,
            system::open_external,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
