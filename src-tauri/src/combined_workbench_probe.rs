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

// The dedicated launcher uses a narrowly scoped receipt-only capability;
// ordinary title behavior and existing debug query permissions are unchanged.
#[cfg(feature = "independent-packaged-launch-rehearsal")]
const PACKAGED_MARKER: &str = "INDEPENDENT_PACKAGED_WORKBENCH_VERIFIED_V1";

#[cfg(feature = "independent-packaged-launch-rehearsal")]
fn packaged_enabled(app: &AppHandle) -> bool {
    crate::INDEPENDENT_DEV
        && app.config().identifier == crate::INDEPENDENT_DEV_IDENTIFIER
        && crate::independent_runtime_configured()
        && std::env::var("PI_INDEPENDENT_PACKAGED_LAUNCH_REHEARSAL").as_deref() == Ok("1")
        && !(packaged_prompt_fixture() && packaged_restart_fixture())
        && std::env::current_exe().is_ok_and(|exe| {
            exe.parent()
                .and_then(std::path::Path::parent)
                .and_then(std::path::Path::parent)
                .and_then(std::path::Path::file_name)
                .and_then(std::ffi::OsStr::to_str)
                .is_some_and(|name| name.starts_with("pi-independent-packaged-launch-"))
        })
}

#[cfg(feature = "independent-packaged-launch-rehearsal")]
fn packaged_prompt_fixture() -> bool {
    std::env::var("PI_INDEPENDENT_PACKAGED_PROMPT_FIXTURE").as_deref() == Ok("1")
}

#[cfg(feature = "independent-packaged-launch-rehearsal")]
fn packaged_restart_fixture() -> bool {
    std::env::var("PI_INDEPENDENT_PACKAGED_RESTART_FIXTURE").as_deref() == Ok("1")
}
#[cfg(feature = "independent-packaged-launch-rehearsal")]
pub(crate) fn packaged_initialization_script(app: &AppHandle, url: &Url) -> Option<&'static str> {
    if packaged_enabled(app) && exact_url(url, false) {
        println!("INDEPENDENT_PACKAGED_OBSERVER_ADMITTED_V1");
        if packaged_restart_fixture() {
            Some(concat!(
                include_str!("packaged_workbench_observer.js"),
                "(false,true);"
            ))
        } else if packaged_prompt_fixture() {
            Some(concat!(
                include_str!("packaged_workbench_observer.js"),
                "(true,false);"
            ))
        } else {
            Some(concat!(
                include_str!("packaged_workbench_observer.js"),
                "(false,false);"
            ))
        }
    } else {
        None
    }
}

#[cfg(feature = "independent-packaged-launch-rehearsal")]
fn packaged_window_admitted(webview: &WebviewWindow, require_selected: bool) -> bool {
    packaged_enabled(webview.app_handle())
        && webview.label() == crate::shell::WINDOW_LABEL
        && webview
            .url()
            .is_ok_and(|url| exact_url(&url, true) || (!require_selected && exact_url(&url, false)))
        && crate::instance_lock_path()
            .as_deref()
            .and_then(crate::read_lock_pid)
            == Some(std::process::id() as i32)
}

#[cfg(feature = "independent-windows-workbench-rehearsal")]
fn windows_workbench_instance(app: &AppHandle) -> Option<String> {
    if !crate::INDEPENDENT_DEV
        || app.config().identifier != crate::INDEPENDENT_DEV_IDENTIFIER
        || !crate::independent_runtime_configured()
        || std::env::var("PI_INDEPENDENT_WINDOWS_WORKBENCH_REHEARSAL").as_deref() != Ok("1")
    {
        return None;
    }
    app.try_state::<crate::DesktopServer>()?
        .windows_workbench_live()
        .ok()
}
#[cfg(feature = "independent-windows-workbench-rehearsal")]
pub(crate) fn windows_workbench_initialization_script(
    app: &AppHandle,
    url: &Url,
) -> Option<&'static str> {
    (exact_url(url, false) && windows_workbench_instance(app).is_some()).then_some(concat!(
        include_str!("packaged_workbench_observer.js"),
        "(false,false);"
    ))
}

