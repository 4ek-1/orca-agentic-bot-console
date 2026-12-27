//! Orca Agentic Bot Console — Windows Tauri v2 Shell
//!
//! ลำดับการทำงาน:
//! 1. ตรวจ Node.js >= 22 (ไม่พบ -> Native Dialog ภาษาไทย + ลิงก์ nodejs.org แล้วปิดโปรแกรม)
//! 2. spawn Backend ด้วย `HOST=127.0.0.1` และ `DATA_DIR=%USERPROFILE%\.orca\console-data`
//! 3. poll `GET http://127.0.0.1:<port>/api/health` ทุก 200ms ภายในงบที่ครอบ
//!    deadline ของ native stager ฝั่ง Node (ดู `server_manager::HEALTH_TIMEOUT`)
//! 4. เปิด WebView2 ชี้ไปที่ Backend (เฉพาะ loopback) + System Tray ภาษาไทย
//! 5. กด `X` -> ซ่อนลง Tray, "ออกจากโปรแกรม" จาก Tray -> ปิด node.exe และ process tree

#[cfg(windows)]
pub mod oabc_file_swap;
pub mod server_manager;
mod tray;

#[cfg(test)]
mod setup_contract;

use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use tauri::ipc::CapabilityBuilder;
use tauri::{AppHandle, Manager, RunEvent, WindowEvent};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt as AutostartManagerExt};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
#[cfg(not(windows))]
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_updater::UpdaterExt;

/// สถานะร่วมของ Desktop Shell
pub struct AppState {
    /// child process ของ Node Backend พร้อม process-tree containment
    /// (Windows Job Object แบบ kill-on-close) เพื่อปิดทั้ง tree ให้สะอาด
    pub child: Mutex<Option<server_manager::ManagedChild>>,
    /// พอร์ตที่ Backend ใช้จริงบน loopback
    pub port: AtomicU16,
    /// Backend startup healthcheck has completed successfully.
    pub backend_ready: AtomicBool,
    /// A tray reset stopped the backend but its restart failed, so allow the
    /// owner to retry the reset/restart sequence without restarting the app.
    pub backend_restart_pending: AtomicBool,
    /// เปิดโปรแกรมแบบซ่อนหน้าต่าง (autostart ใช้ `--minimized`)
    pub start_minimized: bool,
    /// กันการปิดซ้ำตอนกำลังออกจากโปรแกรม
    pub exiting: AtomicBool,
    /// กันการกดรีเซ็ตรหัสผ่านซ้อนกันหลายครั้งพร้อมกัน
    pub resetting_password: AtomicBool,
    /// กันการกดอัปเดตซ้อนกันหลายครั้งพร้อมกัน
    pub updating: AtomicBool,
    /// รุ่นใหม่ที่การตรวจเงียบ ๆ เจอล่าสุด หน้าเว็บใช้บอกเจ้าของ ไม่ลงเอง
    pub available_update: Mutex<Option<String>>,
}

/// H-2 updater gate, open by default since 2.1.0.
///
/// 2.0.0 shipped with the in-app updater suspended while the app moved from the
/// `com.orca.console` identity to `com.orca.oabc`. That move is finished, so an
/// installed app may check, download and install again. The owner of a PC can
/// still turn it off: any value of this runtime flag other than exactly `1`
/// closes every updater entry point. The signature check against the public key
/// in `tauri.conf.json` belongs to the plugin and is never optional.
pub const NATIVE_UPDATER_ENV: &str = "ORCA_CONSOLE_ENABLE_NATIVE_UPDATER";
pub const UPDATER_SUSPENDED_CODE: &str = "UPDATER_SUSPENDED";
pub const UPDATER_SUSPENDED_MESSAGE: &str =
    "native updater is turned off on this PC by ORCA_CONSOLE_ENABLE_NATIVE_UPDATER; \
     เครื่องนี้ปิดการอัปเดตในแอปไว้ กรุณาโหลดตัวติดตั้งรุ่นใหม่จาก GitHub Releases";
/// Wait after the window opens before the first quiet check, then once a day.
const UPDATE_NOTICE_DELAY: Duration = Duration::from_secs(20);
const UPDATE_NOTICE_INTERVAL: Duration = Duration::from_secs(24 * 60 * 60);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UpdaterGateRefusal {
    pub code: &'static str,
    pub message: &'static str,
}

impl UpdaterGateRefusal {
    pub fn structured_error(self) -> String {
        format!("{}: {}", self.code, self.message)
    }
}

/// Pure gate decision: open when the flag is missing or exactly `1`.
/// Empty, non-UTF8 or any other value closes the gate.
pub fn updater_gate_from_flag(flag: Option<&str>) -> Result<(), UpdaterGateRefusal> {
    match flag {
        None | Some("1") => Ok(()),
        Some(_) => Err(UpdaterGateRefusal {
            code: UPDATER_SUSPENDED_CODE,
            message: UPDATER_SUSPENDED_MESSAGE,
        }),
    }
}

/// Runtime gate used by every native updater entry point.
pub fn updater_gate() -> Result<(), UpdaterGateRefusal> {
    match std::env::var(NATIVE_UPDATER_ENV) {
        Ok(flag) => updater_gate_from_flag(Some(&flag)),
        Err(std::env::VarError::NotPresent) => updater_gate_from_flag(None),
        Err(std::env::VarError::NotUnicode(_)) => updater_gate_from_flag(Some("")),
    }
}

/// Show the refusal and return the structured error when the H-2 gate is closed.
/// Never touches the updater plugin or update feed.
fn refuse_update_when_suspended(app: &AppHandle) -> Option<String> {
    let Err(refusal) = updater_gate() else {
        return None;
    };
    let error = refusal.structured_error();
    show_dialog(
        app,
        "Orca Agentic Bot Console • อัปเดตโปรแกรม",
        &error,
        MessageDialogKind::Info,
    );
    Some(error)
}

fn show_dialog(app: &AppHandle, title: &str, message: &str, kind: MessageDialogKind) {
    app.dialog()
        .message(message)
        .title(title)
        .kind(kind)
        .buttons(MessageDialogButtons::Ok)
        .show(|_| {});
}

