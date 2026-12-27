//! Contract tests for the local Tauri/WebView2 setup (item 190, P2).
//!
//! These lock the decisions that a local build must not drift from silently:
//! the OABC install identity (`com.orca.oabc`, display name `Orca Agentic Bot
//! Console`), per-user NSIS install, an explicit WebView2 bootstrapper, the
//! pinned updater feed/key shape and the absence of any static capability that
//! would grant WebView IPC. The compiled binary basename stays `orca-console`
//! and the default data directory stays `%USERPROFILE%\.orca\console-data` so
//! existing user data is never relocated. Runtime signing, rotation and
//! installer recovery stay outside the repository (H07/H08); the NSIS upgrade
//! identity tradeoff is documented in docs/handbook/setup-run-test-build.md.

use std::fs;
use std::path::{Path, PathBuf};

use serde_json::Value;

fn config() -> Value {
    serde_json::from_str(include_str!("../tauri.conf.json")).expect("tauri.conf.json must be JSON")
}

#[test]
fn install_identity_uses_the_oabc_name_and_identifier() {
    let config = config();
    // OABC rebrand: the Tauri identifier is com.orca.oabc and the display/
    // install name is `Orca Agentic Bot Console` (NSIS currentUser target
    // %LOCALAPPDATA%\Orca Agentic Bot Console). The executable basename stays
    // orca-console and user data stays in %USERPROFILE%\.orca\console-data.
    assert_eq!(config["identifier"], "com.orca.oabc");
    assert_eq!(config["productName"], "Orca Agentic Bot Console");
    assert_eq!(config["version"], env!("CARGO_PKG_VERSION"));
    let product_name = config["productName"].as_str().expect("productName");
    assert!(
        !product_name.contains(['\\', '/', ':']),
        "NSIS derives the install folder from productName"
    );
    // The swap-helper pin hook still targets the unchanged compiled binary.
    assert_eq!(
        config["build"]["beforeBundleCommand"],
        "node scripts/oabc-swap-helper-pin.mjs src-tauri/target/release/orca-console.exe"
    );
    // Existing user data must never be relocated by the app-identity change.
    let data_dir_source = include_str!("server_manager.rs");
    assert!(data_dir_source.contains(".join(\".orca\").join(\"console-data\")"));
}

#[test]
fn packaged_install_is_per_user_nsis_with_an_explicit_webview2_bootstrapper() {
    let config = config();
    assert_eq!(config["bundle"]["targets"], serde_json::json!(["nsis"]));
    assert_eq!(
        config["bundle"]["windows"]["nsis"]["installMode"],
        "currentUser"
    );
    assert_eq!(
        config["bundle"]["windows"]["webviewInstallMode"],
        serde_json::json!({ "type": "downloadBootstrapper", "silent": true })
    );
    // No updater artifacts in a local (`--unsigned`) dev build; the release
    // script overrides this to true only when the signing key is present.
    assert_eq!(config["bundle"]["createUpdaterArtifacts"], true);
}

#[cfg(not(feature = "rehearsal"))]
#[test]
fn a_normal_build_is_never_the_update_rehearsal() {
    assert!(!crate::server_manager::REHEARSAL);
    assert_eq!(crate::server_manager::DEFAULT_PORT, 3000);
    let manifest = include_str!("../Cargo.toml");
    assert!(!manifest.contains("default ="), "no cargo feature is on by default");
    let config = config();
    assert!(config["build"]["features"].is_null());
    assert!(config["plugins"]["updater"]["dangerousInsecureTransportProtocol"].is_null());
}

#[test]
fn updater_pin_stays_on_the_signed_github_release_feed() {
    let config = config();
    let updater = &config["plugins"]["updater"];
    assert_eq!(
        updater["endpoints"],
        serde_json::json!([
            "https://github.com/4ek-1/orca-agentic-bot-console/releases/latest/download/latest.json"
        ])
    );
    assert_eq!(updater["windows"]["installMode"], "passive");
    let pubkey = updater["pubkey"]
        .as_str()
        .expect("pinned updater public key");
    assert!(pubkey.len() >= 100, "pinned public key looks truncated");
    assert!(
        pubkey
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '+' | '/' | '=')),
        "pinned updater key must be base64 text"
    );
    assert!(
        !pubkey.to_ascii_lowercase().contains("private"),
        "no private key material may live in tauri.conf.json"
    );
    assert!(
        !config
            .to_string()
            .to_ascii_lowercase()
            .contains("signing_private_key"),
        "no signing secret may live in tauri.conf.json"
    );
}

#[test]
fn tauri_sources_never_bind_wildcard_or_lan_interfaces() {
    fn collect_rust_sources(dir: &Path, out: &mut Vec<PathBuf>) {
        for entry in fs::read_dir(dir).expect("read src dir") {
            let path = entry.expect("src entry").path();
            if path.is_dir() {
                collect_rust_sources(&path, out);
            } else if path.extension().is_some_and(|extension| extension == "rs") {
                out.push(path);
            }
        }
    }

    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut files = Vec::new();
    collect_rust_sources(&src, &mut files);
    assert!(
        files.len() >= 4,
        "expected the Tauri Rust sources, got {files:?}"
    );

    // Build the needles from fragments so this test does not match its own source.
    let tcp_bind = concat!("Tcp", "Listener::bind");
    let udp_socket = concat!("Udp", "Socket");
    let mut bind_count = 0_usize;
    for file in files {
        let text = fs::read_to_string(&file).expect("read Rust source");
        for (index, line) in text.lines().enumerate() {
            let location = format!("{}:{}", file.display(), index + 1);
            assert!(
                !line.contains(udp_socket),
                "{location}: UDP sockets are not allowed; they trigger an inbound firewall prompt"
            );
            if line.contains(tcp_bind) {
                bind_count += 1;
                assert!(
                    line.contains("127.0.0.1") || line.contains("::1"),
                    "{location}: every bind must be loopback-only, found: {line}"
                );
            }
        }
    }
    assert!(
        bind_count >= 5,
        "expected the production port/health checks and test fixtures to bind, found {bind_count}"
    );
}

#[test]
fn no_static_capability_grants_webview_ipc() {
    let config = config();
    // The window is created only after the loopback health check; it is not
    // declared in tauri.conf.json.
    assert_eq!(config["app"]["windows"], serde_json::json!([]));

    // WebView IPC is granted at runtime by `loopback_remote_capability` for the
    // actual port. A static capability file would widen that surface (or grant
    // local-file access), so P2 must ship none.
    let capabilities = Path::new(env!("CARGO_MANIFEST_DIR")).join("capabilities");
    if capabilities.is_dir() {
        let entries: Vec<String> = fs::read_dir(&capabilities)
            .expect("read capabilities dir")
            .map(|entry| {
                entry
                    .expect("capability entry")
                    .file_name()
                    .to_string_lossy()
                    .into_owned()
            })
            .collect();
        assert!(
            entries.is_empty(),
            "P2 must not ship static capabilities, found: {entries:?}"
        );
    }
}
