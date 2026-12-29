#![cfg(target_os = "linux")]
use ring::signature::{Ed25519KeyPair, KeyPair};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    fs,
    os::unix::fs::PermissionsExt,
    path::PathBuf,
    sync::{Arc, Barrier},
    thread,
    time::{SystemTime, UNIX_EPOCH},
};
use team_domain::baseline_v2::{Command, Envelope, Outcome, Plan};
use team_store::{
    baseline_v2_ingress::ExpectedIngress,
    baseline_v2_review::{
        assess_reviewed_plan, Decision, ExpectedReview, ReviewError, ReviewReport,
    },
    baseline_v2_store::Genesis,
    owned_storage::{OwnedProfile, StorageError, PROFILE_BASENAME, STORAGE_NAMESPACE},
    owned_v2::{AdapterError, OwnedV2Reader, OwnedV2Writer},
    owned_v2_actor::StartError,
    owned_v2_reviewed_actor::{
        CommitError, PrepareError, PreparedWriter, ReviewEvidence, VerifiedReviewedPlan,
    },
};
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Ingress {
    input_json: String,
    expected: ExpectedIngress,
    candidate_json: String,
}
#[derive(Deserialize)]
struct Fixture {
    cases: Vec<Case>,
}
#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Case {
    expected_review: ExpectedReview,
    evidence: Evidence,
    report_json: String,
}
#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Evidence {
    decision_json: String,
    signature_hex: String,
}
fn fixture() -> (Ingress, Fixture) {
    (
        serde_json::from_str(include_str!(
            "../../../../tests/fixtures/synthetic-v2-plan-ingress.json"
        ))
        .unwrap(),
        serde_json::from_str(include_str!(
            "../../../../tests/fixtures/synthetic-v2-reviewed-plan.json"
        ))
        .unwrap(),
    )
}
fn proof(i: &Ingress, c: &Case) -> Result<VerifiedReviewedPlan, PrepareError> {
    VerifiedReviewedPlan::verify(ReviewEvidence {
        ingress_json: &i.input_json,
        expected_ingress: &i.expected,
        candidate_json: &i.candidate_json,
        decision_json: &c.evidence.decision_json,
        signature_hex: &c.evidence.signature_hex,
        expected_review: &c.expected_review,
        reviewed_snapshot_json: &c.report_json,
    })
}
fn genesis(i: &Ingress) -> Genesis {
    let c: serde_json::Value = serde_json::from_str(&i.candidate_json).unwrap();
    Genesis::new(
        serde_json::from_value::<Plan>(c["plan"].clone()).unwrap(),
        c["planSha256"].as_str().unwrap(),
    )
    .unwrap()
}
fn first() -> Envelope {
    Envelope {
        schema_version: 2,
        team_id: "fixture-ingress-dag:v2-team".into(),
        incarnation_id: "fixture-ingress-dag:v2-inc:review-01".into(),
        expected_revision: 0,
        command_id: "fixture-ingress-dag:command:first".into(),
        actor_id: "fixture-ingress-dag:member:m-1".into(),
        command: Command::AdmitTask {
            task_id: "fixture-ingress-dag:task:t-1".into(),
        },
    }
}
struct Scratch {
    base: PathBuf,
    root: PathBuf,
}
impl Scratch {
    fn new() -> Self {
        use std::sync::atomic::{AtomicU64, Ordering};
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let base = fs::canonicalize(std::env::temp_dir())
            .unwrap()
            .join(format!(
                "pi-reviewed-actor-{}-{}-{}",
                std::process::id(),
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap()
                    .as_nanos(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
        fs::create_dir(&base).unwrap();
        fs::set_permissions(&base, fs::Permissions::from_mode(0o700)).unwrap();
        let root = base.join(PROFILE_BASENAME);
        fs::create_dir(&root).unwrap();
        fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).unwrap();
        drop(OwnedProfile::create(&root, "profile", true).unwrap());
        Self { base, root }
    }
    fn fresh(&self) -> OwnedProfile {
        OwnedProfile::open_for_create(&self.root, "profile", true).unwrap()
    }
    fn read(&self) -> OwnedProfile {
        OwnedProfile::open_read_only(&self.root, "profile", true).unwrap()
    }
    fn resume(&self) -> OwnedProfile {
        OwnedProfile::open_for_resume(&self.root, "profile", true).unwrap()
    }
    fn count(&self) -> usize {
        fs::read_dir(self.root.join(STORAGE_NAMESPACE))
            .unwrap()
            .filter(|entry| entry.as_ref().unwrap().path().is_dir())
            .count()
    }
    fn team(&self) -> PathBuf {
        fs::read_dir(self.root.join(STORAGE_NAMESPACE))
            .unwrap()
            .map(|e| e.unwrap().path())
            .find(|p| p.is_dir())
            .unwrap()
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.base);
    }
}
#[test]
fn approval_is_exact_and_prepare_cancel_or_mismatch_has_no_team_effect() {
    let (i, f) = fixture();
    let s = Scratch::new();
    let approve = &f.cases[0];
    for case in &f.cases[1..] {
        assert!(
            matches!(proof(&i, case), Err(PrepareError::ReviewDenied(ref codes)) if matches!(codes.as_slice(), [ReviewError::ReviewRejected] | [ReviewError::ReviewChangesRequested]))
        );
    }
    let mut forged = approve.clone();
    forged.evidence.signature_hex.replace_range(..2, "00");
    assert!(matches!(
        proof(&i, &forged),
        Err(PrepareError::ReviewDenied(_))
    ));
    let mut altered = approve.clone();
    altered.report_json.push(' ');
    assert!(matches!(
        proof(&i, &altered),
        Err(PrepareError::SnapshotMismatch)
    ));
    assert!(matches!(
        PreparedWriter::prepare(s.read(), proof(&i, approve).unwrap(), true, 2),
        Err(PrepareError::Storage(StorageError::ReadOnly))
    ));
    assert!(matches!(
        PreparedWriter::prepare(s.fresh(), proof(&i, approve).unwrap(), false, 2),
        Err(PrepareError::Storage(StorageError::OptInRequired))
    ));
    let prepared =
        PreparedWriter::prepare(s.fresh(), proof(&i, approve).unwrap(), true, 2).unwrap();
    assert_eq!(s.count(), 0);
    assert!(
        !prepared.receipt().production_approval_authorized
            && !prepared.receipt().execution_authorized
    );
    prepared.cancel();
    assert_eq!(s.count(), 0);
    let prepared =
        PreparedWriter::prepare(s.fresh(), proof(&i, approve).unwrap(), true, 2).unwrap();
    let mut confirmation = prepared.receipt().clone();
    confirmation.reviewed_snapshot_sha256 = "0".repeat(64);
    assert!(matches!(
        prepared.commit(&confirmation),
        Err(CommitError::ConfirmationMismatch)
    ));
    assert_eq!(s.count(), 0);
    // Same profile label but distinct physical roots never share a receipt.
    let other = Scratch::new();
    let prepare_a =
        PreparedWriter::prepare(s.fresh(), proof(&i, approve).unwrap(), true, 2).unwrap();
    let prepare_b =
        PreparedWriter::prepare(other.fresh(), proof(&i, approve).unwrap(), true, 2).unwrap();
    assert_ne!(
        prepare_a.receipt().profile_scope_sha256,
        prepare_b.receipt().profile_scope_sha256
    );
    assert!(matches!(
        prepare_a.commit(prepare_b.receipt()),
        Err(CommitError::ConfirmationMismatch)
    ));
    assert_eq!(s.count(), 0);
    assert_eq!(other.count(), 0);
}

#[test]
fn durable_review_pin_blocks_unreviewed_and_different_valid_signed_review_reopen() {
    let (i, f) = fixture();
    let s = Scratch::new();
    let approve = &f.cases[0];
    let prepared =
        PreparedWriter::prepare(s.fresh(), proof(&i, approve).unwrap(), true, 2).unwrap();
    let confirm = prepared.receipt().clone();
    let writer = prepared.commit(&confirm).unwrap();
    let reader = proof(&i, approve)
        .unwrap()
        .open_reader(&s.read(), true)
        .unwrap();
    let before = reader.inspect_receipt().unwrap();
    assert_eq!(before.revision, 0);
    assert_eq!(s.count(), 1);
    let marker: serde_json::Value =
        serde_json::from_slice(&fs::read(s.team().join("v2-plan-pin.json")).unwrap()).unwrap();
    assert_eq!(marker["schemaVersion"], 2);
    assert_eq!(
        marker["reviewedSnapshotSha256"],
        confirm.reviewed_snapshot_sha256
    );
    assert_eq!(marker["planSha256"], confirm.plan_sha256);
    assert!(matches!(
        OwnedV2Reader::open(&s.read(), genesis(&i), true),
        Err(AdapterError::Storage(StorageError::IdentityMismatch))
    ));
    assert!(matches!(
        proof(&i, approve).unwrap().resume(
            s.resume(),
            before.revision,
            &before.head_sha256,
            true,
            2
        ),
        Err(StartError::Store(AdapterError::Storage(
            StorageError::WriterBusy
        )))
    ));
    // Lost acknowledgement: caller discards receipt; actor drains and commits.
    drop(writer.client().try_submit(vec![first()]).unwrap());
    writer.shutdown().unwrap();
    let current = reader.inspect_receipt().unwrap();
    assert_eq!(current.revision, 1);
    assert!(matches!(
        OwnedV2Writer::resume(
            &s.resume(),
            genesis(&i),
            current.revision,
            &current.head_sha256,
            true
        ),
        Err(AdapterError::Storage(StorageError::IdentityMismatch))
    ));
    assert!(matches!(
        proof(&i, approve).unwrap().resume(
            s.resume(),
            before.revision,
            &before.head_sha256,
            true,
            2
        ),
        Err(StartError::Store(AdapterError::CheckpointMismatch))
    ));
    // Independently valid second approval of the exact same plan, but a
    // different signed request and key, must not acquire the first pin.
    let mut alternate = approve.clone();
    let mut decision: Decision = serde_json::from_str(&approve.evidence.decision_json).unwrap();
    decision.request_id = "fixture-ingress-dag:review-request:alternate".into();
    alternate.expected_review.request_id = decision.request_id.clone();
    alternate.evidence.decision_json = serde_json::to_string(&decision).unwrap();
    let key = Ed25519KeyPair::from_seed_unchecked(&[7; 32]).unwrap();
    let hex = |bytes: &[u8]| bytes.iter().map(|b| format!("{b:02x}")).collect::<String>();
    alternate.expected_review.public_key_hex = hex(key.public_key().as_ref());
    alternate.expected_review.decision_sha256 = format!(
        "{:x}",
        Sha256::digest(alternate.evidence.decision_json.as_bytes())
    );
    let mut signed = b"pi-team-v2-reviewed-plan-decision\0".to_vec();
    signed.extend_from_slice(alternate.evidence.decision_json.as_bytes());
    alternate.evidence.signature_hex = hex(key.sign(&signed).as_ref());
    let report = assess_reviewed_plan(
        &i.input_json,
        &i.expected,
        &i.candidate_json,
        Some((
            &alternate.evidence.decision_json,
            &alternate.evidence.signature_hex,
        )),
        &alternate.expected_review,
    );
    assert!(matches!(&report, ReviewReport::ReviewedDraft(_)));
    alternate.report_json = serde_json::to_string(&report).unwrap();
    assert!(matches!(
        proof(&i, &alternate).unwrap().open_reader(&s.read(), true),
        Err(AdapterError::Storage(StorageError::IdentityMismatch))
    ));
    assert!(matches!(
        proof(&i, &alternate).unwrap().resume(
            s.resume(),
            current.revision,
            &current.head_sha256,
            true,
            2
        ),
        Err(StartError::Store(AdapterError::Storage(
            StorageError::IdentityMismatch
        )))
    ));
    let writer = proof(&i, approve)
        .unwrap()
        .resume(s.resume(), current.revision, &current.head_sha256, true, 2)
        .unwrap();
    assert_eq!(
        writer
            .client()
            .try_submit(vec![first()])
            .unwrap()
            .wait()
            .unwrap(),
        vec![Outcome::Duplicate { revision: 1 }]
    );
    writer.shutdown().unwrap();
    assert_eq!(reader.inspect().unwrap().revision(), 1);
}

#[test]
fn concurrent_preparations_commit_only_one_and_cannot_reuse_scope() {
    let (i, f) = fixture();
    let s = Scratch::new();
    let gate = Arc::new(Barrier::new(2));
    let mut threads = vec![];
    for _ in 0..2 {
        let prepared =
            PreparedWriter::prepare(s.fresh(), proof(&i, &f.cases[0]).unwrap(), true, 1).unwrap();
        let confirm = prepared.receipt().clone();
        let gate = gate.clone();
        threads.push(thread::spawn(move || {
            gate.wait();
            prepared.commit(&confirm)
        }));
    }
    let mut winners = 0;
    let mut denials = 0;
    for t in threads {
        match t.join().unwrap() {
            Ok(writer) => {
                writer.shutdown().unwrap();
                winners += 1;
            }
            Err(CommitError::Startup(StartError::Store(AdapterError::Storage(
                StorageError::Collision,
            )))) => denials += 1,
            Err(other) => panic!("unexpected error: {other:?}"),
        }
    }
    assert_eq!((winners, denials), (1, 1));
    assert_eq!(s.count(), 1);
    let receipt = proof(&i, &f.cases[0])
        .unwrap()
        .open_reader(&s.read(), true)
        .unwrap()
        .inspect_receipt()
        .unwrap();
    assert_eq!(receipt.revision, 0);
    assert!(receipt.events.is_empty());
}

#[test]
fn reviewed_child_commit_then_exit() {
    let Some(root) = std::env::var_os("PI_TEST_REVIEWED_CHILD_ROOT") else {
        return;
    };
    let (i, f) = fixture();
    let p = OwnedProfile::open_for_create(&PathBuf::from(root), "profile", true).unwrap();
    let prepared = PreparedWriter::prepare(p, proof(&i, &f.cases[0]).unwrap(), true, 1).unwrap();
    let confirm = prepared.receipt().clone();
    let writer = prepared.commit(&confirm).unwrap();
    assert!(
        matches!(&writer.client().try_submit(vec![first()]).unwrap().wait().unwrap()[0], Outcome::Applied(e) if e.revision == 1)
    );
    // No destructors, owner shutdown, or acknowledgement replay.
    std::process::exit(0);
}

#[test]
fn reviewed_crash_after_commit_requires_rederivation_and_replayed_checkpoint() {
    let s = Scratch::new();
    let (i, f) = fixture();
    let child = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "reviewed_child_commit_then_exit", "--nocapture"])
        .env("PI_TEST_REVIEWED_CHILD_ROOT", &s.root)
        .output()
        .unwrap();
    assert!(child.status.success(), "{child:?}");
    assert_eq!(s.count(), 1);
    let proof1 = proof(&i, &f.cases[0]).unwrap();
    let reader = proof1.open_reader(&s.read(), true).unwrap();
    let current = reader.inspect_receipt().unwrap();
    assert_eq!(current.revision, 1);
    assert!(matches!(
        proof1.resume(s.resume(), 0, &current.scope.plan_sha256, true, 1),
        Err(StartError::Store(AdapterError::CheckpointMismatch))
    ));
    let prepared =
        PreparedWriter::prepare(s.fresh(), proof(&i, &f.cases[0]).unwrap(), true, 1).unwrap();
    let confirm = prepared.receipt().clone();
    assert!(matches!(
        prepared.commit(&confirm),
        Err(CommitError::Startup(StartError::Store(
            AdapterError::Storage(StorageError::Collision)
        )))
    ));
    let actor = proof(&i, &f.cases[0])
        .unwrap()
        .resume(s.resume(), current.revision, &current.head_sha256, true, 1)
        .unwrap();
    assert_eq!(
        actor
            .client()
            .try_submit(vec![first()])
            .unwrap()
            .wait()
            .unwrap(),
        vec![Outcome::Duplicate { revision: 1 }]
    );
    actor.shutdown().unwrap();
    assert_eq!(reader.inspect().unwrap().revision(), 1);
}