fn password_reset_allowed(backend_ready: &AtomicBool) -> bool {
    backend_ready.load(Ordering::SeqCst)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PasswordResetStart {
    Started,
    BackendUnavailable,
    AlreadyRunning,
}

fn begin_password_reset(
    backend_ready: &AtomicBool,
    restart_pending: &AtomicBool,
    resetting: &AtomicBool,
) -> PasswordResetStart {
    if resetting
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return PasswordResetStart::AlreadyRunning;
    }
    if password_reset_allowed(backend_ready) || restart_pending.load(Ordering::SeqCst) {
        PasswordResetStart::Started
    } else {
        resetting.store(false, Ordering::SeqCst);
        PasswordResetStart::BackendUnavailable
    }
}

fn record_backend_ready(backend_ready: &AtomicBool, result: server_manager::HealthWait) {
    backend_ready.store(result == server_manager::HealthWait::Ready, Ordering::SeqCst);
}

fn record_failed_backend_restart(backend_ready: &AtomicBool, restart_pending: &AtomicBool) {
    backend_ready.store(false, Ordering::SeqCst);
    restart_pending.store(true, Ordering::SeqCst);
}

#[cfg(test)]
#[test]
fn tray_password_reset_is_gated_until_backend_startup_succeeds() {
    let ready = AtomicBool::new(false);
    let resetting = AtomicBool::new(false);
    let restart_pending = AtomicBool::new(false);
    assert_eq!(begin_password_reset(&ready, &restart_pending, &resetting), PasswordResetStart::BackendUnavailable);
    assert!(!resetting.load(Ordering::SeqCst));
    record_backend_ready(&ready, server_manager::HealthWait::Ready);
    assert_eq!(begin_password_reset(&ready, &restart_pending, &resetting), PasswordResetStart::Started);
    assert_eq!(begin_password_reset(&ready, &restart_pending, &resetting), PasswordResetStart::AlreadyRunning);
}

#[cfg(test)]
#[test]
fn backend_ready_tracks_successful_healthcheck() {
    let ready = AtomicBool::new(false);
    record_backend_ready(&ready, server_manager::HealthWait::ChildExited(None));
    assert!(!ready.load(Ordering::SeqCst));
    record_backend_ready(&ready, server_manager::HealthWait::Ready);
    assert!(ready.load(Ordering::SeqCst));
}

#[cfg(test)]
fn rust_function_body<'a>(source: &'a str, signature: &str) -> &'a str {
    let start = source.rfind(signature).expect("function signature exists");
    let open = source[start..].find('{').expect("function body opens") + start;
    let mut depth = 0usize;
    let bytes = source.as_bytes();
    let mut index = open;
    let mut string = false;
    let mut character = false;
    let mut escaped = false;
    let mut line_comment = false;
    let mut block_comment = 0usize;
    while index < bytes.len() {
        let byte = bytes[index];
        let next = bytes.get(index + 1).copied();
        if line_comment {
            if byte == b'\n' { line_comment = false; }
        } else if block_comment > 0 {
            if byte == b'/' && next == Some(b'*') { block_comment += 1; index += 1; }
            else if byte == b'*' && next == Some(b'/') { block_comment -= 1; index += 1; }
        } else if string || character {
            if escaped { escaped = false; }
            else if byte == b'\\' { escaped = true; }
            else if (string && byte == b'"') || (character && byte == b'\'') { string = false; character = false; }
        } else if byte == b'/' && next == Some(b'/') {
            line_comment = true;
            index += 1;
        } else if byte == b'/' && next == Some(b'*') {
            block_comment = 1;
            index += 1;
        } else if byte == b'"' {
            string = true;
        } else if byte == b'\'' {
            character = true;
        } else if byte == b'{' {
            depth += 1;
        } else if byte == b'}' {
            depth -= 1;
            if depth == 0 { return &source[open..=index]; }
        }
        index += 1;
    }
    panic!("function body closes");
}

#[cfg(test)]
#[test]
fn tray_entrypoint_uses_readiness_guard_and_silent_duplicate_branch() {
    let source = include_str!("lib.rs");
    let tray = rust_function_body(source, "pub fn prompt_password_reset(app: AppHandle)");
    assert!(tray.contains("begin_password_reset("), "tray entrypoint must guard reset initiation");
    assert!(tray.contains("PasswordResetStart::AlreadyRunning => return"), "a second tray click must return silently while reset is active");
}

#[cfg(test)]
#[test]
fn bootstrap_sets_backend_ready_after_healthcheck() {
    let source = include_str!("lib.rs");
    let bootstrap_start = source.rfind("fn bootstrap(app: AppHandle)").expect("bootstrap exists");
    let bootstrap_end = source[bootstrap_start..]
        .find("\n#[tauri::command]")
        .expect("next top-level command follows bootstrap")
        + bootstrap_start;
    let bootstrap = &source[bootstrap_start..bootstrap_end];
    assert!(bootstrap.contains("record_backend_ready(&app.state::<AppState>().backend_ready, wait_result);"), "bootstrap must publish healthcheck readiness");
}

#[cfg(test)]
#[test]
fn failed_backend_restart_keeps_tray_reset_retry_available_and_second_click_is_silent() {
    let ready = AtomicBool::new(true);
    let restart_pending = AtomicBool::new(false);
    let resetting = AtomicBool::new(false);
    assert_eq!(begin_password_reset(&ready, &restart_pending, &resetting), PasswordResetStart::Started);
    record_backend_ready(&ready, server_manager::HealthWait::ChildExited(None));
    record_failed_backend_restart(&ready, &restart_pending);
    assert!(!ready.load(Ordering::SeqCst));
    resetting.store(false, Ordering::SeqCst);
    assert_eq!(begin_password_reset(&ready, &restart_pending, &resetting), PasswordResetStart::Started);
    assert_eq!(begin_password_reset(&ready, &restart_pending, &resetting), PasswordResetStart::AlreadyRunning);
}

#[cfg(test)]
#[test]
fn updater_gate_is_open_by_default_and_closes_on_any_other_value() {
    for flag in [
        Some(""),
        Some("0"),
        Some("false"),
        Some("true"),
        Some("yes"),
        Some(" 1"),
        Some("1 "),
    ] {
        let refusal = updater_gate_from_flag(flag).expect_err("gate must close");
        assert_eq!(refusal.code, UPDATER_SUSPENDED_CODE);
        assert_eq!(refusal.message, UPDATER_SUSPENDED_MESSAGE);
        let structured = refusal.structured_error();
        assert!(structured.starts_with("UPDATER_SUSPENDED: "));
        assert!(structured.contains(NATIVE_UPDATER_ENV));
    }
    assert_eq!(updater_gate_from_flag(None), Ok(()));
    assert_eq!(updater_gate_from_flag(Some("1")), Ok(()));
}

