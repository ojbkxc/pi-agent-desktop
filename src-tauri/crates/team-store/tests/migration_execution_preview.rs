//! Actual native precommit receipts from two isolated temporary profiles,
//! using the same signed migration handoff fixture as the TS consumer. No
//! writer commit, database, model, worker, or real user profile.
#![cfg(target_os = "linux")]
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs,
    os::unix::fs::{MetadataExt, PermissionsExt},
    path::PathBuf,
    sync::atomic::{AtomicU64, Ordering},
    time::{SystemTime, UNIX_EPOCH},
};
use team_store::{
    baseline_v2_ingress::ExpectedIngress,
    baseline_v2_review::ExpectedReview,
    owned_storage::{OwnedProfile, PROFILE_BASENAME, STORAGE_NAMESPACE},
    owned_v2_reviewed_actor::{PreparedWriter, ReviewEvidence, VerifiedReviewedPlan},
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Handoff {
    ingress_json: String,
    expected_ingress: ExpectedIngress,
    candidate_json: String,
    plan_review_evidence: Signature,
    expected_plan_review: ExpectedReview,
    reviewed_snapshot_json: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Signature {
    decision_json: String,
    signature_hex: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PreviewFixture {
    actor_preparation_json: String,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Pins {
    profile_id: &'static str,
    profile_scope_sha256: String,
    queue_capacity: usize,
    receipt_sha256: String,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct NativeFrame {
    actor_preparation_json: String,
    expected_actor_preparation: Pins,
}
const PROFILE_ID: &str = "fixture-migration-v1";

struct Scratch {
    base: PathBuf,
    root: PathBuf,
}
impl Scratch {
    fn new() -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let base = fs::canonicalize(std::env::temp_dir())
            .unwrap()
            .join(format!(
                "pi-migration-preview-{}-{}-{}",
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
        drop(OwnedProfile::create(&root, PROFILE_ID, true).unwrap());
        Self { base, root }
    }
    fn fresh(&self) -> OwnedProfile {
        OwnedProfile::open_for_create(&self.root, PROFILE_ID, true).unwrap()
    }
    fn scope_pin(&self) -> String {
        // Independently calculate the expected fixture pin from the actual
        // descriptor targets' physical identities, never from the receipt.
        let mut hash = Sha256::new();
        hash.update(b"pi-reviewed-profile-preparation\0");
        hash.update(PROFILE_ID.as_bytes());
        let ns = self.root.join(STORAGE_NAMESPACE);
        for path in [&self.root, &ns, &ns.join("owned-scope.json")] {
            let metadata = fs::symlink_metadata(path).unwrap();
            assert!(!metadata.file_type().is_symlink());
            hash.update(metadata.dev().to_be_bytes());
            hash.update(metadata.ino().to_be_bytes());
        }
        format!("{:x}", hash.finalize())
    }
    fn unchanged(&self, before: &[u8]) {
        let ns = self.root.join(STORAGE_NAMESPACE);
        let names: Vec<_> = fs::read_dir(&ns)
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        assert_eq!(names, ["owned-scope.json"]);
        assert_eq!(fs::read(ns.join("owned-scope.json")).unwrap(), before);
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.base);
    }
}
fn proof(input: &Handoff) -> VerifiedReviewedPlan {
    VerifiedReviewedPlan::verify(ReviewEvidence {
        ingress_json: &input.ingress_json,
        expected_ingress: &input.expected_ingress,
        candidate_json: &input.candidate_json,
        decision_json: &input.plan_review_evidence.decision_json,
        signature_hex: &input.plan_review_evidence.signature_hex,
        expected_review: &input.expected_plan_review,
        reviewed_snapshot_json: &input.reviewed_snapshot_json,
    })
    .unwrap()
}

fn sha(bytes: &str) -> String {
    format!("{:x}", Sha256::digest(bytes.as_bytes()))
}

fn native_frame(s: &Scratch, input: &Handoff, fixture: &PreviewFixture) -> NativeFrame {
    let marker_path = s.root.join(STORAGE_NAMESPACE).join("owned-scope.json");
    let before = fs::read(marker_path).unwrap();
    let scope = s.scope_pin();
    let prepared = PreparedWriter::prepare(s.fresh(), proof(input), true, 2).unwrap();
    s.unchanged(&before);
    let receipt = serde_json::to_string(prepared.receipt()).unwrap();
    // All fields and their canonical serialization order must match the TS
    // fixture; only the physical scope pin is deliberately nondeterministic.
    let placeholder: serde_json::Value =
        serde_json::from_str(&fixture.actor_preparation_json).unwrap();
    let sample_scope = placeholder["profileScopeSha256"].as_str().unwrap();
    let expected_bytes = fixture.actor_preparation_json.replace(sample_scope, &scope);
    assert_eq!(receipt, expected_bytes);
    prepared.cancel();
    s.unchanged(&before);
    NativeFrame {
        expected_actor_preparation: Pins {
            profile_id: PROFILE_ID,
            profile_scope_sha256: scope,
            queue_capacity: 2,
            receipt_sha256: sha(&expected_bytes),
        },
        actor_preparation_json: receipt,
    }
}

#[test]
fn actual_precommit_receipts_match_ts_wire_and_different_physical_scope() {
    let input: Handoff = serde_json::from_str(include_str!(
        "../../../../tests/fixtures/synthetic-v2-migration-review-handoff.json"
    ))
    .unwrap();
    let fixture: PreviewFixture = serde_json::from_str(include_str!(
        "../../../../tests/fixtures/synthetic-v2-reviewed-execution-preview.json"
    ))
    .unwrap();
    let scratch_a = Scratch::new();
    let scratch_b = Scratch::new();
    let a = native_frame(&scratch_a, &input, &fixture);
    let b = native_frame(&scratch_b, &input, &fixture);
    assert_ne!(
        a.expected_actor_preparation.profile_scope_sha256,
        b.expected_actor_preparation.profile_scope_sha256
    );
    assert_ne!(a.actor_preparation_json, b.actor_preparation_json);
    // Only synthetic DTOs emitted, never actual filesystem paths, metadata
    // raw values or capabilities. TS parity harness parses exactly one frame.
    println!(
        "PI_SYNTHETIC_NATIVE_PREVIEW_PAIR={}",
        serde_json::to_string(&[a, b]).unwrap()
    );
}
