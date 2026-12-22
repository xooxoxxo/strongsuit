// No console window on Windows release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod suit;

fn main() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![suit::suit])
        .run(tauri::generate_context!())
        .expect("error while running Strongsuit");
}