#[cfg(test)]
#[test]
fn updater_gate_blocks_feed_access_and_install_when_turned_off() {
    let source = include_str!("lib.rs");

    let helper = rust_function_body(
        source,
        concat!("fn refuse_update_when_suspended", "(app: &AppHandle)"),
    );
    let helper_gate = helper.find("updater_gate()").expect("helper checks the gate");
    let helper_dialog = helper.find("show_dialog(").expect("helper reports the refusal");
    assert!(helper_gate < helper_dialog, "refusal must be decided before showing anything");
    assert!(!helper.contains("app.updater"));
    assert!(!helper.contains("build_updater"));
    assert!(!helper.contains("download_and_install"));

    let command = rust_function_body(
        source,
        concat!("fn desktop_prompt_update_check", "(app: AppHandle)"),
    );
    let command_gate = command
        .find("refuse_update_when_suspended(&app)")
        .expect("IPC command must check the H-2 gate");
    let command_prompt = command
        .find("prompt_update_check(app)")
        .expect("IPC command delegates only after the gate");
    assert!(command_gate < command_prompt, "IPC command must refuse before prompting");
    assert!(command.contains("return Err(error)"));
    assert!(source.contains(concat!(
        "fn desktop_prompt_update_check(app: AppHandle)",
        " -> Result<(), String>"
    )));

    let prompt = rust_function_body(
        source,
        concat!("pub fn prompt_update_check", "(app: AppHandle)"),
    );
    let gate_positions: Vec<usize> = prompt
        .match_indices("refuse_update_when_suspended(&app)")
        .map(|(index, _)| index)
        .collect();
    assert!(gate_positions.len() >= 3, "gate must guard entry, feed check and install");
    let plugin_pos = prompt.find("build_updater(&app)").expect("updater initialization");
    let check_pos = prompt.find("updater.check().await").expect("feed check");
    let confirm_pos = prompt.find("if !confirmed").expect("confirmation branch");
    let install_pos = prompt.find("download_and_install").expect("install call");
    assert!(gate_positions[0] < plugin_pos, "gate must run before updater init/feed");
    assert!(plugin_pos < check_pos && check_pos < install_pos);
    let install_gate = *gate_positions.last().expect("install gate");
    assert!(confirm_pos < install_gate && install_gate < install_pos, "install must be re-gated after confirmation");

    let run_start = source
        .rfind(concat!("pub fn run", "()"))
        .expect("run exists");
    let run_body = &source[run_start..];
    let plugin_gate = run_body
        .find("if updater_gate().is_ok()")
        .expect("updater plugin registration must be gated");
    let plugin_registration = run_body
        .find("tauri_plugin_updater::Builder::new()")
        .expect("updater plugin registration");
    assert!(plugin_gate < plugin_registration, "updater plugin must not initialize when turned off");

    let notice = rust_function_body(source, concat!("fn start_update_notice", "(app: AppHandle)"));
    let notice_gate = notice.find("updater_gate().is_err()").expect("quiet check is gated");
    let notice_check = notice.find("refresh_available_update").expect("quiet check");
    assert!(notice_gate < notice_check, "quiet check must be gated first");
    assert!(notice.contains("is_production_release"), "only an installed release checks by itself");
    let refresh = rust_function_body(
        source,
        concat!("async fn refresh_available_update", "(app: &AppHandle)"),
    );
    assert!(!refresh.contains("install"), "the quiet check must never install");
    assert!(!refresh.contains("download"), "the quiet check must never download");
}

/// Windows ends the process inside `download_and_install`, so the backend has to
/// stop in the hook that runs before the installer starts, not after the call.
#[cfg(test)]
#[test]
fn update_stops_the_backend_before_the_installer_and_recovers_when_it_fails() {
    let source = include_str!("lib.rs");
    let builder = rust_function_body(source, concat!("fn build_updater", "(app: &AppHandle)"));
    let hook = builder.find("on_before_exit(").expect("exit hook");
    let stop = builder.find("shutdown_backend(").expect("hook stops the backend");
    let cleanup = builder.find("cleanup_before_exit()").expect("hook keeps the plugin default cleanup");
    let build = builder.find(".build()").expect("builder is built");
    assert!(hook < stop && stop < cleanup && cleanup < build);

    let prompt = rust_function_body(source, concat!("pub fn prompt_update_check", "(app: AppHandle)"));
    let install = prompt.find("download_and_install").expect("install call");
    let stopped = prompt.find("exiting.load(").expect("failure path checks whether the backend stopped");
    let restart = prompt.find("app.restart()").expect("failure path restarts this version");
    assert!(install < stopped && stopped < restart);
}

fn show_node_missing_and_exit(app: &AppHandle) {
    let (sender, receiver) = std::sync::mpsc::channel::<()>();
    app.dialog()
        .message(server_manager::NODE_MISSING_MESSAGE)
        .title("Orca Agentic Bot Console • ต้องติดตั้ง Node.js 22 LTS")
        .kind(MessageDialogKind::Error)
        .buttons(MessageDialogButtons::Ok)
        .show(move |_| {
            let _ = sender.send(());
        });
    // รอให้ผู้ใช้อ่านข้อความก่อนปิดโปรแกรม (ห้ามปิดเงียบ)
    let _ = receiver.recv_timeout(Duration::from_secs(600));
    app.exit(1);
}

fn show_server_error_and_exit(app: &AppHandle) {
    let (sender, receiver) = std::sync::mpsc::channel::<()>();
    app.dialog()
        .message(server_manager::SERVER_START_FAILED_MESSAGE)
        .title("Orca Agentic Bot Console • เริ่มเซิร์ฟเวอร์ไม่สำเร็จ")
        .kind(MessageDialogKind::Error)
        .buttons(MessageDialogButtons::Ok)
        .show(move |_| {
            let _ = sender.send(());
        });
    let _ = receiver.recv_timeout(Duration::from_secs(600));
    app.exit(1);
}

/// สคริปต์ที่ฉีดก่อนหน้าเว็บโหลด (W4 ใช้ global เหล่านี้ตรวจว่าเป็นแอป Windows)
fn desktop_init_script() -> String {
    format!(
        r#"(function () {{
  window.__ORCA_DESKTOP__ = true;
  window.__ORCA_APP_VERSION__ = "{version}";
  function orcaInvoke(command) {{
    var internals = window.__TAURI_INTERNALS__;
    if (!internals || typeof internals.invoke !== "function") {{
      return Promise.reject(new Error("desktop bridge unavailable"));
    }}
    return internals.invoke(command, {{}});
  }}
  window.__ORCA_CHECK_UPDATES__ = function () {{
    orcaInvoke("desktop_prompt_update_check").catch(function () {{}});
  }};
  window.__ORCA_OPEN_DATA_DIR__ = function () {{
    return orcaInvoke("desktop_open_data_dir");
  }};
}})();"#,
        version = env!("CARGO_PKG_VERSION")
    )
}

