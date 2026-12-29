//! One-use preparation/commit of a verified reviewed synthetic draft into a
//! fresh scoped V2 actor. No human authentication or production authorization.
//! A durable reviewed-snapshot pin fences ordinary (unreviewed) reopen.
use crate::{
    actor::MAX_QUEUE_BATCHES,
    baseline_v2_ingress::ExpectedIngress,
    baseline_v2_review::{assess_reviewed_plan, ExpectedReview, ReviewError, ReviewReport},
    baseline_v2_store::{Genesis, StoreErrorV2},
    owned_storage::{OwnedProfile, StorageError},
    owned_v2::{AdapterError, OwnedV2Reader},
    owned_v2_actor::{StartError, Writer},
};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::fmt;

const MAX_SNAPSHOT: usize = 5 * 1024 * 1024;
const MAX_INPUT: usize = 2 * 1024 * 1024;
const MAX_CANDIDATE: usize = 4 * 1024 * 1024;
const MAX_DECISION: usize = 8 * 1024;

/// Borrowed exact review bytes and independently supplied expected pins.
/// Never retain raw evidence in the pending capability or queue.
pub struct ReviewEvidence<'a> {
    pub ingress_json: &'a str,
    pub expected_ingress: &'a ExpectedIngress,
    pub candidate_json: &'a str,
    pub decision_json: &'a str,
    pub signature_hex: &'a str,
    pub expected_review: &'a ExpectedReview,
    pub reviewed_snapshot_json: &'a str,
}

#[derive(Debug)]
pub enum PrepareError {
    LimitExceeded,
    ReviewDenied(Vec<ReviewError>),
    SnapshotMismatch,
    Genesis(StoreErrorV2),
    Storage(StorageError),
    InvalidQueueCapacity,
}
#[derive(Debug)]
pub enum CommitError {
    ConfirmationMismatch,
    Storage(StorageError),
    /// Startup may have created durable scope files but failed before ack.
    /// Do not assume rollback. Reconcile exact reviewed read-only evidence.
    Startup(StartError),
}
impl fmt::Display for PrepareError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::LimitExceeded => f.write_str("review preparation limits exceeded"),
            Self::ReviewDenied(_) => f.write_str("review evidence denied"),
            Self::SnapshotMismatch => f.write_str("reviewed snapshot mismatch"),
            Self::Genesis(error) => write!(f, "review genesis denied: {error}"),
            Self::Storage(error) => write!(f, "review profile denied: {error}"),
            Self::InvalidQueueCapacity => f.write_str("invalid reviewed writer queue capacity"),
        }
    }
}
impl std::error::Error for PrepareError {}
impl fmt::Display for CommitError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::ConfirmationMismatch => f.write_str("review preparation confirmation mismatch"),
            Self::Storage(error) => write!(f, "review profile denied: {error}"),
            Self::Startup(error) => write!(f, "review writer startup uncertain or denied: {error}"),
        }
    }
}
impl std::error::Error for CommitError {}

/// Verified snapshot proof, not a cloneable or serialized authorization.
/// Only obtained by re-deriving the exact signed affirmative draft.
pub struct VerifiedReviewedPlan {
    genesis: Genesis,
    snapshot_sha256: String,
    decision_sha256: String,
}
impl VerifiedReviewedPlan {
    pub fn verify(e: ReviewEvidence<'_>) -> Result<Self, PrepareError> {
        if e.ingress_json.len() > MAX_INPUT
            || e.candidate_json.len() > MAX_CANDIDATE
            || e.decision_json.len() > MAX_DECISION
            || e.signature_hex.len() > 128
            || e.reviewed_snapshot_json.len() > MAX_SNAPSHOT
        {
            return Err(PrepareError::LimitExceeded);
        }
        let draft = match assess_reviewed_plan(
            e.ingress_json,
            e.expected_ingress,
            e.candidate_json,
            Some((e.decision_json, e.signature_hex)),
            e.expected_review,
        ) {
            ReviewReport::ReviewedDraft(draft) => draft,
            ReviewReport::Blocked(blocked) => {
                return Err(PrepareError::ReviewDenied(blocked.blockers))
            }
        };
        let canonical =
            serde_json::to_string(&draft).map_err(|_| PrepareError::SnapshotMismatch)?;
        if canonical.len() > MAX_SNAPSHOT || canonical != e.reviewed_snapshot_json {
            return Err(PrepareError::SnapshotMismatch);
        }
        let snapshot_sha256 = format!("{:x}", Sha256::digest(canonical.as_bytes()));
        let genesis = Genesis::new(draft.candidate.plan, &draft.candidate.plan_sha256)
            .map_err(PrepareError::Genesis)?;
        Ok(Self {
            genesis,
            snapshot_sha256,
            decision_sha256: draft.review.decision_sha256,
        })
    }

