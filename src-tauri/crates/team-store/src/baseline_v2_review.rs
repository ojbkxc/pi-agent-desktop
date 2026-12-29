//! Synthetic reviewed-draft evidence. Verifies a signed, exact draft
//! decision against independently supplied pins/key, never authenticates a
//! human or authorizes a real import, plan launch or worker command.
use crate::baseline_v2_ingress::{
    assess_ingress_json, Candidate, ExpectedIngress, Report, SourceScope, TargetScope,
};
use ring::signature::{UnparsedPublicKey, ED25519};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

const VERSION: u16 = 2;
const DECISION_KIND: &str = "synthetic-v2-plan-review-decision";
const REPORT_KIND: &str = "synthetic-v2-reviewed-plan";
const EVIDENCE_KIND: &str = "synthetic-human-decision-declaration";
const DOMAIN: &[u8] = b"pi-team-v2-reviewed-plan-decision\0";
const MAX_CANDIDATE: usize = 4 * 1024 * 1024;
const MAX_DECISION: usize = 8 * 1024;
const MAX_SNAPSHOT: usize = 5 * 1024 * 1024;
const MAX_SAFE_REVISION: u64 = 9_007_199_254_740_991;

/// Independently supplied synthetic review context. This is not an actual
/// authentication/authorization provider; never read a key from the decision.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExpectedReview {
    pub reviewer_id: String,
    pub evidence_id: String,
    pub request_id: String,
    pub review_revision: u64,
    pub public_key_hex: String,
    pub decision_sha256: String,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DecisionKind {
    ApproveDraft,
    RejectDraft,
    ChangesRequested,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Decision {
    pub schema_version: u16,
    pub kind: String,
    pub fixture_id: String,
    pub source: SourceScope,
    pub target: TargetScope,
    pub input_sha256: String,
    pub candidate_sha256: String,
    pub plan_sha256: String,
    pub review_revision: u64,
    pub request_id: String,
    pub reviewer_id: String,
    pub evidence_id: String,
    pub evidence_kind: String,
    pub decision: DecisionKind,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifiedReview {
    pub decision: Decision,
    pub decision_sha256: String,
    pub reviewer_key_sha256: String,
    pub signature_hex: String,
    pub verification: &'static str,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ReviewError {
    CandidateInvalid,
    ReviewEvidenceRequired,
    InvalidReviewWire,
    ReviewScopeMismatch,
    InvalidReviewTrust,
    InvalidReviewSignature,
    ReviewRejected,
    ReviewChangesRequested,
    LimitExceeded,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewedDraft {
    pub schema_version: u16,
    pub kind: &'static str,
    pub status: &'static str,
    pub candidate_sha256: String,
    pub candidate: Candidate,
    pub review: VerifiedReview,
    pub blockers: Vec<&'static str>,
    pub requires_user_confirmation: bool,
    pub human_identity_authenticated: bool,
    pub production_approval_authorized: bool,
    pub import_authorized: bool,
    pub execution_authorized: bool,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Blocked {
    pub schema_version: u16,
    pub kind: &'static str,
    pub status: &'static str,
    pub blockers: Vec<ReviewError>,
    /// Only retain evidence of an actual verified negative decision. Invalid
    /// signatures and unknown scope never masquerade as reviewer statements.
    pub review: Option<VerifiedReview>,
    pub requires_user_confirmation: bool,
    pub human_identity_authenticated: bool,
    pub production_approval_authorized: bool,
    pub import_authorized: bool,
    pub execution_authorized: bool,
}
#[derive(Debug, Serialize)]
#[serde(untagged)]
pub enum ReviewReport {
    ReviewedDraft(ReviewedDraft),
    Blocked(Blocked),
}

fn sha(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
fn hex<const N: usize>(value: &str) -> Option<[u8; N]> {
    if value.len() != N * 2 {
        return None;
    }
    fn nibble(v: u8) -> Option<u8> {
        match v {
            b'0'..=b'9' => Some(v - b'0'),
            b'a'..=b'f' => Some(v - b'a' + 10),
            _ => None,
        }
    }
    let mut out = [0; N];
    for (n, pair) in value.as_bytes().chunks_exact(2).enumerate() {
        out[n] = (nibble(pair[0])? << 4) | nibble(pair[1])?;
    }
    Some(out)
}
fn token(v: &str) -> bool {
    !v.is_empty()
        && v.len() <= 48
        && v.as_bytes()[0].is_ascii_alphanumeric()
        && v.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
}
fn namespaced(v: &str, fixture: &str, kind: &str) -> bool {
    v.strip_prefix(&format!("{fixture}:{kind}:"))
        .is_some_and(token)
}
fn blocked(code: ReviewError, review: Option<VerifiedReview>) -> ReviewReport {
    ReviewReport::Blocked(Blocked {
        schema_version: VERSION,
        kind: REPORT_KIND,
        status: "blocked",
        blockers: vec![code],
        review,
        requires_user_confirmation: true,
        human_identity_authenticated: false,
        production_approval_authorized: false,
        import_authorized: false,
        execution_authorized: false,
    })
}

fn verify(
    raw_ingress: &str,
    expected_ingress: &ExpectedIngress,
    candidate_json: &str,
    evidence: Option<(&str, &str)>,
    expected_review: &ExpectedReview,
) -> Result<(Candidate, String, VerifiedReview), ReviewError> {
    use ReviewError::*;
    if candidate_json.len() > MAX_CANDIDATE {
        return Err(LimitExceeded);
    }
    let Report::Draft(candidate) = assess_ingress_json(raw_ingress, expected_ingress) else {
        return Err(CandidateInvalid);
    };
    if serde_json::to_string(&candidate).map_err(|_| CandidateInvalid)? != candidate_json {
        return Err(CandidateInvalid);
    }
    let candidate_sha256 = sha(candidate_json.as_bytes());
    let fixture = &candidate.fixture_id;
    if !namespaced(&expected_review.reviewer_id, fixture, "plan-reviewer")
        || !namespaced(&expected_review.evidence_id, fixture, "review-evidence")
        || !namespaced(&expected_review.request_id, fixture, "review-request")
        || expected_review.review_revision == 0
        || expected_review.review_revision > MAX_SAFE_REVISION
    {
        return Err(InvalidReviewTrust);
    }
    let key = hex::<32>(&expected_review.public_key_hex).ok_or(InvalidReviewTrust)?;
    hex::<32>(&expected_review.decision_sha256).ok_or(InvalidReviewTrust)?;
    let (raw_decision, signature_hex) = evidence.ok_or(ReviewEvidenceRequired)?;
    if raw_decision.len() > MAX_DECISION {
        return Err(LimitExceeded);
    }
    let decision: Decision = serde_json::from_str(raw_decision).map_err(|_| InvalidReviewWire)?;
    if serde_json::to_string(&decision).map_err(|_| InvalidReviewWire)? != raw_decision
        || decision.schema_version != VERSION
        || decision.kind != DECISION_KIND
        || decision.evidence_kind != EVIDENCE_KIND
    {
        return Err(InvalidReviewWire);
    }
    let decision_sha256 = sha(raw_decision.as_bytes());
    if decision_sha256 != expected_review.decision_sha256
        || &decision.fixture_id != fixture
        || decision.source != candidate.source
        || decision.target != candidate.target
        || decision.input_sha256 != candidate.input_sha256
        || decision.candidate_sha256 != candidate_sha256
        || decision.plan_sha256 != candidate.plan_sha256
        || decision.review_revision != expected_review.review_revision
        || decision.request_id != expected_review.request_id
        || decision.reviewer_id != expected_review.reviewer_id
        || decision.evidence_id != expected_review.evidence_id
    {
        return Err(ReviewScopeMismatch);
    }
    let signature = hex::<64>(signature_hex).ok_or(InvalidReviewSignature)?;
    let mut signed = Vec::with_capacity(DOMAIN.len() + raw_decision.len());
    signed.extend_from_slice(DOMAIN);
    signed.extend_from_slice(raw_decision.as_bytes());
    UnparsedPublicKey::new(&ED25519, key)
        .verify(&signed, &signature)
        .map_err(|_| InvalidReviewSignature)?;
    let review = VerifiedReview {
        decision,
        decision_sha256,
        reviewer_key_sha256: sha(&key),
        signature_hex: signature_hex.into(),
        verification: "matched-supplied-synthetic-key",
    };
    Ok((candidate, candidate_sha256, review))
}

/// An affirmative verified synthetic statement becomes a reviewed-draft
/// snapshot, never a production approval. Negative decisions stay blocked.
pub fn assess_reviewed_plan(
    raw_ingress: &str,
    expected_ingress: &ExpectedIngress,
    candidate_json: &str,
    evidence: Option<(&str, &str)>,
    expected_review: &ExpectedReview,
) -> ReviewReport {
    let (candidate, candidate_sha256, review) = match verify(
        raw_ingress,
        expected_ingress,
        candidate_json,
        evidence,
        expected_review,
    ) {
        Ok(value) => value,
        Err(error) => return blocked(error, None),
    };
    match review.decision.decision {
        DecisionKind::RejectDraft => blocked(ReviewError::ReviewRejected, Some(review)),
        DecisionKind::ChangesRequested => {
            blocked(ReviewError::ReviewChangesRequested, Some(review))
        }
        DecisionKind::ApproveDraft => {
            let mut blockers = candidate.blockers.clone();
            blockers.push("reviewed-synthetic-draft-is-not-production-approval");
            ReviewReport::ReviewedDraft(ReviewedDraft {
                schema_version: VERSION,
                kind: REPORT_KIND,
                status: "reviewed-draft",
                candidate_sha256,
                candidate,
                review,
                blockers,
                requires_user_confirmation: true,
                human_identity_authenticated: false,
                production_approval_authorized: false,
                import_authorized: false,
                execution_authorized: false,
            })
        }
    }
}

/// Exact re-derivation of the immutable synthetic reviewed-draft snapshot;
/// a blocked decision or edited snapshot can never pass. Not an auth guard.
pub fn verify_reviewed_snapshot_json(
    raw_ingress: &str,
    expected_ingress: &ExpectedIngress,
    candidate_json: &str,
    evidence: Option<(&str, &str)>,
    expected_review: &ExpectedReview,
    snapshot_json: &str,
) -> bool {
    if snapshot_json.len() > MAX_SNAPSHOT {
        return false;
    }
    match assess_reviewed_plan(
        raw_ingress,
        expected_ingress,
        candidate_json,
        evidence,
        expected_review,
    ) {
        ReviewReport::ReviewedDraft(draft) => {
            serde_json::to_string(&draft).is_ok_and(|json| json == snapshot_json)
        }
        ReviewReport::Blocked(_) => false,
    }
}