// These two commands have their own capability (not the debug probe
// capability); unselected, non-rehearsal, wrong-origin or lockless windows
// cannot emit a receipt. Diagnostics do not change the runtime or authorize
// success. No store, model, tool, filesystem or external URL arguments.
#[tauri::command]
pub(crate) fn report_independent_packaged_workbench_phase(
    webview: WebviewWindow,
    phase: String,
) -> serde_json::Value {
    #[cfg(feature = "independent-packaged-launch-rehearsal")]
    {
        if !packaged_window_admitted(&webview, false) {
            return serde_json::json!({"status":"unsupported"});
        }
        if phase.len() > 64 || (phase.starts_with("cold-") && !packaged_restart_fixture()) {
            return serde_json::json!({"status":"rejected"});
        }
        let Some(index) = packaged_phase_index(&phase) else {
            return serde_json::json!({"status":"rejected"});
        };
        static REPORTED: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let bit = 1_u64 << index;
        if REPORTED.fetch_or(bit, std::sync::atomic::Ordering::AcqRel) & bit == 0 {
            println!("INDEPENDENT_PACKAGED_PHASE_V1:{}", phase);
        }
        serde_json::json!({"status":"diagnostic"})
    }
    #[cfg(feature = "independent-windows-workbench-rehearsal")]
    {
        if webview.label() != crate::shell::WINDOW_LABEL
            || !webview
                .url()
                .is_ok_and(|u| exact_url(&u, false) || exact_url(&u, true))
            || windows_workbench_instance(webview.app_handle()).is_none()
        {
            return serde_json::json!({"status":"unsupported"});
        }
        if !PHASES.contains(&phase.as_str())
            && !["session-state-verified", "session-state-rejected"].contains(&phase.as_str())
        {
            return serde_json::json!({"status":"rejected"});
        }
        if webview
            .app_handle()
            .try_state::<crate::DesktopServer>()
            .is_none_or(|owner| owner.record_windows_workbench_phase(&phase).is_err())
        {
            return serde_json::json!({"status":"rejected"});
        }
        serde_json::json!({"status":"diagnostic"})
    }
    #[cfg(not(any(
        feature = "independent-packaged-launch-rehearsal",
        feature = "independent-windows-workbench-rehearsal"
    )))]
    {
        let _ = (webview, phase);
        serde_json::json!({"status":"unsupported"})
    }
}

#[cfg(any(
    test,
    feature = "independent-packaged-launch-rehearsal",
    feature = "independent-windows-workbench-rehearsal"
))]
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PackagedReceiptV2 {
    schema_version: u32,
    kind: String,
    native_marker: bool,
    production_assets: bool,
    sidebar: bool,
    composer: bool,
    synthetic_history: bool,
    read_only_session: bool,
    update_denied: bool,
    idle_session_verified: bool,
    owned_sdk_runtime_observed: bool,
    instance_id: String,
}
#[cfg(any(
    test,
    feature = "independent-packaged-launch-rehearsal",
    feature = "independent-windows-workbench-rehearsal"
))]
fn packaged_receipt_variant(serialized: &str, instance: &str) -> Option<bool> {
    if serialized.len() > 1024
        || instance.len() != 64
        || !instance
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return None;
    }
    let observed: PackagedReceiptV2 = serde_json::from_str(serialized).ok()?;
    if observed.schema_version != 2
        || observed.kind != "real-independent-packaged-workbench"
        || observed.instance_id != instance
        || !observed.native_marker
        || !observed.production_assets
        || !observed.sidebar
        || !observed.composer
        || !observed.synthetic_history
        || !observed.read_only_session
        || !observed.update_denied
        || !observed.idle_session_verified
    {
        return None;
    }
    Some(observed.owned_sdk_runtime_observed)
}

