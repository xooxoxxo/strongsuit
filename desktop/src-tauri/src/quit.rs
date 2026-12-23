//! Quitting waits for edits still being saved. The window tells us when it has
//! any; only then is a close or quit held back and handed to it, so with
//! nothing queued, or a window that never loaded, quitting is the system's own.

use std::sync::atomic::{AtomicBool, Ordering};

use tauri::menu::{Menu, MenuEvent, MenuItem, MenuItemKind};
use tauri::{AppHandle, Emitter, Manager, Runtime, Window, WindowEvent};

/// Whether the window has edits queued and not yet written.
#[derive(Default)]
pub struct Unsaved(AtomicBool);

#[tauri::command]
pub fn set_unsaved(state: tauri::State<'_, Unsaved>, unsaved: bool) {
    state.0.store(unsaved, Ordering::SeqCst);
}

/// Whether a quit has to wait. If so the window has been asked to save first.
const ASKED: &str = "quit-requested";

pub fn hold<R: Runtime>(app: &AppHandle<R>) -> bool {
    if !app.state::<Unsaved>().0.load(Ordering::SeqCst) {
        return false;
    }
    // The "Saving…" line has to be seen. Failing to raise the window is no reason to stay.
    if let Some(window) = app.webview_windows().values().next() {
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
    // If the question cannot even be sent, quit. A window that is frozen still gets it.
    app.emit(ASKED, ()).is_ok()
}

/// What the window calls when it has saved, or the user quits anyway.
#[tauri::command]
pub fn quit<R: Runtime>(app: AppHandle<R>) {
    app.exit(0);
}

/// Closing the window, also with Cmd+W.
pub fn on_window_event<R: Runtime>(window: &Window<R>, event: &WindowEvent) {
    if let WindowEvent::CloseRequested { api, .. } = event {
        if hold(window.app_handle()) {
            api.prevent_close();
        }
    }
}

const QUIT: &str = "quit";

/// The default menu with our own Quit. The predefined one calls AppKit's
/// `terminate:`, which ends the process without an event we could hold.
pub fn menu<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    let menu = Menu::default(app)?;
    if let Some(MenuItemKind::Submenu(first)) = menu.items()?.into_iter().next() {
        // Quit is the last item of the app's own submenu.
        first.remove_at(first.items()?.len() - 1)?;
        let name = &app.package_info().name;
        let quit = MenuItem::with_id(app, QUIT, format!("Quit {name}"), true, Some("CmdOrCtrl+Q"))?;
        first.append(&quit)?;
    }
    Ok(menu)
}

pub fn on_menu_event<R: Runtime>(app: &AppHandle<R>, event: MenuEvent) {
    if event.id() == QUIT && !hold(app) {
        app.exit(0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use tauri::test::mock_app;
    use tauri::Listener;

    fn app() -> (tauri::App<tauri::test::MockRuntime>, mpsc::Receiver<()>) {
        let app = mock_app();
        app.manage(Unsaved::default());
        let (send, asked) = mpsc::channel();
        app.listen_any(ASKED, move |_| send.send(()).unwrap());
        (app, asked)
    }

    #[test]
    fn nothing_unsaved_quits_at_once() {
        let (app, asked) = app();
        assert!(!hold(app.handle()));
        assert!(asked.try_recv().is_err());
    }

    #[test]
    fn unsaved_edits_hold_the_quit_and_ask_the_window() {
        let (app, asked) = app();
        set_unsaved(app.state(), true);
        assert!(hold(app.handle()));
        assert!(asked.try_recv().is_ok());
        set_unsaved(app.state(), false);
        assert!(!hold(app.handle()));
    }
}
