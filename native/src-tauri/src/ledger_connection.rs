use serde_json::{json, Value};
use std::ffi::c_void;
use std::mem::size_of_val;
use std::ptr::{null, null_mut};
use url::Url;
use windows_sys::Win32::Foundation::{GetLastError, ERROR_NOT_FOUND};
use windows_sys::Win32::Networking::WinHttp::{
    WinHttpCloseHandle, WinHttpConnect, WinHttpOpen, WinHttpOpenRequest, WinHttpQueryHeaders,
    WinHttpReadData, WinHttpReceiveResponse, WinHttpSendRequest, WinHttpSetOption,
    WinHttpSetTimeouts, WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, WINHTTP_DISABLE_COOKIES,
    WINHTTP_DISABLE_REDIRECTS, WINHTTP_FLAG_SECURE, WINHTTP_OPTION_DISABLE_FEATURE,
    WINHTTP_QUERY_CONTENT_TYPE, WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_QUERY_LOCATION,
    WINHTTP_QUERY_STATUS_CODE,
};
use windows_sys::Win32::Security::Credentials::{
    CredFree, CredReadW, CredWriteW, CREDENTIALW, CRED_PERSIST_LOCAL_MACHINE, CRED_TYPE_GENERIC,
};

const APP_NAME: &str = "ezBookkeeping";
const DEPLOYMENT_PREFIX: &str = "https://script.google.com/macros/s/";
const MAX_RESPONSE: usize = 32 * 1024 * 1024;
const INVALID_LINK: &str = "Paste the complete connection link from the spreadsheet owner.";
const UNAVAILABLE: &str = "Could not reach Google Apps Script. Check your internet connection and try again.";
const SIGN_IN: &str = "Google requires sign-in for this deployment. The owner must deploy as themselves with access set to Anyone. If Anyone is unavailable, the Google account blocks this setup.";
const STORAGE_ERROR: &str = "Could not use Windows Credential Manager for the connection. Open Change Connection and enter the link again.";
const BAD_REDIRECT: &str = "Google returned an unexpected Apps Script redirect. Check the deployment link.";

struct Connection {
    deployment: Url,
    token: String,
}

fn urlsafe_ascii(value: &str) -> bool {
    value
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

fn parse_link(link: &str) -> Result<Connection, &'static str> {
    let (deployment, token) = link.split_once('#').ok_or(INVALID_LINK)?;
    let id = deployment
        .strip_prefix(DEPLOYMENT_PREFIX)
        .and_then(|path| path.strip_suffix("/exec"))
        .filter(|id| (1..=256).contains(&id.len()) && urlsafe_ascii(id));
    if id.is_none() || token.len() != 43 || !urlsafe_ascii(token) {
        return Err(INVALID_LINK);
    }
    Ok(Connection {
        deployment: Url::parse(deployment).map_err(|_| INVALID_LINK)?,
        token: token.to_owned(),
    })
}

fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(Some(0)).collect()
}

fn credential_target(identifier: &str) -> Vec<u16> {
    wide(&format!("{identifier}/connection-v1"))
}

fn saved_connection(target: &[u16]) -> Result<Option<Connection>, &'static str> {
    let mut credential: *mut CREDENTIALW = null_mut();
    // Credential Manager owns the returned buffer until CredFree.
    let read = unsafe { CredReadW(target.as_ptr(), CRED_TYPE_GENERIC, 0, &mut credential) };
    if read == 0 {
        return if unsafe { GetLastError() } == ERROR_NOT_FOUND {
            Ok(None)
        } else {
            Err(STORAGE_ERROR)
        };
    }
    let result = unsafe {
        let bytes = &*credential;
        let result = if bytes.CredentialBlobSize == 0 || bytes.CredentialBlob.is_null() {
            Err(STORAGE_ERROR)
        } else {
            let blob = std::slice::from_raw_parts(
                bytes.CredentialBlob,
                bytes.CredentialBlobSize as usize,
            );
            std::str::from_utf8(blob)
                .map_err(|_| STORAGE_ERROR)
                .and_then(|link| parse_link(link).map_err(|_| STORAGE_ERROR))
        };
        CredFree(credential.cast());
        result
    };
    result.map(Some)
}

fn save_connection(link: &str, target: &mut [u16]) -> Result<(), &'static str> {
    let mut app_name = wide(APP_NAME);
    let mut blob = link.as_bytes().to_vec();
    let credential = CREDENTIALW {
        Type: CRED_TYPE_GENERIC,
        TargetName: target.as_mut_ptr(),
        CredentialBlobSize: blob.len() as u32,
        CredentialBlob: blob.as_mut_ptr(),
        Persist: CRED_PERSIST_LOCAL_MACHINE,
        UserName: app_name.as_mut_ptr(),
        ..Default::default()
    };
    // All fields point to buffers that live until the synchronous call ends.
    if unsafe { CredWriteW(&credential, 0) } == 0 {
        return Err(STORAGE_ERROR);
    }
    Ok(())
}

struct HttpHandle(*mut c_void);

