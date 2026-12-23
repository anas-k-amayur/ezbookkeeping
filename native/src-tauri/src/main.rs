#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod ledger_connection;

use serde_json::Value;
use std::io::Write;
use std::os::windows::process::CommandExt;
use std::process::{Command, Stdio};
use std::ptr::null;
use tauri::{Manager, WindowEvent};
use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;
use windows_sys::Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL};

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

#[tauri::command]
fn ledger_open_map(latitude: f64, longitude: f64) -> Result<(), String> {
    if !(-90.0..=90.0).contains(&latitude) || !(-180.0..=180.0).contains(&longitude) {
        return Err("Invalid geographic location.".to_owned());
    }

    let url = format!("https://www.google.com/maps/search/?api=1&query={latitude}%2C{longitude}\0");
    let url: Vec<u16> = url.encode_utf16().collect();
    // The URL is null-terminated and passed directly to the system's registered HTTPS handler.
    let result = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            null(),
            url.as_ptr(),
            null(),
            null(),
            SW_SHOWNORMAL,
        )
    };
    if result as isize <= 32 {
        return Err("Could not open the map.".to_owned());
    }

    Ok(())
}

fn main() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            ledger_connection::ledger_configure,
            ledger_connection::ledger_request,
            ledger_connection::ledger_status,
            ledger_engine,
            ledger_open_map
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
