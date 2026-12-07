#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod ledger_connection;

use serde_json::Value;
use std::io::Write;
use std::os::windows::process::CommandExt;
use std::process::{Command, Stdio};
use tauri::{Manager, WindowEvent};
use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;

#[tauri::command]
async fn ledger_engine(app: tauri::AppHandle, request: Value) -> Result<Value, String> {
    let engine = app
        .path()
        .resource_dir()
        .map_err(|_| "Could not find the bookkeeping engine.")?
        .join("ledger-engine.exe");

    tauri::async_runtime::spawn_blocking(move || {
        const FAILURE: &str = "The bookkeeping engine could not process the request.";
        let mut child = Command::new(engine)
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| "Could not start the bookkeeping engine.")?;
        let sent = child
            .stdin
            .take()
            .ok_or(FAILURE)?
            .write_all(request.to_string().as_bytes());
        let output = child.wait_with_output().map_err(|_| FAILURE)?;
        if sent.is_err() || !output.status.success() {
            return Err(FAILURE);
        }
        serde_json::from_slice(&output.stdout).map_err(|_| FAILURE)
    })
    .await
    .map_err(|_| "The bookkeeping engine stopped unexpectedly.")?
    .map_err(str::to_owned)
}

fn main() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            ledger_connection::ledger_configure,
            ledger_connection::ledger_request,
            ledger_connection::ledger_status,
            ledger_engine
        ])
        .on_window_event(|window, event| {
            if let WindowEvent::Focused(true) = event {
                if let Some(webview) = window.app_handle().get_webview_window(window.label()) {
                    let _ = webview.eval("document.dispatchEvent(new Event('resume'))");
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("ezBookkeeping could not open its Windows app window");
}