impl HttpHandle {
    fn new(handle: *mut c_void) -> Result<Self, &'static str> {
        if handle.is_null() {
            return Err(UNAVAILABLE);
        }
        Ok(Self(handle))
    }
}

impl Drop for HttpHandle {
    fn drop(&mut self) {
        // Every non-null handle instance owns its WinHTTP handle.
        unsafe { WinHttpCloseHandle(self.0) };
    }
}

fn http_success(value: i32) -> Result<(), &'static str> {
    if value == 0 {
        return Err(UNAVAILABLE);
    }
    Ok(())
}

fn http_exchange(url: &Url, payload: Option<&[u8]>) -> Result<HttpResponse, String> {
    let agent = wide(APP_NAME);
    let hostname = wide(url.host_str().ok_or(BAD_REDIRECT)?);
    let verb = wide(if payload.is_some() { "POST" } else { "GET" });
    let path = wide(&url[url::Position::BeforePath..url::Position::AfterQuery]);
    let body = payload.unwrap_or_default();
    let header = if payload.is_some() {
        "Accept: application/json\r\nContent-Type: application/json; charset=utf-8\r\n"
    } else {
        "Accept: application/json\r\n"
    };
    let headers = wide(header);
    let disabled = WINHTTP_DISABLE_REDIRECTS | WINHTTP_DISABLE_COOKIES;
    let body_len = u32::try_from(body.len()).map_err(|_| "The ledger request is too large.")?;

    // This synchronous exchange keeps all buffers and parent handles alive for the WinHTTP calls.
    unsafe {
        let session = HttpHandle::new(WinHttpOpen(
            agent.as_ptr(),
            WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
            null(),
            null(),
            0,
        ))?;
        http_success(WinHttpSetTimeouts(session.0, 30_000, 30_000, 30_000, 120_000))?;
        let connection = HttpHandle::new(WinHttpConnect(session.0, hostname.as_ptr(), 443, 0))?;
        let request = HttpHandle::new(WinHttpOpenRequest(
            connection.0,
            verb.as_ptr(),
            path.as_ptr(),
            null(),
            null(),
            null(),
            WINHTTP_FLAG_SECURE,
        ))?;
        http_success(WinHttpSetOption(
            request.0,
            WINHTTP_OPTION_DISABLE_FEATURE,
            (&disabled as *const u32).cast(),
            size_of_val(&disabled) as u32,
        ))?;
        let body_ptr = if body.is_empty() { null() } else { body.as_ptr().cast() };
        http_success(WinHttpSendRequest(
            request.0,
            headers.as_ptr(),
            (headers.len() - 1) as u32,
            body_ptr,
            body_len,
            body_len,
            0,
        ))?;
        http_success(WinHttpReceiveResponse(request.0, null_mut()))?;
        let mut status = 0u32;
        let mut status_size = size_of_val(&status) as u32;
        http_success(WinHttpQueryHeaders(
            request.0,
            WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
            null(),
            (&mut status as *mut u32).cast(),
            &mut status_size,
            null_mut(),
        ))?;
        match status {
            302 | 303 if payload.is_some() => {
                let location = response_header(&request, WINHTTP_QUERY_LOCATION).ok_or(BAD_REDIRECT)?;
                Ok(HttpResponse::Redirect(redirect_url(&location)?))
            }
            401 | 403 => Err(SIGN_IN.to_owned()),
            200..=299 => read_response(&request).map(HttpResponse::Ledger),
            _ => Err(format!("Google Apps Script returned HTTP {status}. Check the deployment and try again.")),
        }
    }
}

enum HttpResponse {
    Redirect(Url),
    Ledger(Value),
}

fn response_header(request: &HttpHandle, property: u32) -> Option<String> {
    let mut header = [0u16; 8192];
    let mut size = size_of_val(&header) as u32;
    // WinHTTP writes UTF-16 to the specified buffer. The returned byte count excludes its terminator.
    let read = unsafe {
        WinHttpQueryHeaders(
            request.0,
            property,
            null(),
            header.as_mut_ptr().cast(),
            &mut size,
            null_mut(),
        )
    };
    if read == 0 {
        return None;
    }
    String::from_utf16(&header[..size as usize / 2]).ok()
}

fn redirect_url(location: &str) -> Result<Url, &'static str> {
    let redirect = Url::parse(location).map_err(|_| BAD_REDIRECT)?;
    if redirect.host_str() == Some("accounts.google.com") {
        return Err(SIGN_IN);
    }
    if redirect.scheme() != "https"
        || redirect.host_str() != Some("script.googleusercontent.com")
        || !redirect.username().is_empty()
        || redirect.password().is_some()
        || redirect.port().is_some()
        || redirect.fragment().is_some()
    {
        return Err(BAD_REDIRECT);
    }
    Ok(redirect)
}