/// สิทธิ์ขั้นต่ำสำหรับ WebView ที่โหลด UI จาก Backend บน loopback
const REMOTE_PERMISSIONS: &[&str] = &[
    "allow-desktop-autostart-get",
    "allow-desktop-autostart-set",
    "allow-desktop-prompt-update-check",
    "allow-desktop-available-update",
    "allow-desktop-open-data-dir",
];

/// ให้สิทธิ์ IPC เฉพาะพอร์ตที่ Backend ใช้จริง (ไม่ hardcode 3000)
fn loopback_remote_capability(port: u16) -> CapabilityBuilder {
    let mut capability = CapabilityBuilder::new("loopback-remote")
        .local(false)
        .remote(format!("http://127.0.0.1:{port}/*"))
        .webview("main");
    for permission in REMOTE_PERMISSIONS {
        capability = capability.permission(*permission);
    }
    capability
}

fn grant_loopback_remote_capability(app: &AppHandle, port: u16) {
    if let Err(error) = app.add_capability(loopback_remote_capability(port)) {
        eprintln!("cannot grant loopback remote capability: {error}");
    }
}

#[cfg(test)]
#[test]
fn webview_capability_only_grants_the_ui_wrappers_at_the_backend_origin() {
    use tauri::ipc::{Origin, RuntimeCapability};
    use tauri::utils::acl::capability::CapabilityFile;

    let CapabilityFile::Capability(capability) = loopback_remote_capability(4141).build() else {
        panic!("expected a single capability");
    };
    let capability = serde_json::to_value(capability).expect("serialize capability");
    assert_eq!(capability["local"], false);
    assert_eq!(
        capability["remote"]["urls"],
        serde_json::json!(["http://127.0.0.1:4141/*"])
    );
    assert_eq!(capability["webviews"], serde_json::json!(["main"]));
    assert!(capability
        .get("windows")
        .map_or(true, |windows| windows == &serde_json::json!([])));
    assert_eq!(
        capability["permissions"],
        serde_json::json!([
            "allow-desktop-autostart-get",
            "allow-desktop-autostart-set",
            "allow-desktop-prompt-update-check",
            "allow-desktop-available-update",
            "allow-desktop-open-data-dir",
        ])
    );

    let mut context: tauri::Context<tauri::Wry> = tauri::generate_context!();
    let authority = context.runtime_authority_mut();
    let remote = |url: &str| Origin::Remote {
        url: url.parse().unwrap(),
    };
    let backend = remote("http://127.0.0.1:4141/");
    assert!(authority
        .resolve_access("desktop_autostart_get", "main", "main", &backend)
        .is_none());
    authority
        .add_capability(loopback_remote_capability(4141))
        .unwrap();
    for name in [
        "desktop_autostart_get",
        "desktop_autostart_set",
        "desktop_prompt_update_check",
        "desktop_available_update",
        "desktop_open_data_dir",
    ] {
        assert!(authority
            .resolve_access(name, "main", "main", &backend)
            .is_some());
        assert!(authority
            .resolve_access(name, "main", "another-view", &backend)
            .is_none());
        for origin in [
            Origin::Local,
            remote("http://127.0.0.1:4142/"),
            remote("http://localhost:4141/"),
            remote("https://console.example.test/"),
        ] {
            assert!(authority
                .resolve_access(name, "main", "main", &origin)
                .is_none());
        }
    }
    for name in [
        "desktop_install_update",
        "desktop_reset_password",
        "reset_password",
        "password_reset",
        "prompt_password_reset",
        "plugin:updater|install",
        "plugin:opener|open_path",
        "plugin:clipboard-manager|write_text",
        "plugin:dialog|confirm",
    ] {
        assert!(authority
            .resolve_access(name, "main", "main", &backend)
            .is_none());
    }
    assert!(
        REMOTE_PERMISSIONS
            .iter()
            .all(|permission| !permission.contains("reset") && !permission.contains("password")),
        "REMOTE_PERMISSIONS must never include any password reset permission"
    );
}

/// สร้างหน้าต่าง WebView2 หลัง Healthcheck ผ่านแล้วเท่านั้น
fn open_main_window(app: AppHandle, port: u16) {
    let start_minimized = app.state::<AppState>().start_minimized;
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let url_text = format!("http://127.0.0.1:{port}");
        let Ok(url) = url_text.parse() else {
            eprintln!("invalid loopback url: {url_text}");
            show_dialog(
                &handle,
                "Orca Agentic Bot Console",
                "ที่อยู่ของเซิร์ฟเวอร์ภายในไม่ถูกต้อง กรุณาเปิดโปรแกรมใหม่อีกครั้ง",
                MessageDialogKind::Error,
            );
            return;
        };

        let builder =
            tauri::WebviewWindowBuilder::new(&handle, "main", tauri::WebviewUrl::External(url))
                .title("Orca Agentic Bot Console")
                .inner_size(1280.0, 800.0)
                .min_inner_size(960.0, 640.0)
                .initialization_script(desktop_init_script())
                .visible(!start_minimized)
                .center();

        match builder.build() {
            Ok(window) => {
                if !start_minimized {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            }
            Err(error) => {
                eprintln!("failed to open main window: {error}");
                show_dialog(
                    &handle,
                    "Orca Agentic Bot Console",
                    "ไม่สามารถเปิดหน้าต่างโปรแกรมได้ กรุณาเปิดโปรแกรมใหม่อีกครั้ง",
                    MessageDialogKind::Error,
                );
            }
        }
    });
}

