//! Thin entry for the fixed synthetic session CLI.
#[cfg(target_os = "linux")]
fn main() {
    std::process::exit(team_store::native_v2_session::run_cli())
}
#[cfg(not(target_os = "linux"))]
fn main() {
    println!(
        "{}",
        r#"{"schemaVersion":2,"requestId":null,"status":"rejected","state":"unsupported","code":"unsupported_platform","data":null}"#
    );
    std::process::exit(1)
}
