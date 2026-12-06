//! "Sign in to Suno": a separate window on suno.com/sign-in; once Clerk has signed the user in we read the
//! webview's cookies and hand the frontend a Cookie header (`__client=...; __session=...`) that the analyzer
//! understands (`normalize_token`: the long-lived `__client` cookie refreshes short-lived session JWTs).
//!
//! The sign-in window loads a remote site, so it has no capability (no IPC access): `capabilities/default.json`
//! only covers the `main` window. Cookie values are never logged.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager, Runtime, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};

pub const WINDOW_LABEL: &str = "suno-signin";
const SIGN_IN_URL: &str = "https://suno.com/sign-in";
/// Where Clerk keeps its cookies: the app domain (`__session`, `__client_uat`) and the Clerk frontend API
/// (`__client`, on clerk.suno.com, or auth.suno.com for newer deployments).
const COOKIE_URLS: [&str; 3] = ["https://suno.com/", "https://clerk.suno.com/", "https://auth.suno.com/"];
const POLL: Duration = Duration::from_millis(1000);
const TIMEOUT: Duration = Duration::from_secs(15 * 60);
/// Polls to wait for `__client` once `__session` is there (they normally arrive together).
const WAIT_FOR_CLIENT_POLLS: u32 = 4;

pub const CANCELLED: &str = "sign-in cancelled";

/// What the cookie jar says about the Clerk sign-in.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct SunoCookies {
    /// long-lived Clerk client cookie (`__client`, never `__client_uat`)
    pub client: Option<String>,
    /// short-lived session JWT (`__session` or Clerk's suffixed `__session_<id>`)
    pub session: Option<String>,
    /// `__client_uat` > 0: Clerk says a user is signed in on this client
    pub signed_in_flag: bool,
}

impl SunoCookies {
    pub fn from_pairs<'a, I: IntoIterator<Item = (&'a str, &'a str)>>(pairs: I) -> Self {
        let mut out = SunoCookies::default();
        for (name, value) in pairs {
            let value = value.trim().trim_matches('"');
            if value.is_empty() {
                continue;
            }
            if name == "__client" {
                out.client = Some(value.to_string());
            } else if name == "__session" {
                out.session = Some(value.to_string());
            } else if name.starts_with("__session_") {
                out.session.get_or_insert_with(|| value.to_string());
            } else if name.starts_with("__client_uat") {
                if value.parse::<u64>().map(|n| n > 0).unwrap_or(false) {
                    out.signed_in_flag = true;
                }
            } else if name.starts_with("__client_") {
                // suffixed client cookie (multi-instance Clerk); the plain one wins
                out.client.get_or_insert_with(|| value.to_string());
            }
        }
        out
    }

    /// A user is signed in: a session JWT exists, or the client cookie plus Clerk's "signed in" marker.
    /// (`__client` alone is not enough: Clerk also sets it for signed-out visitors.)
    pub fn signed_in(&self) -> bool {
        self.session.is_some() || (self.client.is_some() && self.signed_in_flag)
    }

    /// `__client=...; __session=...` (whichever exist), the format the analyzer's `normalize_token` takes.
    pub fn cookie_header(&self) -> Option<String> {
        let mut parts = Vec::new();
        if let Some(c) = &self.client {
            parts.push(format!("__client={c}"));
        }
        if let Some(s) = &self.session {
            parts.push(format!("__session={s}"));
        }
        (!parts.is_empty()).then(|| parts.join("; "))
    }
}

fn read_cookies<R: Runtime>(win: &WebviewWindow<R>) -> SunoCookies {
    let mut pairs: Vec<(String, String)> = Vec::new();
    for u in COOKIE_URLS {
        let Ok(url) = Url::parse(u) else { continue };
        match win.cookies_for_url(url) {
            Ok(list) => pairs.extend(list.iter().map(|c| (c.name().to_string(), c.value().to_string()))),
            Err(e) => eprintln!("suno sign-in: could not read cookies for {u}: {e}"),
        }
    }
    SunoCookies::from_pairs(pairs.iter().map(|(n, v)| (n.as_str(), v.as_str())))
}

