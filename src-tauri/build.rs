fn main() {
    println!("cargo:rerun-if-env-changed=PI_AGENT_INDEPENDENT_DEV");
    println!("cargo:rerun-if-env-changed=TAURI_CONFIG");
    println!("cargo:rustc-check-cfg=cfg(pi_agent_independent_dev)");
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
    if independent {
        println!("cargo:rustc-cfg=pi_agent_independent_dev");
    }
    tauri_build::build()
}