#[cfg(any(test, feature = "independent-packaged-launch-rehearsal"))]
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PackagedPromptReceiptV3 {
    schema_version: u32,
    kind: String,
    native_marker: bool,
    production_assets: bool,
    sidebar: bool,
    composer: bool,
    synthetic_history: bool,
    read_only_session: bool,
    update_denied: bool,
    idle_session_verified: bool,
    owned_sdk_runtime_observed: bool,
    instance_id: String,
    initial_read_only_session_verified: bool,
    actual_composer_send: bool,
    actual_reply_visible: bool,
    agent_settled: bool,
    prompt_done: bool,
    streamed_text_deltas: u32,
}
#[cfg(any(test, feature = "independent-packaged-launch-rehearsal"))]
fn packaged_prompt_receipt(serialized: &str, instance: &str) -> Option<u32> {
    if serialized.len() > 1024
        || instance.len() != 64
        || !instance
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return None;
    }
    let observed: PackagedPromptReceiptV3 = serde_json::from_str(serialized).ok()?;
    (observed.schema_version == 3
        && observed.kind == "real-independent-packaged-workbench"
        && observed.instance_id == instance
        && observed.native_marker
        && observed.production_assets
        && observed.sidebar
        && observed.composer
        && observed.synthetic_history
        && !observed.read_only_session
        && observed.update_denied
        && observed.idle_session_verified
        && observed.owned_sdk_runtime_observed
        && observed.initial_read_only_session_verified
        && observed.actual_composer_send
        && observed.actual_reply_visible
        && observed.agent_settled
        && observed.prompt_done
        && (2..=512).contains(&observed.streamed_text_deltas))
    .then_some(observed.streamed_text_deltas)
}