fn bootstrap(app: AppHandle) {
    let node = match server_manager::find_node() {
        Ok(node) => node,
        Err(error) => {
            eprintln!("{error}");
            show_node_missing_and_exit(&app);
            return;
        }
    };

    let data_dir = server_manager::resolve_data_dir();
    if let Err(error) = std::fs::create_dir_all(&data_dir) {
        eprintln!("cannot create data dir: {error}");
    }

    // Only a real installed (release, non-dev) launch of the default data dir
    // stamps the live-install marker. Debug/Tauri-dev builds and any explicit
    // DATA_DIR override keep the remote-access fake provider.
    if server_manager::is_production_release(tauri::is_dev(), cfg!(debug_assertions))
        && !server_manager::has_explicit_data_dir_override()
    {
        if let Err(error) = server_manager::ensure_live_install_marker(&data_dir) {
            eprintln!("cannot write live-install marker: {error}");
        }
    }

    let snapshot = server_manager::read_remote_access_snapshot(&data_dir);
    let port = snapshot.port;

    let resource_dir = app.path().resource_dir().ok();
    let dev = tauri::is_dev();
    let Some(entry) = server_manager::resolve_server_entry(resource_dir.as_deref()) else {
        eprintln!("backend resources missing");
        let message = if dev {
            "ไม่พบไฟล์เซิร์ฟเวอร์สำหรับการพัฒนา กรุณารัน npm run build แล้วเปิดใหม่"
        } else {
            "ไฟล์เซิร์ฟเวอร์ภายในของ Orca Agentic Bot Console ไม่ครบ กรุณาติดตั้งโปรแกรมใหม่จาก GitHub Releases"
        };
        let (sender, receiver) = std::sync::mpsc::channel::<()>();
        app.dialog()
            .message(message)
            .title("Orca Agentic Bot Console • ไม่พบไฟล์เซิร์ฟเวอร์")
            .kind(MessageDialogKind::Error)
            .buttons(MessageDialogButtons::Ok)
            .show(move |_| {
                let _ = sender.send(());
            });
        let _ = receiver.recv_timeout(Duration::from_secs(600));
        app.exit(1);
        return;
    };

    let child = match server_manager::spawn_server(&node, &entry, port, &data_dir) {
        Ok(child) => child,
        Err(error) => {
            eprintln!("cannot spawn node backend: {error}");
            show_server_error_and_exit(&app);
            return;
        }
    };

    {
        let state = app.state::<AppState>();
        state.port.store(port, Ordering::SeqCst);
        let mut guard = state
            .child
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *guard = Some(child);
    }

    let wait_result = {
        let state = app.state::<AppState>();
        server_manager::wait_for_backend(&state.child, port, server_manager::HEALTH_TIMEOUT)
    };

    record_backend_ready(&app.state::<AppState>().backend_ready, wait_result);
    if wait_result != server_manager::HealthWait::Ready {
        match wait_result {
            server_manager::HealthWait::ChildExited(code) => {
                eprintln!("backend exited before healthcheck (exit code: {code:?})");
            }
            _ => eprintln!("backend healthcheck failed on 127.0.0.1:{port}"),
        }
        {
            let state = app.state::<AppState>();
            let mut guard = state
                .child
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            server_manager::stop_child(&mut guard);
            state.backend_ready.store(false, Ordering::SeqCst);
        }
        show_server_error_and_exit(&app);
        return;
    }

    grant_loopback_remote_capability(&app, port);
    tray::refresh(&app);
    open_main_window(app.clone(), port);
    start_update_notice(app);
}

#[tauri::command]
fn desktop_autostart_get(app: AppHandle) -> bool {
    app.autolaunch().is_enabled().unwrap_or(false)
}

#[tauri::command]
fn desktop_autostart_set(app: AppHandle, enabled: bool) -> Result<bool, String> {
    let result = if enabled {
        app.autolaunch().enable()
    } else {
        app.autolaunch().disable()
    };
    result.map_err(|error| format!("ปรับ autostart ไม่สำเร็จ: {error}"))?;
    Ok(app.autolaunch().is_enabled().unwrap_or(enabled))
}

#[tauri::command]
fn desktop_prompt_update_check(app: AppHandle) -> Result<(), String> {
    if let Some(error) = refuse_update_when_suspended(&app) {
        return Err(error);
    }
    prompt_update_check(app);
    Ok(())
}

/// เปิดโฟลเดอร์ข้อมูลด้วย File Explorer
///
/// Windows: ห้ามใช้ `app.opener().open_path()` (tauri-plugin-opener 2.7.3 -> open 5.4.5)
/// เพราะ `shell_open_folder()` เรียก `CoInitialize` + `SHOpenFolderAndSelectItems`
/// บน thread ที่ไม่มี message pump ทำให้ค้างตลอดกาล (>12 วินาที), ไม่เปิด Explorer
/// และกิน blocking thread หนึ่งตัวต่อการกดหนึ่งครั้ง (ดู review round 3 ข้อ 1)
///
/// จึงสั่ง `explorer.exe <โฟลเดอร์>` ตรงๆ แบบไม่รอผล: explorer.exe จะส่งงานให้ shell
/// แล้วจบเอง (ปกติ exit code 1) ถ้าไป `.wait()` จะค้างโดยไม่จำเป็น
#[cfg(windows)]
fn open_directory(_app: &AppHandle, data_dir: &Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStringExt;
    use windows_sys::Win32::System::SystemInformation::GetSystemWindowsDirectoryW;

    let mut buffer = [0u16; 260];
    let len =
        unsafe { GetSystemWindowsDirectoryW(buffer.as_mut_ptr(), buffer.len() as u32) } as usize;
    if len == 0 || len >= buffer.len() {
        return Err("ไม่พบโฟลเดอร์ระบบ Windows สำหรับเปิด File Explorer".into());
    }
    let windows = std::path::PathBuf::from(std::ffi::OsString::from_wide(&buffer[..len]));
    let dir = server_manager::simplify_path(data_dir);
    std::process::Command::new(windows.join("explorer.exe"))
        .arg(&dir)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map(|_| ())
        .map_err(|error| format!("เปิดโฟลเดอร์ข้อมูลไม่สำเร็จ: {error}"))
}

/// เปิดโฟลเดอร์ข้อมูลด้วยตัวช่วยของ Tauri (เฉพาะแพลตฟอร์มที่ไม่ใช่ Windows)
#[cfg(not(windows))]
fn open_directory(app: &AppHandle, data_dir: &Path) -> Result<(), String> {
    app.opener()
        .open_path(data_dir.to_string_lossy().to_string(), None::<&str>)
        .map_err(|error| format!("เปิดโฟลเดอร์ข้อมูลไม่สำเร็จ: {error}"))
}

#[tauri::command]
async fn desktop_open_data_dir(app: AppHandle) -> Result<(), String> {
    // async เพื่อไม่ให้งานนี้กิน main/WebView2 STA thread (ดู review round 2 ข้อ 1)
    let data_dir = server_manager::resolve_data_dir();
    std::fs::create_dir_all(&data_dir)
        .map_err(|error| format!("สร้างโฟลเดอร์ข้อมูลไม่สำเร็จ: {error}"))?;
    open_directory(&app, &data_dir)
}

