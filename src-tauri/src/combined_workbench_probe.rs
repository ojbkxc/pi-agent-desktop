//! Test-only observer for the exact independent native/Next candidate.
//! Neither the capability nor the receipt can authorize runtime writes.
use tauri::{AppHandle, Manager, Url, WebviewWindow};

const SESSION: &str = "session=independent-combined-workbench-fixture";

fn exact_url(url: &Url, selected: bool) -> bool {
    url.scheme() == "http"
        && url.host_str() == Some("127.0.0.1")
        && url.port() == Some(30142)
        && url.path() == "/"
        && url.query() == if selected { Some(SESSION) } else { None }
        && url.fragment().is_none()
        && url.username().is_empty()
        && url.password().is_none()
}

fn enabled(app: &AppHandle) -> bool {
    #[cfg(all(target_os = "linux", feature = "independent-query-probe"))]
    {
        use std::{env, ffi::OsStr, path::PathBuf};
        crate::INDEPENDENT_DEV
            && !cfg!(feature = "custom-protocol")
            && app.config().identifier == crate::INDEPENDENT_DEV_IDENTIFIER
            && crate::independent_runtime_configured()
            && crate::independent_probe_temp_root()
            && env::var_os("PI_INDEPENDENT_QUERY_PROBE").as_deref() == Some(OsStr::new("1"))
            && env::var_os("PI_INDEPENDENT_COMBINED_WORKBENCH_PROBE").as_deref()
                == Some(OsStr::new("1"))
            && env::var_os("PI_INDEPENDENT_V2_PROBE").is_none()
            && env::var_os("PI_INDEPENDENT_V2_SESSION_PROBE").is_none()
            && env::var_os("PI_INDEPENDENT_DATA_ROOT")
                .map(PathBuf::from)
                .and_then(|root| root.parent()?.file_name()?.to_str().map(str::to_owned))
                .is_some_and(|name| name.starts_with("pi-independent-native-smoke-combined-"))
    }
    #[cfg(not(all(target_os = "linux", feature = "independent-query-probe")))]
    {
        let _ = app;
        false
    }
}

pub(crate) fn initialization_script(app: &AppHandle, url: &Url) -> Option<&'static str> {
    (enabled(app) && exact_url(url, false)).then_some(include_str!("combined_workbench_probe.js"))
}

// Bounded diagnostics only. Each fixed checkpoint may be emitted once from
// the same opt-in synthetic window; no user text, path, token or raw error is
// accepted or logged. These markers cannot grant a successful probe receipt.
const PHASES: &[&str] = &[
    "bridge-ready",
    "native-marker",
    "production-assets",
    "sidebar-visible",
    "synthetic-row-visible",
    "synthetic-row-clicked",
    "selection-url",
    "composer-visible",
    "user-history-visible",
    "assistant-history-visible",
    "token-verified",
    "session-http-ok",
    "session-list-verified",
    "update-denied",
    "token-rejected",
    "session-http-rejected",
    "session-list-rejected",
    "update-rejected",
    "final-receipt-rejected",
    "observer-error",
    "observer-timeout",
];

#[tauri::command]
pub(crate) fn report_independent_combined_workbench_phase(
    webview: WebviewWindow,
    phase: String,
) -> serde_json::Value {
    if !enabled(webview.app_handle())
        || webview.label() != crate::shell::WINDOW_LABEL
        || !webview
            .url()
            .is_ok_and(|url| exact_url(&url, false) || exact_url(&url, true))
    {
        return serde_json::json!({"status":"unsupported"});
    }
    #[cfg(target_os = "linux")]
    if crate::instance_lock_path()
        .as_deref()
        .and_then(crate::read_lock_pid)
        != Some(std::process::id() as i32)
    {
        return serde_json::json!({"status":"rejected"});
    }
    let Some(index) = PHASES.iter().position(|allowed| *allowed == phase.as_str()) else {
        return serde_json::json!({"status":"rejected"});
    };
    static REPORTED_PHASES: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let bit = 1_u64 << index;
    if REPORTED_PHASES.fetch_or(bit, std::sync::atomic::Ordering::AcqRel) & bit == 0 {
        println!("INDEPENDENT_COMBINED_PHASE_V1:{}", PHASES[index]);
    }
    serde_json::json!({"status":"diagnostic"})
}

#[tauri::command]
pub(crate) fn report_independent_combined_workbench_probe(
    webview: WebviewWindow,
    serialized: String,
) -> serde_json::Value {
    if !enabled(webview.app_handle())
        || webview.label() != crate::shell::WINDOW_LABEL
        || !webview.url().is_ok_and(|url| exact_url(&url, true))
    {
        return serde_json::json!({"status":"unsupported"});
    }
    let expected = serde_json::json!({
        "schemaVersion":1, "kind":"real-independent-workbench",
        "nativeMarker":true,"productionAssets":true,"sidebar":true,
        "composer":true,"syntheticHistory":true,"readOnlySession":true,"updateDenied":true
    });
    if serialized.len() > 1024
        || serde_json::from_str::<serde_json::Value>(&serialized)
            .ok()
            .as_ref()
            != Some(&expected)
    {
        return serde_json::json!({"status":"rejected"});
    }
    #[cfg(target_os = "linux")]
    if crate::instance_lock_path()
        .as_deref()
        .and_then(crate::read_lock_pid)
        != Some(std::process::id() as i32)
    {
        return serde_json::json!({"status":"rejected"});
    }
    static REPORTED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    if REPORTED.swap(true, std::sync::atomic::Ordering::AcqRel) {
        return serde_json::json!({"status":"rejected"});
    }
    println!("INDEPENDENT_COMBINED_WORKBENCH_VERIFIED_V1");
    serde_json::json!({"status":"verified"})
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_fixed_loopback_and_synthetic_selection() {
        let root = "http://127.0.0.1:30142/";
        assert!(exact_url(&Url::parse(root).unwrap(), false));
        assert!(exact_url(
            &Url::parse(&format!("{root}?{SESSION}")).unwrap(),
            true
        ));
        for bad in [
            "http://localhost:30142/",
            "http://127.0.0.1:30141/",
            "http://x@127.0.0.1:30142/",
            "https://127.0.0.1:30142/",
            "http://127.0.0.1:30142/#x",
            "http://127.0.0.1:30142/?session=other",
        ] {
            let url = Url::parse(bad).unwrap();
            assert!(!exact_url(&url, false) && !exact_url(&url, true));
        }
    }
}
