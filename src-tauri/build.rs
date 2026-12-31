#[path = "public-release-guard.rs"]
mod public_release_guard;

fn contains_reserved_public_identity(raw: &str) -> bool {
    let Ok(config) = serde_json::from_str::<serde_json::Value>(raw) else {
        return false; // Tauri itself rejects malformed configuration.
    };
    // Check aliases supported by the actual Tauri Config deserializer too.
    let identifier = config.get("identifier").and_then(|value| value.as_str());
    let product = config.get("productName").and_then(|value| value.as_str());
    let product_alias = config.get("product-name").and_then(|value| value.as_str());
    let binary = config
        .get("mainBinaryName")
        .and_then(|value| value.as_str());
    let binary_alias = config
        .get("main-binary-name")
        .and_then(|value| value.as_str());
    public_release_guard::reserved_pixh_identity(identifier, product, binary)
        || public_release_guard::reserved_pixh_identity(identifier, product_alias, binary_alias)
}

fn main() {
    println!("cargo:rerun-if-changed=public-release-guard.rs");
    // No public PIXH identity may enter the existing stable/dev build path,
    // even solely through a name or binary override. Check each configuration
    // source before Tauri merges it rather than trusting a final overlay.
    let reserved_base = contains_reserved_public_identity(include_str!("tauri.conf.json"));
    let reserved_overlay =
        std::env::var("TAURI_CONFIG").is_ok_and(|raw| contains_reserved_public_identity(&raw));
    let reserved_platform = ["windows", "linux", "macos", "android", "ios"]
        .into_iter()
        .any(|platform| {
            let path = format!("tauri.{platform}.conf.json");
            if std::path::Path::new(&path).exists() {
                println!("cargo:rerun-if-changed={path}");
                let raw =
                    std::fs::read_to_string(&path).expect("Tauri platform config must be readable");
                contains_reserved_public_identity(&raw)
            } else {
                false
            }
        });
    if reserved_base || reserved_overlay || reserved_platform {
        panic!("PIXH public packaging is blocked; no compatible or development build may use its reserved identity");
    }
    println!("cargo:rerun-if-env-changed=PI_AGENT_INDEPENDENT_DEV");
    println!("cargo:rerun-if-env-changed=TAURI_CONFIG");
    println!("cargo:rustc-check-cfg=cfg(pi_agent_independent_dev)");
    println!("cargo:rerun-if-env-changed=PI_INDEPENDENT_PACKAGED_LAUNCH_REHEARSAL_BUILD");
    println!("cargo:rerun-if-changed=tauri.independent.packaged-rehearsal.conf.json");
    let independent = std::env::var("PI_AGENT_INDEPENDENT_DEV").as_deref() == Ok("1");
    let independent_config = std::env::var("TAURI_CONFIG")
        .is_ok_and(|config| config.contains("com.ojbkxc.pi-agent-independent-dev"));
    // Tauri dev supplies the overlay in TAURI_CONFIG. Directly packaging that
    // overlay or trying to compile the development mode into a packaged binary
    // must fail before bundle creation.
    if independent != independent_config
        || independent && std::env::var_os("CARGO_FEATURE_CUSTOM_PROTOCOL").is_some()
    {
        panic!("Independent release is blocked; use the independent development runner");
    }
    if std::env::var_os("CARGO_FEATURE_INDEPENDENT_QUERY_PROBE").is_some() && !independent {
        panic!("The owned query probe is restricted to independent development builds");
    }
    // This is a distinct app-owned development rehearsal, not the stable
    // custom-protocol packaged launcher. The original refusal above stands.
    let packaged_feature =
        std::env::var_os("CARGO_FEATURE_INDEPENDENT_PACKAGED_LAUNCH_REHEARSAL").is_some();
    let packaged_capability = std::env::var("TAURI_CONFIG")
        .ok()
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
        .and_then(|config| {
            config
                .pointer("/app/security/capabilities")
                .and_then(|value| value.as_array())
                .map(|caps| {
                    caps.iter()
                        .any(|cap| cap.as_str() == Some("independent-packaged-workbench-receipt"))
                })
        })
        .unwrap_or(false);
    let windows_workbench_feature =
        std::env::var_os("CARGO_FEATURE_INDEPENDENT_WINDOWS_WORKBENCH_REHEARSAL").is_some();
    if (packaged_feature || windows_workbench_feature) != packaged_capability {
        panic!("Independent packaged receipt capability/build mismatch");
    }
    if packaged_feature {
        let expected_config: serde_json::Value = serde_json::from_str(include_str!(
            "tauri.independent.packaged-rehearsal.conf.json"
        ))
        .expect("fixed independent rehearsal configuration must be valid");
        let exact_config = std::env::var("TAURI_CONFIG")
            .ok()
            .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
            .is_some_and(|actual| actual == expected_config);
        if !independent
            || !exact_config
            || std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("linux")
            || std::env::var("CARGO_CFG_TARGET_ARCH").as_deref() != Ok("x86_64")
            || std::env::var("PI_INDEPENDENT_PACKAGED_LAUNCH_REHEARSAL_BUILD").as_deref() != Ok("1")
            || std::env::var_os("CARGO_FEATURE_CUSTOM_PROTOCOL").is_some()
            || std::env::var_os("CARGO_FEATURE_INDEPENDENT_QUERY_PROBE").is_some()
        {
            panic!("Independent packaged launcher rehearsal build refused");
        }
    }
    println!("cargo:rerun-if-env-changed=PI_INDEPENDENT_WINDOWS_WORKBENCH_REHEARSAL_BUILD");
    println!("cargo:rerun-if-changed=tauri.independent.windows-workbench-rehearsal.conf.json");
    if std::env::var_os("CARGO_FEATURE_INDEPENDENT_WINDOWS_WORKBENCH_REHEARSAL").is_some() {
        let expected: serde_json::Value = serde_json::from_str(include_str!(
            "tauri.independent.windows-workbench-rehearsal.conf.json"
        ))
        .expect("fixed nonprobe config");
        let exact = std::env::var("TAURI_CONFIG")
            .ok()
            .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
            .is_some_and(|value| value == expected);
        if !independent
            || !exact
            || std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows")
            || std::env::var("CARGO_CFG_TARGET_ARCH").as_deref() != Ok("x86_64")
            || std::env::var("PI_INDEPENDENT_WINDOWS_WORKBENCH_REHEARSAL_BUILD").as_deref()
                != Ok("1")
            || packaged_feature
            || std::env::var_os("CARGO_FEATURE_INDEPENDENT_QUERY_PROBE").is_some()
            || std::env::var_os("CARGO_FEATURE_CUSTOM_PROTOCOL").is_some()
        {
            panic!("Independent Windows workbench rehearsal build refused");
        }
    }
    if independent {
        println!("cargo:rustc-cfg=pi_agent_independent_dev");
    }
    tauri_build::build()
}
