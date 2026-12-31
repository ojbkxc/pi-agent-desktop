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
    println!("windows-private-admission-v2: same-run held ordinary streams, alternate stream and namespace recheck across fixed synthetic job child verified; no candidate execution");
    windows_job::spawned_fixture::native_parent_protocol_self_check();
    let runtime = admission
        .prepare_compatible_runtime_clone()
        .expect("exact disposable compatible server clone");
    windows_job::spawned_fixture::run_compatible_candidate_server(
        &admission.scratch_path().expect("private scratch"),
    )
    .expect("fixed native parent compatible Node startup");
    runtime.finish().expect("exact runtime clone cleanup");
    admission
        .revalidate()
        .expect("candidate proof after real compatible server exit");
    admission
        .prove_critical_write_denial()
        .expect("held source after compatible server exit");
    drop(admission);
    println!("windows-private-candidate-server-v1: native test parent owns exact compatible candidate Node, loopback listener PID, closed identity and job cleanup verified; no Tauri app or model");
}

#[test]
#[ignore = "same-run actual dormant owned SDK file snapshot; no execution"]
fn actual_same_run_dormant_owned_stage() {
    windows_admission::verify_actual_dormant_owned_stage()
        .expect("dormant owned stage native byte snapshot");
    println!("windows-private-owned-stage-v1: dormant owned bytes, native ordinal paths, held ordinary streams and exact snapshot readback verified; no launch");
}
