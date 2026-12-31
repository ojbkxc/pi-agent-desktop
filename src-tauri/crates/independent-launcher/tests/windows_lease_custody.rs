//! Test-only actual candidate held across fixed synthetic child custody.
#![cfg(all(target_os = "windows", target_arch = "x86_64"))]
#[allow(dead_code)]
#[path = "../src/windows_admission.rs"]
mod windows_admission;
#[allow(dead_code)]
#[path = "../src/windows_job.rs"]
mod windows_job;
#[test]
#[ignore = "same-run actual candidate and bounded synthetic child custody"]
fn actual_same_run_candidate_lease_child() {
    let mut admission = windows_admission::tests::same_run_admission();
    admission
        .prove_critical_write_denial()
        .expect("held critical sharing before child");
    println!("windows-private-admission-v1: same-run actual candidate verified; no launch");
    windows_job::spawned_fixture::run_fixed_child_with_ready(|| {
        admission
            .prove_critical_write_denial()
            .expect("held critical sharing while child alive");
    });
    admission
        .revalidate()
        .expect("candidate proof after fixed child exit");
    admission
        .prove_critical_write_denial()
        .expect("held critical sharing after child");
    drop(admission);
    println!("windows-private-admission-v2: same-run held ordinary streams, alternate stream and namespace recheck across fixed synthetic job child verified; no candidate execution");
}
