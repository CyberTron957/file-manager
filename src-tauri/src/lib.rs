mod fs_ops;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            fs_ops::list_directory,
            fs_ops::get_quick_locations,
            fs_ops::get_home_dir,
            fs_ops::path_exists,
            fs_ops::parent_path,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
