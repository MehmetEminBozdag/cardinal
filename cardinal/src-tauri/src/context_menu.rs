use tauri::{
    Manager, Webview, Window, Wry,
    menu::{ContextMenu, Menu},
};

/// A popup is a single-use menu. Tauri's built-in popup keeps the resource
/// table locked while AppKit runs a nested event loop. A second IPC request
/// for that table then blocks the main thread, including menu dismissal.
#[tauri::command]
pub(crate) async fn popup_context_menu(
    webview: Webview,
    window: Window,
    rid: u32,
) -> Result<(), String> {
    // Take ownership and release the guard *before* calling into AppKit.
    // Dropping this Arc also frees the menu if popup fails.
    let menu = webview
        .resources_table()
        .take::<Menu<Wry>>(rid)
        .map_err(|error| error.to_string())?;
    menu.popup(window).map_err(|error| error.to_string())
}
