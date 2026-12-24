// No console window on Windows release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod jobs;
mod links;
mod quit;
mod suit;

use tauri::Manager;

fn main() {
    tauri::Builder::default()
        .manage(quit::Unsaved::default())
        .manage(jobs::Jobs::default())
        .menu(quit::menu)
        .on_menu_event(quit::on_menu_event)
        .on_window_event(quit::on_window_event)
        .invoke_handler(tauri::generate_handler![
            suit::suit,
            jobs::start_job,
            jobs::cancel_job,
            links::open_link,
            quit::set_unsaved,
            quit::quit
        ])
        .build(tauri::generate_context!())
        .expect("error while running Strongsuit")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                app.state::<jobs::Jobs>().quit();
            }
        });
}
