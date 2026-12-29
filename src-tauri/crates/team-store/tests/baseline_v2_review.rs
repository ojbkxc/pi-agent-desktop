use serde::Deserialize;
use sha2::{Digest, Sha256};
use team_domain::baseline_v2::{TaskState, Team};
use team_store::baseline_v2_ingress::ExpectedIngress;
use team_store::baseline_v2_review::{
    assess_reviewed_plan, verify_reviewed_snapshot_json, ExpectedReview, ReviewError, ReviewReport,
};
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Ingress {
    input_json: String,
    expected: ExpectedIngress,
    candidate_json: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Fixture {
    candidate_sha256: String,
    cases: Vec<Case>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Case {
    expected_review: ExpectedReview,
    evidence: Evidence,
    report_json: String,
}
#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Evidence {
    decision_json: String,
    signature_hex: String,
}
impl Evidence {
    fn tuple(&self) -> (&str, &str) {
        (&self.decision_json, &self.signature_hex)
    }
}
const INGRESS: &str = include_str!("../../../../tests/fixtures/synthetic-v2-plan-ingress.json");
const FIXTURE: &str = include_str!("../../../../tests/fixtures/synthetic-v2-reviewed-plan.json");
fn fixture() -> (Ingress, Fixture) {
    (
        serde_json::from_str(INGRESS).unwrap(),
        serde_json::from_str(FIXTURE).unwrap(),
    )
}
fn hash(raw: &str) -> String {
    format!("{:x}", Sha256::digest(raw.as_bytes()))
}
fn assess(i: &Ingress, c: &Case) -> ReviewReport {
    assess_reviewed_plan(
        &i.input_json,
        &i.expected,
        &i.candidate_json,
        Some(c.evidence.tuple()),
        &c.expected_review,
    )
}
fn blocked(
    i: &Ingress,
    evidence: Option<(&str, &str)>,
    expected: &ExpectedReview,
    code: ReviewError,
) {
    match assess_reviewed_plan(
        &i.input_json,
        &i.expected,
        &i.candidate_json,
        evidence,
        expected,
    ) {
        ReviewReport::Blocked(r) => {
            assert_eq!(r.blockers, vec![code]);
            assert!(r.review.is_none());
            assert!(
                !r.human_identity_authenticated
                    && !r.production_approval_authorized
                    && !r.import_authorized
                    && !r.execution_authorized
            );
        }
        ReviewReport::ReviewedDraft(_) => panic!("invalid evidence became reviewed draft"),
    }
}
#[test]
fn real_ed25519_shared_fixture_approve_and_negative_reports_byte_exact() {
    let (i, f) = fixture();
    assert_eq!(hash(&i.candidate_json), f.candidate_sha256);
    for c in &f.cases {
        let report = assess(&i, c);
        assert_eq!(serde_json::to_string(&report).unwrap(), c.report_json);
        match report {
            ReviewReport::ReviewedDraft(draft) => {
                assert!(
                    !draft.human_identity_authenticated
                        && !draft.production_approval_authorized
                        && !draft.import_authorized
                        && !draft.execution_authorized
                );
                let team = Team::new(draft.candidate.plan).unwrap();
                assert_eq!(team.revision(), 0);
                assert_eq!(team.occupied_slots(), 0);
                assert!(team
                    .plan()
                    .tasks
                    .iter()
                    .all(|task| team.task_state(&task.task_id) == Some(&TaskState::Pending)));
                assert_eq!(draft.review.verification, "matched-supplied-synthetic-key");
                assert!(verify_reviewed_snapshot_json(
                    &i.input_json,
                    &i.expected,
                    &i.candidate_json,
                    Some(c.evidence.tuple()),
                    &c.expected_review,
                    &c.report_json
                ));
            }
            ReviewReport::Blocked(r) => {
                assert!(r.review.is_some());
                assert!(!r.production_approval_authorized && !r.execution_authorized);
                assert!(!verify_reviewed_snapshot_json(
                    &i.input_json,
                    &i.expected,
                    &i.candidate_json,
                    Some(c.evidence.tuple()),
                    &c.expected_review,
                    &c.report_json
                ));
            }
        }
    }
}
#[test]
fn invalid_missing_or_stale_review_evidence_and_untrusted_key_refused() {
    let (i, f) = fixture();
    let a = &f.cases[0];
    blocked(
        &i,
        None,
        &a.expected_review,
        ReviewError::ReviewEvidenceRequired,
    );
    blocked(
        &i,
        Some(f.cases[1].evidence.tuple()),
        &a.expected_review,
        ReviewError::ReviewScopeMismatch,
    );
    blocked(
        &i,
        Some(a.evidence.tuple()),
        &f.cases[2].expected_review,
        ReviewError::ReviewScopeMismatch,
    );
    let mut expected = a.expected_review.clone();
    expected.review_revision = 0;
    blocked(
        &i,
        Some(a.evidence.tuple()),
        &expected,
        ReviewError::InvalidReviewTrust,
    );
    let mut expected = a.expected_review.clone();
    expected.reviewer_id = "fixture-ingress-dag:member:self".into();
    blocked(
        &i,
        Some(a.evidence.tuple()),
        &expected,
        ReviewError::InvalidReviewTrust,
    );
    let mut expected = a.expected_review.clone();
    expected.public_key_hex = "0".repeat(64);
    blocked(
        &i,
        Some(a.evidence.tuple()),
        &expected,
        ReviewError::InvalidReviewSignature,
    );
    let mut expected = a.expected_review.clone();
    expected.decision_sha256 = "0".repeat(64);
    blocked(
        &i,
        Some(a.evidence.tuple()),
        &expected,
        ReviewError::ReviewScopeMismatch,
    );
    let mut altered = a.evidence.clone();
    let first = if altered.signature_hex.starts_with('0') {
        "1"
    } else {
        "0"
    };
    altered.signature_hex.replace_range(0..1, first);
    blocked(
        &i,
        Some(altered.tuple()),
        &a.expected_review,
        ReviewError::InvalidReviewSignature,
    );
    blocked(
        &i,
        Some((&"x".repeat(8193), &a.evidence.signature_hex)),
        &a.expected_review,
        ReviewError::LimitExceeded,
    );
}
#[test]
fn tampered_statement_and_candidate_or_snapshot_cannot_be_accepted() {
    let (i, f) = fixture();
    let a = &f.cases[0];
    let raw = &a.evidence.decision_json;
    for (original, changed, code) in [
        (
            "\"revision\":27",
            "\"revision\":28",
            ReviewError::ReviewScopeMismatch,
        ),
        (
            "\"initialRevision\":0",
            "\"initialRevision\":1",
            ReviewError::ReviewScopeMismatch,
        ),
        (
            "legacy-inc:old-generation",
            "legacy-inc:other",
            ReviewError::ReviewScopeMismatch,
        ),
        (
            "v2-inc:review-01",
            "v2-inc:other",
            ReviewError::ReviewScopeMismatch,
        ),
        (
            "\"reviewRevision\":1",
            "\"reviewRevision\":2",
            ReviewError::ReviewScopeMismatch,
        ),
        (
            "review-request:one",
            "review-request:other",
            ReviewError::ReviewScopeMismatch,
        ),
        (
            "review-evidence:one",
            "review-evidence:other",
            ReviewError::ReviewScopeMismatch,
        ),
        (
            "plan-reviewer:fixture-reviewer",
            "plan-reviewer:other",
            ReviewError::ReviewScopeMismatch,
        ),
        (
            "synthetic-v2-plan-review-decision",
            "production-plan-approval",
            ReviewError::InvalidReviewWire,
        ),
        (
            "synthetic-human-decision-declaration",
            "human-authenticated",
            ReviewError::InvalidReviewWire,
        ),
        (
            "\"schemaVersion\":2",
            "\"schemaVersion\":2,\"schemaVersion\":2",
            ReviewError::InvalidReviewWire,
        ),
        (
            "\"decision\":\"approve_draft\"",
            "\"decision\":\"approve_draft\",\"executionAuthorized\":true",
            ReviewError::InvalidReviewWire,
        ),
        (
            "\"decision\":\"approve_draft\"",
            "\"decision\":\"reject_draft\"",
            ReviewError::InvalidReviewSignature,
        ),
    ] {
        let changed = raw.replacen(original, changed, 1);
        assert_ne!(&changed, raw);
        let mut expected = a.expected_review.clone();
        expected.decision_sha256 = hash(&changed);
        blocked(
            &i,
            Some((&changed, &a.evidence.signature_hex)),
            &expected,
            code,
        );
    }
    for digest in [&f.candidate_sha256, &i.expected.input_sha256] {
        let changed = raw.replacen(digest, &"1".repeat(64), 1);
        let mut expected = a.expected_review.clone();
        expected.decision_sha256 = hash(&changed);
        blocked(
            &i,
            Some((&changed, &a.evidence.signature_hex)),
            &expected,
            ReviewError::ReviewScopeMismatch,
        );
    }
    let candidate = i.candidate_json.replacen(
        "\"draftState\":\"pending\"",
        "\"draftState\":\"accepted\"",
        1,
    );
    let report = assess_reviewed_plan(
        &i.input_json,
        &i.expected,
        &candidate,
        Some(a.evidence.tuple()),
        &a.expected_review,
    );
    assert!(
        matches!(report,ReviewReport::Blocked(r) if r.blockers==vec![ReviewError::CandidateInvalid] && r.review.is_none())
    );
    for snapshot in [
        a.report_json.replacen(
            "\"status\":\"reviewed-draft\"",
            "\"status\":\"approved\"",
            1,
        ),
        a.report_json.replacen(
            "\"productionApprovalAuthorized\":false",
            "\"productionApprovalAuthorized\":true",
            1,
        ),
        a.report_json.replacen(
            "\"humanIdentityAuthenticated\":false",
            "\"humanIdentityAuthenticated\":true",
            1,
        ),
        a.report_json.replacen(
            "\"executionAuthorized\":false",
            "\"executionAuthorized\":true",
            1,
        ),
        a.report_json
            .replacen(&a.evidence.signature_hex, &"0".repeat(128), 1),
    ] {
        assert!(!verify_reviewed_snapshot_json(
            &i.input_json,
            &i.expected,
            &i.candidate_json,
            Some(a.evidence.tuple()),
            &a.expected_review,
            &snapshot
        ));
    }
}