/// Open the Suno sign-in window and wait until the user has signed in. Resolves with a Cookie header string
/// (store it as `sunoToken`); rejects with "sign-in cancelled" when the user closes the window.
#[tauri::command]
pub async fn suno_sign_in(app: AppHandle) -> Result<String, String> {
    if let Some(w) = app.get_webview_window(WINDOW_LABEL) {
        let _ = w.set_focus();
        return Err("Suno sign-in is already open".into());
    }
    let url: Url = SIGN_IN_URL.parse().map_err(|e| format!("{e}"))?;
    let win = WebviewWindowBuilder::new(&app, WINDOW_LABEL, WebviewUrl::External(url))
        .title("Sign in to Suno")
        .inner_size(520.0, 760.0)
        .center()
        .focused(true)
        .build()
        .map_err(|e| format!("could not open the Suno sign-in window: {e}"))?;

    let closed = Arc::new(AtomicBool::new(false));
    {
        let closed = closed.clone();
        win.on_window_event(move |ev| {
            if matches!(ev, WindowEvent::CloseRequested { .. } | WindowEvent::Destroyed) {
                closed.store(true, Ordering::SeqCst);
            }
        });
    }

    let started = Instant::now();
    let mut session_only_polls = 0u32;
    loop {
        tokio::time::sleep(POLL).await;
        if closed.load(Ordering::SeqCst) || app.get_webview_window(WINDOW_LABEL).is_none() {
            return Err(CANCELLED.into());
        }
        if started.elapsed() > TIMEOUT {
            let _ = win.close();
            return Err("Suno sign-in timed out: try again".into());
        }
        // WebView2 deadlocks if cookies are read on the main thread or in a sync handler: use a worker thread.
        let w = win.clone();
        let jar = match tauri::async_runtime::spawn_blocking(move || read_cookies(&w)).await {
            Ok(j) => j,
            Err(_) => continue,
        };
        if !jar.signed_in() {
            continue;
        }
        if jar.client.is_none() && session_only_polls < WAIT_FOR_CLIENT_POLLS {
            session_only_polls += 1;
            continue;
        }
        if let Some(header) = jar.cookie_header() {
            eprintln!(
                "suno sign-in: signed in (client cookie: {}, session: {})",
                jar.client.is_some(),
                jar.session.is_some()
            );
            let _ = win.close();
            return Ok(header);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn signed_out_client_cookie_is_not_enough() {
        let j = SunoCookies::from_pairs([("__client", "abc"), ("__client_uat", "0")]);
        assert!(!j.signed_in());
        let j = SunoCookies::from_pairs([("__client", "abc")]);
        assert!(!j.signed_in());
    }

    #[test]
    fn signed_in_with_client_and_session() {
        let j = SunoCookies::from_pairs([
            ("_ga", "GA1"),
            ("__client_uat", "1733000000"),
            ("__session", "aaa.bbb.ccc"),
            ("__client", "\"clientval\""),
        ]);
        assert!(j.signed_in());
        assert_eq!(j.cookie_header().as_deref(), Some("__client=clientval; __session=aaa.bbb.ccc"));
    }

    #[test]
    fn client_uat_is_never_the_client_cookie() {
        let j = SunoCookies::from_pairs([("__client_uat_Xy12", "1733000000"), ("__client", "c")]);
        assert_eq!(j.client.as_deref(), Some("c"));
        assert!(j.signed_in_flag && j.signed_in());
        assert_eq!(j.cookie_header().as_deref(), Some("__client=c"));
    }

    #[test]
    fn suffixed_session_and_empty_values() {
        let j = SunoCookies::from_pairs([("__session", ""), ("__session_Ab3", "x.y.z"), ("__client", "")]);
        assert_eq!(j.session.as_deref(), Some("x.y.z"));
        assert_eq!(j.client, None);
        assert_eq!(j.cookie_header().as_deref(), Some("__session=x.y.z"));
        assert_eq!(SunoCookies::default().cookie_header(), None);
    }
}
