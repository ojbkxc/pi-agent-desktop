fn main() {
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
    if packaged_feature != packaged_capability {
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
    if independent {
        println!("cargo:rustc-cfg=pi_agent_independent_dev");
    }
    tauri_build::build()
}
