// Opt-in Windows-only integration test, not a production launcher entry point.
#![cfg(all(target_os = "windows", target_arch = "x86_64"))]
#[allow(dead_code)]
#[path = "../src/windows_job.rs"]
mod windows_job;