    /// No mutation: exact signed review + physical profile/team/plan/DB pins
    /// are checked before/after the read-only replay. No unreviewed fallback.
    pub fn open_reader(
        &self,
        profile: &OwnedProfile,
        opted_in: bool,
    ) -> Result<OwnedV2Reader, AdapterError> {
        if !opted_in {
            return Err(StorageError::OptInRequired.into());
        }
        if !cfg!(target_os = "linux") {
            return Err(StorageError::UnsupportedPlatform.into());
        }
        OwnedV2Reader::open_reviewed(profile, self.genesis.clone(), &self.snapshot_sha256, true)
    }

    /// A new verified proof + independently reviewed checkpoint is required
    /// for a clean existing writer restart. No implicit batch resubmission.
    pub fn resume(
        self,
        profile: OwnedProfile,
        revision: u64,
        head_sha256: &str,
        opted_in: bool,
        queue_capacity: usize,
    ) -> Result<Writer, StartError> {
        if !opted_in {
            return Err(StartError::Store(StorageError::OptInRequired.into()));
        }
        if head_sha256.len() != 64
            || !head_sha256
                .bytes()
                .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
            || revision > crate::MAX_EVENTS as u64
        {
            return Err(StartError::Store(AdapterError::CheckpointMismatch));
        }
        Writer::resume_reviewed(
            profile,
            self.genesis,
            self.snapshot_sha256,
            revision,
            head_sha256.into(),
            queue_capacity,
        )
    }
}

/// Copyable evidence for the explicit confirmation, not a standalone token.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparationReceipt {
    pub schema_version: u16,
    pub kind: &'static str,
    pub profile_id: String,
    pub profile_scope_sha256: String,
    pub team_id: String,
    pub incarnation_id: String,
    pub fixture_id: String,
    pub plan_sha256: String,
    pub review_decision_sha256: String,
    pub reviewed_snapshot_sha256: String,
    pub initial_revision: u64,
    pub queue_capacity: usize,
    pub human_identity_authenticated: bool,
    pub production_approval_authorized: bool,
    pub import_authorized: bool,
    pub execution_authorized: bool,
}

/// Affine capability (no Clone/Deserialize). Commit or cancel consumes it.
/// It owns the original descriptor-pinned profile, not a supplied path.
pub struct PreparedWriter {
    profile: OwnedProfile,
    plan: VerifiedReviewedPlan,
    receipt: PreparationReceipt,
}

impl PreparedWriter {
    /// Prepare only validates existing profile capability and verified plan;
    /// does not create a team, reserve a DB, start an actor or submit work.
    pub fn prepare(
        profile: OwnedProfile,
        plan: VerifiedReviewedPlan,
        opted_in: bool,
        queue_capacity: usize,
    ) -> Result<Self, PrepareError> {
        if !opted_in {
            return Err(PrepareError::Storage(StorageError::OptInRequired));
        }
        if !cfg!(target_os = "linux") {
            return Err(PrepareError::Storage(StorageError::UnsupportedPlatform));
        }
        if !(1..=MAX_QUEUE_BATCHES).contains(&queue_capacity) {
            return Err(PrepareError::InvalidQueueCapacity);
        }
        let (profile_id, profile_scope_sha256) = profile
            .review_prepare_profile()
            .map_err(PrepareError::Storage)?;
        let p = plan.genesis.plan();
        let receipt = PreparationReceipt {
            schema_version: 2,
            kind: "synthetic-v2-reviewed-writer-preparation",
            profile_id,
            profile_scope_sha256,
            team_id: p.team_id.clone(),
            incarnation_id: p.incarnation_id.clone(),
            fixture_id: p.fixture_id.clone(),
            plan_sha256: plan.genesis.plan_sha256().into(),
            review_decision_sha256: plan.decision_sha256.clone(),
            reviewed_snapshot_sha256: plan.snapshot_sha256.clone(),
            initial_revision: 0,
            queue_capacity,
            human_identity_authenticated: false,
            production_approval_authorized: false,
            import_authorized: false,
            execution_authorized: false,
        };
        Ok(Self {
            profile,
            plan,
            receipt,
        })
    }
    pub fn receipt(&self) -> &PreparationReceipt {
        &self.receipt
    }
    /// Explicit discard, no team/database mutation.
    pub fn cancel(self) {}
    /// Confirm this exact immutable preparation; mismatch consumes the
    /// capability without writes. Fresh exclusive create fences duplicates.
    /// Durable pin is synced before opening/acknowledging the writer actor.
    pub fn commit(self, confirmation: &PreparationReceipt) -> Result<Writer, CommitError> {
        if confirmation != &self.receipt {
            return Err(CommitError::ConfirmationMismatch);
        }
        let (current, scope) = self
            .profile
            .review_prepare_profile()
            .map_err(CommitError::Storage)?;
        if current != self.receipt.profile_id || scope != self.receipt.profile_scope_sha256 {
            return Err(CommitError::Storage(StorageError::IdentityMismatch));
        }
        Writer::create_reviewed(
            self.profile,
            self.plan.genesis,
            self.plan.snapshot_sha256,
            self.receipt.queue_capacity,
        )
        .map_err(CommitError::Startup)
    }
}