/// รุ่นใหม่ที่รออยู่ ถ้ามี (อ่านอย่างเดียว ไม่ตรวจและไม่ลงอะไร)
#[tauri::command]
fn desktop_available_update(state: tauri::State<'_, AppState>) -> Option<String> {
    state
        .available_update
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone()
}

/// ตัวอัปเดตที่ปิด Backend ให้เรียบร้อยก่อนเปิดตัวติดตั้ง
///
/// บน Windows ปลั๊กอินเรียก `std::process::exit(0)` ทันทีที่เปิดตัวติดตั้งได้ โค้ดหลัง
/// `download_and_install` จึงไม่ถูกเรียก การตั้ง hook เองจะแทน hook เดิมของปลั๊กอิน
/// จึงต้องเรียก `cleanup_before_exit` ต่อด้วย
fn build_updater(app: &AppHandle) -> tauri_plugin_updater::Result<tauri_plugin_updater::Updater> {
    let hook_app = app.clone();
    app.updater_builder()
        .on_before_exit(move || {
            shutdown_backend(&hook_app);
            hook_app.cleanup_before_exit();
        })
        .build()
}

/// ถาม feed เงียบ ๆ ว่ามีรุ่นใหม่ไหม จำไว้แค่เลขรุ่น ไม่โหลดและไม่ลง
async fn refresh_available_update(app: &AppHandle) {
    let found = match app.updater() {
        Ok(updater) => match updater.check().await {
            Ok(update) => update.map(|update| update.version),
            Err(error) => {
                eprintln!("quiet update check failed: {error}");
                return;
            }
        },
        Err(error) => {
            eprintln!("updater init failed: {error}");
            return;
        }
    };
    let state = app.state::<AppState>();
    let mut available = state
        .available_update
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    *available = found;
}

/// ตรวจเงียบ ๆ หลังเปิดหน้าต่าง แล้ววันละครั้ง เฉพาะตัวที่ติดตั้งจริงและไม่ได้ปิดอัปเดตไว้
fn start_update_notice(app: AppHandle) {
    if updater_gate().is_err()
        || !server_manager::is_production_release(tauri::is_dev(), cfg!(debug_assertions))
    {
        return;
    }
    if server_manager::REHEARSAL {
        prompt_update_check(app);
        return;
    }
    std::thread::spawn(move || {
        std::thread::sleep(UPDATE_NOTICE_DELAY);
        loop {
            tauri::async_runtime::block_on(refresh_available_update(&app));
            std::thread::sleep(UPDATE_NOTICE_INTERVAL);
        }
    });
}

/// คืนสิทธิ์กดอัปเดตเมื่อจบทุกทาง
struct UpdatingGuard(AppHandle);

impl Drop for UpdatingGuard {
    fn drop(&mut self) {
        self.0
            .state::<AppState>()
            .updating
            .store(false, Ordering::SeqCst);
    }
}

/// ตรวจหาอัปเดตแบบมี Dialog ภาษาไทย (ใช้จากเมนู System Tray และหน้าตั้งค่า)
pub fn prompt_update_check(app: AppHandle) {
    if refuse_update_when_suspended(&app).is_some() {
        return;
    }
    if app.state::<AppState>().updating.swap(true, Ordering::SeqCst) {
        return;
    }
    tauri::async_runtime::spawn(async move {
        let _guard = UpdatingGuard(app.clone());
        // H-2 gate: re-check before touching the plugin or feed.
        if refuse_update_when_suspended(&app).is_some() {
            return;
        }
        let updater = match build_updater(&app) {
            Ok(updater) => updater,
            Err(error) => {
                eprintln!("updater init failed: {error}");
                show_dialog(
                    &app,
                    "Orca Agentic Bot Console • อัปเดตโปรแกรม",
                    "ตรวจหาอัปเดตไม่สำเร็จ กรุณาลองใหม่อีกครั้งภายหลัง",
                    MessageDialogKind::Error,
                );
                return;
            }
        };

        match updater.check().await {
            Ok(Some(update)) => {
                let version = update.version.clone();
                let dialog_app = app.clone();
                // ตัวซ้อมอัปเดตไม่มีคนนั่งกด ตัวจริงถามเจ้าของทุกครั้ง
                let confirmed = server_manager::REHEARSAL || tauri::async_runtime::spawn_blocking(move || {
                    dialog_app
                        .dialog()
                        .message(format!(
                            "มี Orca Agentic Bot Console รุ่น v{version} พร้อมอัปเดต ต้องการอัปเดตและรีสตาร์ทตอนนี้หรือไม่?"
                        ))
                        .title("Orca Agentic Bot Console • อัปเดตโปรแกรม")
                        .buttons(MessageDialogButtons::YesNo)
                        .blocking_show()
                })
                .await
                .unwrap_or(false);

                if !confirmed {
                    return;
                }

                // H-2 defense-in-depth: never download/install while gated.
                if refuse_update_when_suspended(&app).is_some() {
                    return;
                }

                if let Err(error) = update
                    .download_and_install(|_chunk, _total| {}, || {})
                    .await
                {
                    eprintln!("update install failed: {error}");
                    // hook ปิด Backend ไปแล้วแต่ตัวติดตั้งไม่เปิด: เปิดรุ่นเดิมกลับมาทำงานต่อ
                    if app.state::<AppState>().exiting.load(Ordering::SeqCst) {
                        app.restart();
                    }
                    show_dialog(
                        &app,
                        "Orca Agentic Bot Console • อัปเดตโปรแกรม",
                        "ติดตั้งอัปเดตไม่สำเร็จ รุ่นเดิมยังใช้ได้ตามปกติ กรุณาลองใหม่อีกครั้งภายหลัง",
                        MessageDialogKind::Error,
                    );
                    return;
                }

                // Windows ไม่มาถึงบรรทัดนี้ (โปรแกรมปิดตัวเองตอนเปิดตัวติดตั้ง) แพลตฟอร์มอื่นรีสตาร์ทเอง
                shutdown_backend(&app);
                app.restart();
            }
            Ok(None) => {
                show_dialog(
                    &app,
                    "Orca Agentic Bot Console • อัปเดตโปรแกรม",
                    &format!(
                        "คุณใช้ Orca Agentic Bot Console รุ่นล่าสุดแล้ว (v{})",
                        env!("CARGO_PKG_VERSION")
                    ),
                    MessageDialogKind::Info,
                );
            }
            Err(error) => {
                eprintln!("update check failed: {error}");
                show_dialog(
                    &app,
                    "Orca Agentic Bot Console • อัปเดตโปรแกรม",
                    "ตรวจหาอัปเดตไม่สำเร็จ กรุณาลองใหม่อีกครั้งภายหลัง",
                    MessageDialogKind::Error,
                );
            }
        }
    });
}