#[cfg(any(test, feature = "independent-packaged-launch-rehearsal"))]
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PackagedRestartHistory {
    entry_ids: [String; 4],
    leaf_id: String,
}
#[cfg(any(test, feature = "independent-packaged-launch-rehearsal"))]
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PackagedRestartReceiptV4 {
    schema_version: u32,
    kind: String,
    native_marker: bool,
    production_assets: bool,
    sidebar: bool,
    composer: bool,
    synthetic_history: bool,
    read_only_session: bool,
    update_denied: bool,
    idle_session_verified: bool,
    owned_sdk_runtime_observed: bool,
    instance_id: String,
    navigation_mode: String,
    no_live_before_selection: bool,
    persisted_history_verified: bool,
    no_composer_send: bool,
    entry_ids: [String; 4],
    leaf_id: String,
}
#[cfg(any(test, feature = "independent-packaged-launch-rehearsal"))]
fn packaged_restart_receipt(
    serialized: &str,
    instance: &str,
    expected: &str,
) -> Option<&'static str> {
    if serialized.len() > 2048
        || expected.len() > 1024
        || instance.len() != 64
        || !instance
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return None;
    }
    let Ok(expected) = serde_json::from_str::<PackagedRestartHistory>(expected) else {
        return None;
    };
    let Ok(observed) = serde_json::from_str::<PackagedRestartReceiptV4>(serialized) else {
        return None;
    };
    let valid_id = |id: &str| {
        !id.is_empty()
            && id.len() <= 128
            && id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    };
    let mode = match observed.navigation_mode.as_str() {
        "observer-selected" if observed.no_live_before_selection => "observer-selected",
        "app-restored" if !observed.no_live_before_selection => "app-restored",
        _ => return None,
    };
    (observed.schema_version == 4
        && observed.kind == "real-independent-packaged-workbench"
        && observed.instance_id == instance
        && observed.native_marker
        && observed.production_assets
        && observed.sidebar
        && observed.composer
        && observed.synthetic_history
        && observed.read_only_session
        && observed.update_denied
        && observed.idle_session_verified
        && observed.owned_sdk_runtime_observed
        && observed.persisted_history_verified
        && observed.no_composer_send
        && observed.entry_ids == expected.entry_ids
        && observed.leaf_id == expected.leaf_id
        && observed.entry_ids[0] == "combined-user"
        && observed.entry_ids[1] == "combined-assistant"
        && observed.entry_ids.iter().all(|id| valid_id(id))
        && valid_id(&observed.leaf_id)
        && observed
            .entry_ids
            .iter()
            .enumerate()
            .all(|(index, id)| !observed.entry_ids[..index].contains(id)))
    .then_some(mode)
}
#[tauri::command]
pub(crate) fn report_independent_packaged_workbench_receipt(
    webview: WebviewWindow,
    serialized: String,
) -> serde_json::Value {
    #[cfg(feature = "independent-packaged-launch-rehearsal")]
    {
        if !packaged_window_admitted(&webview, true) {
            return serde_json::json!({"status":"unsupported"});
        }
        let Some(instance) = std::env::var("PI_DESKTOP_INSTANCE_ID").ok() else {
            return serde_json::json!({"status":"rejected"});
        };
        let mut restart_navigation = None;
        let (owned, prompt_deltas) = if packaged_restart_fixture() {
            let Ok(expected) = std::env::var("PI_INDEPENDENT_PACKAGED_RESTART_HISTORY_JSON") else {
                return serde_json::json!({"status":"rejected"});
            };
            let Some(mode) = packaged_restart_receipt(&serialized, &instance, &expected) else {
                return serde_json::json!({"status":"rejected"});
            };
            restart_navigation = Some(mode);
            (true, None)
        } else if packaged_prompt_fixture() {
            let Some(deltas) = packaged_prompt_receipt(&serialized, &instance) else {
                return serde_json::json!({"status":"rejected"});
            };
            (true, Some(deltas))
        } else {
            let Some(owned) = packaged_receipt_variant(&serialized, &instance) else {
                return serde_json::json!({"status":"rejected"});
            };
            (owned, None)
        };
        static REPORTED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
        if REPORTED.swap(true, std::sync::atomic::Ordering::AcqRel) {
            return serde_json::json!({"status":"rejected"});
        }
        println!("{PACKAGED_MARKER}");
        println!(
            "INDEPENDENT_PACKAGED_RUNTIME_VARIANT_V2:{}",
            if owned { "owned" } else { "compatible" }
        );
        if let Some(deltas) = prompt_deltas {
            println!("INDEPENDENT_PACKAGED_OWNED_PROMPT_V3:{deltas}");
        }
        if let Some(mode) = restart_navigation {
            println!("INDEPENDENT_PACKAGED_OWNED_COLD_READBACK_V4:{mode}");
        }
        serde_json::json!({"status":"verified"})
    }
    #[cfg(feature = "independent-windows-workbench-rehearsal")]
    {
        if webview.label() != crate::shell::WINDOW_LABEL
            || !webview.url().is_ok_and(|u| exact_url(&u, true))
        {
            return serde_json::json!({"status":"unsupported"});
        }
        let app = webview.app_handle();
        let Some(instance) = windows_workbench_instance(app) else {
            return serde_json::json!({"status":"unsupported"});
        };
        if packaged_receipt_variant(&serialized, &instance) != Some(false) {
            return serde_json::json!({"status":"rejected"});
        }
        let Some(server) = app.try_state::<crate::DesktopServer>() else {
            return serde_json::json!({"status":"rejected"});
        };
        if server
            .complete_windows_workbench_receipt(&instance, &serialized)
            .is_err()
        {
            return serde_json::json!({"status":"rejected"});
        }
        serde_json::json!({"status":"verified"})
    }
    #[cfg(not(any(
        feature = "independent-packaged-launch-rehearsal",
        feature = "independent-windows-workbench-rehearsal"
    )))]
    {
        let _ = (webview, serialized);
        serde_json::json!({"status":"unsupported"})
    }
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
    "navigation-ready",
    "synthetic-row-selected",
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

