//! KaraOKEY desktop shell (Tauri 2).
//!
//! Commands exposed to the frontend are listed in `src-tauri/COMMANDS.md`.

mod analyzer;
mod commands;
mod diagnostics;
mod guests;
mod library_index;
mod tls;
mod paths;
mod redact;
mod sidecar;
mod suno_auth;
mod updates;

use tauri::webview::{PermissionKind, PermissionResponse};
use tauri::{Manager, RunEvent};

pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_http::init())
        // getUserMedia (USB mic) must never prompt: grant media permissions for our own webview.
        // (Windows: WebView2 PermissionRequested; Linux: WebKitGTK permission-request.)
        .on_permission_request(|_webview, kind| match kind {
            PermissionKind::Microphone
            | PermissionKind::Camera
            | PermissionKind::Autoplay
            | PermissionKind::ClipboardRead
            | PermissionKind::LocalFonts
            | PermissionKind::Midi => PermissionResponse::Allow,
            _ => PermissionResponse::Default,
        })
        .manage(analyzer::AnalyzerState::default())
        .manage(commands::SettingsLock::default())
        .manage(library_index::ScanState::default())
        .manage(guests::GuestState::default())
        .manage(updates::UpdateState::default())
        .setup(|app| {
            let handle = app.handle().clone();
            // Make sure the library folder exists and is reachable by convertFileSrc / plugin-fs.
            match paths::library_dir(&handle) {
                Ok(dir) => {
                    let _ = std::fs::create_dir_all(&dir);
                    paths::allow_dir(&handle, &dir);
                }
                Err(e) => eprintln!("library dir: {e}"),
            }
            if let Ok(d) = paths::app_data_root(&handle) {
                let _ = std::fs::create_dir_all(&d);
                paths::allow_dir(&handle, &d);
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::library_dir,
            commands::set_library_dir,
            commands::list_song_dirs,
            library_index::scan_library,
            commands::list_dir,
            commands::path_exists,
            commands::read_text,
            commands::read_bytes,
            commands::write_text,
            commands::write_bytes,
            commands::copy_dir,
            commands::copy_file,
            commands::get_settings,
            commands::set_settings,
            commands::open_path,
            commands::set_fullscreen,
            commands::is_fullscreen,
            commands::pick_folder,
            commands::pick_files,
            commands::allow_path,
            commands::app_info,
            analyzer::analyzer_status,
            analyzer::analyzer_setup,
            analyzer::analyzer_call,
            analyzer::analyzer_stop,
            diagnostics::diagnostics_report,
            diagnostics::analyzer_self_test,
            guests::guest_server_start,
            guests::guest_server_stop,
            guests::guest_server_status,
            guests::guest_server_publish,
            guests::guest_mic_send,
            guests::guest_server_sing,
            updates::check_update,
            updates::download_update,
            updates::run_installer,
            suno_auth::suno_sign_in,
        ])
        .build(tauri::generate_context!())
        .expect("error while building KaraOKEY");

    app.run(|handle, event| {
        if let RunEvent::Exit = event {
            handle.state::<analyzer::AnalyzerState>().stop();
            handle.state::<guests::GuestState>().stop();
        }
    });
}