/// รีเซ็ตรหัสผ่านผ่าน Native System Tray + Native OS Dialog เท่านั้น (ไม่มี Tauri IPC command)
pub fn prompt_password_reset(app: AppHandle) {
    let state = app.state::<AppState>();
    match begin_password_reset(
        &state.backend_ready,
        &state.backend_restart_pending,
        &state.resetting_password,
    ) {
        PasswordResetStart::Started => {}
        PasswordResetStart::AlreadyRunning => return,
        PasswordResetStart::BackendUnavailable => {
            show_dialog(
                &app,
                "Orca Agentic Bot Console • รีเซ็ตรหัสผ่าน",
                "กรุณารอให้ Orca Agentic Bot Console เริ่มทำงานเสร็จก่อน แล้วจึงลองรีเซ็ตรหัสผ่านอีกครั้ง",
                MessageDialogKind::Info,
            );
            return;
        }
    }
    std::thread::spawn(move || {
        struct ResetGuard(AppHandle);
        impl Drop for ResetGuard {
            fn drop(&mut self) {
                self.0
                    .state::<AppState>()
                    .resetting_password
                    .store(false, Ordering::SeqCst);
            }
        }
        let _guard = ResetGuard(app.clone());

        let confirmed = app
            .dialog()
            .message(
                "ต้องการรีเซ็ตรหัสผ่านของ Orca Agentic Bot Console หรือไม่?\n\n\
                 • ระบบจะลบรหัสผ่านเดิมและคืนค่าบังคับใช้รหัสผ่านบนคอมหลัก\n\
                 • เซสชันที่ล็อกอินด้วยรหัสผ่านทั้งหมดจะถูกออกจากระบบทันที\n\
                 • อุปกรณ์มือถือที่จับคู่ไว้แล้วจะยังใช้งานต่อได้ตามเดิม (เพิกถอนแยกได้ในหน้าตั้งค่า)",
            )
            .title("Orca Agentic Bot Console • รีเซ็ตรหัสผ่าน")
            .kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::YesNo)
            .blocking_show();

        if !confirmed {
            return;
        }

        let node = match server_manager::find_node() {
            Ok(node) => node,
            Err(_) => {
                show_dialog(
                    &app,
                    "Orca Agentic Bot Console • รีเซ็ตรหัสผ่าน",
                    server_manager::NODE_MISSING_MESSAGE,
                    MessageDialogKind::Error,
                );
                return;
            }
        };

        let resource_dir = app.path().resource_dir().ok();
        let Some(entry) = server_manager::resolve_server_entry(resource_dir.as_deref()) else {
            show_dialog(
                &app,
                "Orca Agentic Bot Console • รีเซ็ตรหัสผ่าน",
                "ไม่พบไฟล์เซิร์ฟเวอร์ภายในของ Orca Agentic Bot Console กรุณาติดตั้งโปรแกรมใหม่",
                MessageDialogKind::Error,
            );
            return;
        };

        let data_dir = server_manager::resolve_data_dir();
        if let Err(error) = std::fs::create_dir_all(&data_dir) {
            eprintln!("cannot create data dir before reset: {error}");
        }

        // 1. จดจำพอร์ตที่กำลังฟังอยู่จริง แล้วหยุด Node child เดิมเพื่อกันสถานะค้างแข่งกับการรีเซ็ต
        let existing_port = app.state::<AppState>().port.load(Ordering::SeqCst);
        {
            let state = app.state::<AppState>();
            let mut guard = state
                .child
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            server_manager::stop_child(&mut guard);
            state.backend_ready.store(false, Ordering::SeqCst);
        }

        // 2. รันตัวช่วยรีเซ็ตออฟไลน์ (ไม่ผ่าน HTTP และไม่แตะ devices.json; กู้ stale settings.lock ได้ถ้า child ถูกหยุดกลางทาง)
        let reset_result = server_manager::run_reset_password_cli(&node, &entry, &data_dir);

        // 3. เริ่ม Node Backend ใหม่บนพอร์ตเดิมที่กำลังฟังอยู่ (ไม่สลับไปพอร์ตที่เพิ่งแก้ใน settings.json เพื่อไม่ให้หลุดจากอุโมงค์ระยะไกล)
        let snapshot = server_manager::read_remote_access_snapshot(&data_dir);
        let port = server_manager::restart_port(existing_port, snapshot.port);
        let restart_ok = match server_manager::spawn_server(&node, &entry, port, &data_dir) {
            Ok(child) => {
                {
                    let state = app.state::<AppState>();
                    state.port.store(port, Ordering::SeqCst);
                    let mut guard = state
                        .child
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    *guard = Some(child);
                }
                let wait_result = {
                    let state = app.state::<AppState>();
                    server_manager::wait_for_backend(
                        &state.child,
                        port,
                        server_manager::HEALTH_TIMEOUT,
                    )
                };
                record_backend_ready(&app.state::<AppState>().backend_ready, wait_result);
                if wait_result == server_manager::HealthWait::Ready {
                    app.state::<AppState>()
                        .backend_restart_pending
                        .store(false, Ordering::SeqCst);
                    grant_loopback_remote_capability(&app, port);
                    tray::refresh(&app);
                    true
                } else {
                    let state = app.state::<AppState>();
                    let mut guard = state
                        .child
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    server_manager::stop_child(&mut guard);
                    false
                }
            }
            Err(error) => {
                eprintln!("cannot restart node backend after reset: {error}");
                false
            }
        };

        if !restart_ok {
            let state = app.state::<AppState>();
            record_failed_backend_restart(&state.backend_ready, &state.backend_restart_pending);
            show_dialog(
                &app,
                "Orca Agentic Bot Console • เริ่มเซิร์ฟเวอร์ไม่สำเร็จ",
                server_manager::SERVER_START_FAILED_MESSAGE,
                MessageDialogKind::Error,
            );
            return;
        }

        match reset_result {
            Ok(outcome) if outcome.exit_code == 0 => {
                let handle = app.clone();
                let _ = app.run_on_main_thread(move || {
                    let url_text = format!("http://127.0.0.1:{port}/");
                    if let Some(window) = handle.get_webview_window("main") {
                        if let Ok(url) = url_text.parse() {
                            let _ = window.navigate(url);
                        }
                        let _ = window.show();
                        let _ = window.unminimize();
                        let _ = window.set_focus();
                    } else {
                        open_main_window(handle.clone(), port);
                    }
                });
                show_dialog(
                    &app,
                    "Orca Agentic Bot Console • รีเซ็ตรหัสผ่านสำเร็จ",
                    "รีเซ็ตรหัสผ่านสำเร็จแล้ว กรุณาตั้งรหัสผ่านใหม่ในหน้าต่าง Orca Agentic Bot Console\n\
                     (เซสชันรหัสผ่านเดิมทั้งหมดถูกออกจากระบบแล้ว และอุปกรณ์มือถือที่จับคู่ไว้ยังคงใช้งานได้ตามเดิม)",
                    MessageDialogKind::Info,
                );
            }
            Ok(outcome) if outcome.exit_code == 3 => {
                show_dialog(
                    &app,
                    "Orca Agentic Bot Console • ไฟล์ตั้งค่าเสียหาย",
                    "ไฟล์ settings.json เสียหายหรืออ่านไม่ได้ จึงไม่สามารถรีเซ็ตรหัสผ่านได้ กรุณากู้คืนจากโฟลเดอร์ backups บนเครื่องคอมหลัก",
                    MessageDialogKind::Error,
                );
            }
            Ok(outcome) if outcome.exit_code == 4 => {
                let message = match outcome.retry_after_sec {
                    Some(sec) => format!(
                        "รีเซ็ตรหัสผ่านถี่เกินกำหนด กรุณารอ {sec} วินาที แล้วลองใหม่อีกครั้ง"
                    ),
                    None => outcome.message.unwrap_or_else(|| {
                        "รีเซ็ตรหัสผ่านถี่เกินกำหนด กรุณารอสักครู่แล้วลองใหม่อีกครั้ง".to_string()
                    }),
                };
                show_dialog(
                    &app,
                    "Orca Agentic Bot Console • รีเซ็ตรหัสผ่าน",
                    &message,
                    MessageDialogKind::Warning,
                );
            }
            Ok(outcome) if outcome.exit_code == 5 => {
                show_dialog(
                    &app,
                    "Orca Agentic Bot Console • รีเซ็ตรหัสผ่าน",
                    "เครื่องนี้ยังไม่ได้ตั้งรหัสผ่าน กรุณาเปิดหน้าต่าง Orca Agentic Bot Console เพื่อตั้งรหัสผ่านครั้งแรก",
                    MessageDialogKind::Info,
                );
            }
            Ok(outcome) if outcome.exit_code == 6 => {
                show_dialog(
                    &app,
                    "Orca Agentic Bot Console • เซิร์ฟเวอร์ยังทำงานอยู่",
                    "พบเซิร์ฟเวอร์ Orca Agentic Bot Console อื่นกำลังใช้งานโฟลเดอร์ข้อมูลนี้อยู่ กรุณาปิดเซิร์ฟเวอร์นั้นก่อนแล้วลองใหม่อีกครั้ง",
                    MessageDialogKind::Warning,
                );
            }
            Ok(outcome) => {
                let message = outcome.message.unwrap_or_else(|| {
                    "รีเซ็ตรหัสผ่านไม่สำเร็จ กรุณาตรวจสอบไฟล์การตั้งค่าแล้วลองใหม่อีกครั้ง".to_string()
                });
                show_dialog(
                    &app,
                    "Orca Agentic Bot Console • รีเซ็ตรหัสผ่านไม่สำเร็จ",
                    &message,
                    MessageDialogKind::Error,
                );
            }
            Err(message) => {
                show_dialog(
                    &app,
                    "Orca Agentic Bot Console • รีเซ็ตรหัสผ่านไม่สำเร็จ",
                    &message,
                    MessageDialogKind::Error,
                );
            }
        }
    });
}

