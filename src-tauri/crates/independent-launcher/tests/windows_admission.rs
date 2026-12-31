// Opt-in Windows byte admission tests, never a production launch path.
#![cfg(all(target_os = "windows", target_arch = "x86_64"))]
#[path = "../src/windows_admission.rs"]
mod windows_admission;