fn read_response(request: &HttpHandle) -> Result<Value, String> {
    if !response_header(request, WINHTTP_QUERY_CONTENT_TYPE)
        .is_some_and(|mime| mime.starts_with("application/json"))
    {
        return Err("The deployment did not return a ledger response. Check that it is the deployed ledger script and allows access without Google sign-in.".to_owned());
    }
    let mut bytes = Vec::new();
    let mut chunk = [0u8; 16 * 1024];
    loop {
        let mut count = 0;
        // WinHTTP writes at most the length specified, updating count with the bytes read.
        http_success(unsafe {
            WinHttpReadData(request.0, chunk.as_mut_ptr().cast(), chunk.len() as u32, &mut count)
        })?;
        if count == 0 {
            break;
        }
        let count = count as usize;
        if bytes.len() > MAX_RESPONSE - count {
            return Err("The ledger response exceeds the app's size limit.".to_owned());
        }
        bytes.extend_from_slice(&chunk[..count]);
    }
    let response: Value = serde_json::from_slice(&bytes)
        .ok()
        .filter(|value: &Value| value.get("ok").and_then(Value::as_bool).is_some())
        .ok_or("The deployment returned an invalid ledger response. Check the Apps Script version.")?;
    Ok(response)
}

fn rpc(connection: &Connection, mut request: Value) -> Result<Value, String> {
    request
        .as_object_mut()
        .ok_or("The ledger request is invalid.")?
        .insert("token".into(), Value::String(connection.token.clone()));
    match http_exchange(&connection.deployment, Some(request.to_string().as_bytes()))? {
        HttpResponse::Ledger(response) => Ok(response),
        // Apps Script's ContentService response lives at the one-time Google URL. GET sends no body.
        HttpResponse::Redirect(redirect) => match http_exchange(&redirect, None)? {
            HttpResponse::Ledger(response) => Ok(response),
            HttpResponse::Redirect(_) => Err(BAD_REDIRECT.to_owned()),
        },
    }
}

#[tauri::command]
pub async fn ledger_configure(app: tauri::AppHandle, link: String) -> Result<Value, String> {
    let mut target = credential_target(&app.config().identifier);
    tauri::async_runtime::spawn_blocking(move || {
        let link = link.trim();
        let connection = parse_link(link)?;
        let response = rpc(&connection, json!({"action": "read"}))?;
        if response.get("ok").and_then(Value::as_bool) == Some(true) {
            save_connection(link, &mut target)?;
        }
        Ok(response)
    })
    .await
    .map_err(|_| UNAVAILABLE)?
}

#[tauri::command]
pub async fn ledger_request(
    app: tauri::AppHandle,
    request: Value,
    deployment: String,
) -> Result<Value, String> {
    let target = credential_target(&app.config().identifier);
    tauri::async_runtime::spawn_blocking(move || {
        let connection =
            saved_connection(&target)?.ok_or("Enter a connection link to use the ledger.")?;
        if connection.deployment.as_str() != deployment {
            return Err("The ledger connection changed. Reopen the app to use the current connection.".to_owned());
        }
        rpc(&connection, request)
    })
    .await
    .map_err(|_| UNAVAILABLE)?
}

#[tauri::command]
pub async fn ledger_status(app: tauri::AppHandle) -> Result<Value, String> {
    let target = credential_target(&app.config().identifier);
    tauri::async_runtime::spawn_blocking(move || match saved_connection(&target)? {
        Some(connection) => {
            Ok(json!({"configured": true, "deployment": connection.deployment.as_str()}))
        }
        None => Ok(json!({"configured": false})),
    })
    .await
    .map_err(|_| STORAGE_ERROR)?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn credential_target_keeps_production_and_staging_connections_separate() {
        assert_eq!(
            credential_target("io.ezledger.bookkeeping"),
            wide("io.ezledger.bookkeeping/connection-v1")
        );
        assert_eq!(
            credential_target("io.ezledger.bookkeeping.receipts.staging"),
            wide("io.ezledger.bookkeeping.receipts.staging/connection-v1")
        );
    }

    #[test]
    fn connection_link_keeps_credentials_out_of_transport_url() {
        let deployment = "https://script.google.com/macros/s/Deploy-ID_/exec";
        let token = "A".repeat(43);
        let connection = parse_link(&format!("{deployment}#{token}")).unwrap();
        assert_eq!(connection.deployment.as_str(), deployment);
        assert_eq!(connection.token, token);
        for base in [
            "http://script.google.com/macros/s/a/exec",
            "https://script.google.com.example.org/macros/s/a/exec",
            "https://script.google.com@other.example/macros/s/a/exec",
            "https://script.google.com/macros/s/a/dev",
            "https://script.google.com/macros/s/a/exec?x=y",
        ] {
            assert!(parse_link(&format!("{base}#{token}")).is_err());
        }
    }

    #[test]
    fn redirects_stay_on_the_google_content_host() {
        assert!(redirect_url("https://script.googleusercontent.com/macros/echo?key=a").is_ok());
        assert_eq!(redirect_url("https://accounts.google.com/ServiceLogin"), Err(SIGN_IN));
        for candidate in [
            "http://script.googleusercontent.com/macros/echo",
            "https://script.googleusercontent.com:444/macros/echo",
            "https://script.googleusercontent.com.example.org/macros/echo",
            "https://script.googleusercontent.com@elsewhere.example/macros/echo",
        ] {
            assert_eq!(redirect_url(candidate), Err(BAD_REDIRECT));
        }
    }
}