/// ปิด Backend ให้สะอาด (เรียกครั้งเดียว)
pub fn shutdown_backend(app: &AppHandle) {
    let state = app.state::<AppState>();
    if state.exiting.swap(true, Ordering::SeqCst) {
        return;
    }
    let mut guard = state
        .child
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    server_manager::stop_child(&mut guard);
}

pub fn run() {
    let args: Vec<String> = std::env::args().collect();
    // The Node backend invokes this same executable (with the env var set by
    // `spawn_server`) to stage pre-v2 backups through handle-relative APIs.
    // This branch must run before any Tauri/plugin initialisation.
    if let Some(code) = server_manager::run_native_staging_cli(&args) {
        std::process::exit(code);
    }
    #[cfg(windows)]
    if let Some(code) = oabc_file_swap::run_oabc_file_swap_cli(&args) {
        std::process::exit(code);
    }
    let start_minimized = args.iter().any(|argument| argument == "--minimized");

    let builder = tauri::Builder::default();
    #[cfg(not(windows))]
    let builder = builder.plugin(tauri_plugin_opener::init());

    let builder = builder
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init());

    // H-2 gate: when the owner turned the updater off on this PC, do not even
    // initialize the plugin.
    let builder = if updater_gate().is_ok() {
        builder.plugin(tauri_plugin_updater::Builder::new().build())
    } else {
        builder
    };

    builder
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            Some(vec!["--minimized"]),
        ))
        .manage(AppState {
            child: Mutex::new(None),
            port: AtomicU16::new(server_manager::DEFAULT_PORT),
            backend_ready: AtomicBool::new(false),
            backend_restart_pending: AtomicBool::new(false),
            start_minimized,
            exiting: AtomicBool::new(false),
            resetting_password: AtomicBool::new(false),
            updating: AtomicBool::new(false),
            available_update: Mutex::new(None),
        })
        .invoke_handler(tauri::generate_handler![
            desktop_autostart_get,
            desktop_autostart_set,
            desktop_prompt_update_check,
            desktop_available_update,
            desktop_open_data_dir
        ])
        .setup(|app| {
            tray::create_tray(app.handle())?;
            let handle = app.handle().clone();
            std::thread::spawn(move || bootstrap(handle));
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                // กด X -> ซ่อนลง System Tray (Backend ยังทำงานต่อ)
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building Orca Agentic Bot Console")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                shutdown_backend(app);
            }
        });
}