#[cfg(any(test, feature = "independent-packaged-launch-rehearsal"))]
const PACKAGED_ONLY_PHASES: &[&str] = &[
    "session-state-verified",
    "session-state-rejected",
    "cold-history-api-verified",
    "cold-ui-0-entry-missing",
    "cold-ui-0-content-missing",
    "cold-ui-0-content-hidden",
    "cold-ui-0-content-multiple",
    "cold-ui-0-rendered-text-exact",
    "cold-ui-0-text-contains",
    "cold-ui-0-text-mismatch",
    "cold-ui-0-ok",
    "cold-ui-1-entry-missing",
    "cold-ui-1-content-missing",
    "cold-ui-1-content-hidden",
    "cold-ui-1-content-multiple",
    "cold-ui-1-rendered-text-exact",
    "cold-ui-1-text-contains",
    "cold-ui-1-text-mismatch",
    "cold-ui-1-ok",
    "cold-ui-2-entry-missing",
    "cold-ui-2-content-missing",
    "cold-ui-2-content-hidden",
    "cold-ui-2-content-multiple",
    "cold-ui-2-rendered-text-exact",
    "cold-ui-2-text-contains",
    "cold-ui-2-text-mismatch",
    "cold-ui-2-ok",
    "cold-ui-3-entry-missing",
    "cold-ui-3-content-missing",
    "cold-ui-3-content-hidden",
    "cold-ui-3-content-multiple",
    "cold-ui-3-rendered-text-exact",
    "cold-ui-3-text-contains",
    "cold-ui-3-text-mismatch",
    "cold-ui-3-ok",
];
#[cfg(any(test, feature = "independent-packaged-launch-rehearsal"))]
fn packaged_phase_index(phase: &str) -> Option<usize> {
    PHASES
        .iter()
        .chain(PACKAGED_ONLY_PHASES.iter())
        .position(|allowed| *allowed == phase)
}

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
    fn packaged_only_phases_are_not_allowed_in_combined_probe() {
        for phase in PACKAGED_ONLY_PHASES {
            assert!(!PHASES.contains(phase));
            assert!(packaged_phase_index(phase).is_some());
        }
        assert_eq!(packaged_phase_index("unknown-phase"), None);
        assert!(PHASES.len() + PACKAGED_ONLY_PHASES.len() <= 64);
        assert!(packaged_phase_index("cold-ui-3-text-mismatch").is_some());
        assert_eq!(packaged_phase_index("cold-ui-4-text-mismatch"), None);
        for phase in PHASES {
            assert!(packaged_phase_index(phase).is_some());
        }
    }
    #[test]
    fn packaged_v2_receipt_requires_exact_idle_variant_instance_and_fields() {
        let instance = "a".repeat(64);
        let mut valid = serde_json::json!({"schemaVersion":2,"kind":"real-independent-packaged-workbench","nativeMarker":true,"productionAssets":true,"sidebar":true,"composer":true,"syntheticHistory":true,"readOnlySession":true,"updateDenied":true,"idleSessionVerified":true,"ownedSdkRuntimeObserved":true,"instanceId":instance});
        assert_eq!(
            packaged_receipt_variant(&valid.to_string(), &instance),
            Some(true)
        );
        assert_eq!(
            packaged_receipt_variant(&valid.to_string(), &"b".repeat(64)),
            None
        );
        valid["ownedSdkRuntimeObserved"] = serde_json::json!(false);
        assert_eq!(
            packaged_receipt_variant(&valid.to_string(), &instance),
            Some(false)
        );
        let duplicate = valid
            .to_string()
            .replacen('{', "{\"ownedSdkRuntimeObserved\":true,", 1);
        assert_eq!(packaged_receipt_variant(&duplicate, &instance), None);
        valid["idleSessionVerified"] = serde_json::json!(false);
        assert_eq!(
            packaged_receipt_variant(&valid.to_string(), &instance),
            None
        );
        valid["idleSessionVerified"] = serde_json::json!(true);
        valid["unknown"] = serde_json::json!(true);
        assert_eq!(
            packaged_receipt_variant(&valid.to_string(), &instance),
            None
        );
    }
    #[test]
    fn owned_prompt_receipt_requires_exact_scope_and_stream_completion() {
        let instance = "a".repeat(64);
        let valid = serde_json::json!({
            "schemaVersion": 3, "kind":"real-independent-packaged-workbench",
            "nativeMarker":true, "productionAssets":true, "sidebar":true, "composer":true,
            "syntheticHistory":true, "readOnlySession":false, "updateDenied":true,
            "idleSessionVerified":true, "ownedSdkRuntimeObserved":true, "instanceId":instance,
            "initialReadOnlySessionVerified":true,"actualComposerSend":true,"actualReplyVisible":true,
            "agentSettled":true,"promptDone":true,"streamedTextDeltas":2
        });
        assert_eq!(
            packaged_prompt_receipt(&valid.to_string(), &instance),
            Some(2)
        );
        assert_eq!(
            packaged_prompt_receipt(&valid.to_string(), &"b".repeat(64)),
            None
        );
        assert_eq!(
            packaged_receipt_variant(&valid.to_string(), &instance),
            None
        );
        for field in [
            "ownedSdkRuntimeObserved",
            "actualComposerSend",
            "actualReplyVisible",
            "agentSettled",
            "promptDone",
        ] {
            let mut invalid = valid.clone();
            invalid[field] = serde_json::json!(false);
            assert_eq!(
                packaged_prompt_receipt(&invalid.to_string(), &instance),
                None
            );
        }
        let duplicate = valid.to_string().replacen('{', "{\"promptDone\":true,", 1);
        assert_eq!(packaged_prompt_receipt(&duplicate, &instance), None);
        let mut invalid = valid;
        invalid["streamedTextDeltas"] = serde_json::json!(513);
        assert_eq!(
            packaged_prompt_receipt(&invalid.to_string(), &instance),
            None
        );
    }
    #[test]
    fn packaged_cold_receipt_is_distinct_and_exact() {
        let instance = "a".repeat(64);
        let expected = serde_json::json!({"entryIds":["combined-user","combined-assistant","new-user","new-assistant"],"leafId":"new-assistant"});
        let valid = serde_json::json!({"schemaVersion":4,"kind":"real-independent-packaged-workbench","nativeMarker":true,"productionAssets":true,"sidebar":true,"composer":true,"syntheticHistory":true,"readOnlySession":true,"updateDenied":true,"idleSessionVerified":true,"ownedSdkRuntimeObserved":true,"instanceId":instance,"navigationMode":"observer-selected","noLiveBeforeSelection":true,"persistedHistoryVerified":true,"noComposerSend":true,"entryIds":expected["entryIds"],"leafId":expected["leafId"]});
        assert_eq!(
            packaged_restart_receipt(&valid.to_string(), &instance, &expected.to_string()),
            Some("observer-selected")
        );
        let mut restored = valid.clone();
        restored["navigationMode"] = serde_json::json!("app-restored");
        restored["noLiveBeforeSelection"] = serde_json::json!(false);
        assert_eq!(
            packaged_restart_receipt(&restored.to_string(), &instance, &expected.to_string()),
            Some("app-restored")
        );
        restored["noLiveBeforeSelection"] = serde_json::json!(true);
        assert_eq!(
            packaged_restart_receipt(&restored.to_string(), &instance, &expected.to_string()),
            None
        );
        assert_eq!(
            packaged_restart_receipt(&valid.to_string(), &"b".repeat(64), &expected.to_string()),
            None
        );
        assert_eq!(
            packaged_receipt_variant(&valid.to_string(), &instance),
            None
        );
        assert_eq!(packaged_prompt_receipt(&valid.to_string(), &instance), None);
        for field in [
            "readOnlySession",
            "ownedSdkRuntimeObserved",
            "noLiveBeforeSelection",
            "persistedHistoryVerified",
            "noComposerSend",
        ] {
            let mut wrong = valid.clone();
            wrong[field] = serde_json::json!(false);
            assert_eq!(
                packaged_restart_receipt(&wrong.to_string(), &instance, &expected.to_string()),
                None
            );
        }
        let mut wrong = valid.clone();
        wrong["entryIds"][2] = serde_json::json!("wrong");
        assert_eq!(
            packaged_restart_receipt(&wrong.to_string(), &instance, &expected.to_string()),
            None
        );
        wrong = valid.clone();
        wrong["leafId"] = serde_json::json!("wrong");
        assert_eq!(
            packaged_restart_receipt(&wrong.to_string(), &instance, &expected.to_string()),
            None
        );
        let duplicate = valid
            .to_string()
            .replacen('{', "{\"noComposerSend\":true,", 1);
        assert_eq!(
            packaged_restart_receipt(&duplicate, &instance, &expected.to_string()),
            None
        );
    }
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
