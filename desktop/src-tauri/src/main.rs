// No console window on Windows release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod quit;
mod suit;

fn main() {
    tauri::Builder::default()
        .manage(quit::Unsaved::default())
        .menu(quit::menu)
        .on_menu_event(quit::on_menu_event)
        .on_window_event(quit::on_window_event)
        .invoke_handler(tauri::generate_handler![
            suit::suit,
            quit::set_unsaved,
            quit::quit
        ])
        .run(tauri::generate_context!())
        .expect("error while running Strongsuit");
}
