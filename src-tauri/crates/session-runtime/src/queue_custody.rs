//! App-owned queue admission/custody contract, not an SDK queue bridge.
//! The only persisted instance is a generated private synthetic SQLite fixture.
use crate::{canonical, digest, hash, valid_id, Scope};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

const MAX_ITEMS: usize = 100;
const MAX_EVENTS: u64 = 512;
const MAX_PAYLOAD: usize = 64 * 1024;
const MAX_LOG: usize = 4 * 1024 * 1024;
const MAX_TEXT: usize = 16 * 1024;
const MAX_ATTACHMENTS: usize = 8;
const MAX_ATTACHMENT: usize = 4096;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum QueueError {
    Invalid,
    WrongScope,
    StaleOwner,
    Conflict,
    RequestConflict,
    Missing,
    Transition,
    Limit,
    Corrupt,
    Unavailable,
    Unknown,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Attachment {
    pub id: String,
    pub media_type: String,
    pub sha256: String,
    pub byte_length: usize,
    /// Actual bounded synthetic bytes. No filename, path, URL or implicit read.
    pub bytes: Vec<u8>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Input {
    pub text: String,
    pub text_sha256: String,
    pub attachments: Vec<Attachment>,
}
impl Input {
    fn valid(&self) -> bool {
        self.text.len() <= MAX_TEXT
            && self.text_sha256 == hash(b"", &[self.text.as_bytes()])
            && (!self.text.trim().is_empty() || !self.attachments.is_empty())
            && self.attachments.len() <= MAX_ATTACHMENTS
            && {
                let mut ids = BTreeSet::new();
                self.attachments.iter().all(|a| {
                    valid_id(&a.id)
                        && ids.insert(&a.id)
                        && matches!(
                            a.media_type.as_str(),
                            "image/png" | "image/jpeg" | "image/webp" | "image/gif"
                        )
                        && !a.bytes.is_empty()
                        && a.bytes.len() <= MAX_ATTACHMENT
                        && a.byte_length == a.bytes.len()
                        && digest(&a.sha256)
                        && a.sha256 == hash(b"", &[&a.bytes])
                })
            }
    }
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Mode {
    Steer,
    FollowUp,
    Composer,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    Preparing,
    Queued,
    HandoffPending,
    HeldUnsent,
    HeldUncertain,
    HeldExtracted,
    Accepted,
    DiscardedUnsent,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Disposition {
    Accepted,
    ConfirmedUnsent,
    Uncertain,
}
/// Exact admission provenance, not an authenticated SDK receipt or execution
/// capability. Head is the predecessor to avoid circular event hashing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AdmissionBinding {
    pub schema_version: u16,
    pub scope: Scope,
    pub owner_id: String,
    pub generation: u64,
    pub revision: u64,
    pub previous_head_sha256: String,
    pub request_id: String,
    pub message_id: String,
    pub ticket_id: String,
    pub attempt_id: String,
    pub mode: Mode,
    pub normalized_sha256: String,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AdmissionProof {
    pub binding: AdmissionBinding,
    pub proof_sha256: String,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AdmissionObservation {
    /// Native queue append observed, not provider execution/whole-run success.
    Queued,
    /// Authoritative exact native admission did not enqueue this message.
    NotQueued,
    Unknown,
}
impl AdmissionObservation {
    fn disposition(self) -> Disposition {
        match self {
            Self::Queued => Disposition::Accepted,
            Self::NotQueued => Disposition::ConfirmedUnsent,
            Self::Unknown => Disposition::Uncertain,
        }
    }
}

/// Canonical normalized payload digest including attachment bytes/order,
/// IDs, media types and their individual digests.
pub fn normalized_sha256(input: &Input) -> Result<String, QueueError> {
    if !input.valid() {
        return Err(QueueError::Invalid);
    }
    Ok(hash(
        b"pi-independent-queue-normalized-v1\0",
        &[json(input)?.as_bytes()],
    ))
}
impl AdmissionProof {
    fn new(binding: AdmissionBinding) -> Result<Self, QueueError> {
        let proof_sha256 = hash(
            b"pi-independent-queue-admission-proof-v1\0",
            &[json(&binding)?.as_bytes()],
        );
        Ok(Self {
            binding,
            proof_sha256,
        })
    }
}

// Complete source inventory is an independent, explicitly synthetic receipt
// contract. It cannot be inferred from app queue history, partial SDK peeks,
// or absence. Source authenticity is the future bridge's obligation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NativeQueueRow {
    pub queue_row_id: String,
    pub message_id: String,
    pub ticket_id: String,
    pub attempt_id: String,
    pub proof_sha256: String,
    pub mode: Mode,
    pub normalized_sha256: String,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NativeInventoryCapture {
    pub schema_version: u16,
    pub scope: Scope,
    pub owner_id: String,
    pub generation: u64,
    pub durable_revision: u64,
    pub durable_head_sha256: String,
    pub custody_sha256: String,
    pub source_epoch: String,
    pub source_revision: u64,
    pub capture_id: String,
    pub complete: bool,
    pub dispatch_fenced: bool,
    pub consumer_idle: bool,
    pub opaque_count: usize,
    pub pending_blocker_count: usize,
    pub steering: Vec<NativeQueueRow>,
    pub follow_up: Vec<NativeQueueRow>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NativeExtractionReceipt {
    pub schema_version: u16,
    pub scope: Scope,
    pub owner_id: String,
    pub generation: u64,
    pub source_epoch: String,
    pub capture_id: String,
    pub capture_sha256: String,
    pub previous_source_revision: u64,
    pub source_revision: u64,
    pub receipt_id: String,
    pub complete: bool,
    pub dispatch_fenced: bool,
    pub consumer_idle: bool,
    pub steering: Vec<NativeQueueRow>,
    pub follow_up: Vec<NativeQueueRow>,
    pub remaining_steering: usize,
    pub remaining_follow_up: usize,
    pub remaining_opaque: usize,
    pub remaining_pending_blockers: usize,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NativeConsumptionReceipt {
    pub schema_version: u16,
    pub scope: Scope,
    pub owner_id: String,
    pub generation: u64,
    pub source_epoch: String,
    pub source_revision: u64,
    pub evidence_id: String,
    pub row: NativeQueueRow,
}
/// Exact historical removal from the native queue; never model settlement.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NativeRemovalDisposition {
    DequeuedForDelivery,
    Recalled,
    LegacyCleared,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NativeRemovalRow {
    pub receipt_id: String,
    pub previous_source_revision: u64,
    pub source_revision: u64,
    pub disposition: NativeRemovalDisposition,
    pub row: NativeQueueRow,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NativeRemovalReceipt {
    pub schema_version: u16,
    pub scope: Scope,
    pub owner_id: String,
    pub generation: u64,
    pub source_epoch: String,
    pub observed_revision: u64,
    pub rows: Vec<NativeRemovalRow>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NativeRemovalLedgerItem {
    pub removal: NativeRemovalRow,
    pub timestamp: u64,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NativeRemovalCursor {
    pub owner_id: String,
    pub source_epoch: String,
    pub observed_revision: u64,
    pub count: usize,
    pub prefix_sha256: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub algorithm: Option<NativeRemovalAlgorithm>,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NativeRemovalAlgorithm {
    RollingSha256V1,
}
/// App-correlated actual compare-recall receipt and explicit recovery review.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NativeRecallProof {
    pub capture_id: String,
    pub recall_id: String,
    pub previous_source_revision: u64,
    pub source_revision: u64,
    pub selected_row_ids: Vec<String>,
    pub review_id: Option<String>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NativeRemovalLedger {
    pub schema_version: u16,
    pub scope: Scope,
    pub owner_id: String,
    pub generation: u64,
    pub source_epoch: String,
    pub observed_revision: u64,
    pub previous_cursor: Option<NativeRemovalCursor>,
    pub rows: Vec<NativeRemovalLedgerItem>,
    pub recall_proof: Option<NativeRecallProof>,
}
const MAX_ROLLING_SOURCE_ROWS: usize = 32;
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NativeRemovalLedgerChunk {
    pub schema_version: u16,
    pub scope: Scope,
    pub owner_id: String,
    pub generation: u64,
    pub source_epoch: String,
    pub observed_revision: u64,
    pub previous_cursor: Option<NativeRemovalCursor>,
    pub legacy_prefix: Option<Vec<NativeRemovalLedgerItem>>,
    pub rows: Vec<NativeRemovalLedgerItem>,
    pub recall_proof: Option<NativeRecallProof>,
}
fn rolling_seed(scope: &Scope, owner: &str, epoch: &str) -> Result<String, QueueError> {
    Ok(hash(
        b"pi-independent-native-queue-removal-rolling-seed-v1\0",
        &[json(&(scope, owner, epoch))?.as_bytes()],
    ))
}
fn rolling_append(
    mut prefix: String,
    rows: &[NativeRemovalLedgerItem],
) -> Result<String, QueueError> {
    for row in rows {
        prefix = hash(
            b"pi-independent-native-queue-removal-rolling-step-v1\0",
            &[prefix.as_bytes(), json(row)?.as_bytes()],
        );
    }
    Ok(prefix)
}
fn native_removal_prefix_sha256(
    ledger: &NativeRemovalLedger,
    count: usize,
) -> Result<String, QueueError> {
    Ok(hash(
        b"pi-independent-native-queue-removal-prefix-v1\0",
        &[json(&(
            &ledger.scope,
            &ledger.owner_id,
            &ledger.source_epoch,
            &ledger.rows[..count],
        ))?
        .as_bytes()],
    ))
}
pub fn native_removal_sha256(receipt: &NativeRemovalReceipt) -> Result<String, QueueError> {
    Ok(hash(
        b"pi-independent-native-queue-removal-v1\0",
        &[json(receipt)?.as_bytes()],
    ))
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NativeQueueMarkKind {
    Consumed,
    Extracted,
    Recalled,
    LegacyCleared,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NativeQueueMark {
    pub kind: NativeQueueMarkKind,
    pub source_receipt_sha256: String,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RetirementState {
    Prepared,
    Uncertain,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NativeRetirementProjection {
    pub capture_sha256: String,
    pub proof_sha256: String,
    pub next_owner_id: String,
    pub state: RetirementState,
}
struct PendingRetirement {
    capture: NativeInventoryCapture,
    proof: NativeRetirementProjection,
}
pub fn native_capture_sha256(capture: &NativeInventoryCapture) -> Result<String, QueueError> {
    Ok(hash(
        b"pi-independent-native-queue-capture-v1\0",
        &[json(capture)?.as_bytes()],
    ))
}
pub fn native_extraction_sha256(receipt: &NativeExtractionReceipt) -> Result<String, QueueError> {
    Ok(hash(
        b"pi-independent-native-queue-extraction-v1\0",
        &[json(receipt)?.as_bytes()],
    ))
}
fn native_consumption_sha256(receipt: &NativeConsumptionReceipt) -> Result<String, QueueError> {
    Ok(hash(
        b"pi-independent-native-queue-consumption-v1\0",
        &[json(receipt)?.as_bytes()],
    ))
}
const MAX_SOURCE_REV: u64 = 9_007_199_254_740_991;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Entry {
    pub message_id: String,
    pub ticket_id: String,
    pub ticket_generation: u64,
    pub mode: Mode,
    pub original: Input,
    pub normalized: Option<Input>,
    pub phase: Phase,
    pub attempt_id: Option<String>,
    pub evidence_id: Option<String>,
    // Preserve exact legacy custody wire hashes when no proof is present.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub admission_proof_sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub native_queue_mark: Option<NativeQueueMark>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Command {
    Begin {
        message_id: String,
        ticket_id: String,
        mode: Mode,
        original: Input,
    },
    Enqueue {
        message_id: String,
        ticket_id: String,
        normalized: Input,
    },
    Recall {
        message_id: String,
        ticket_id: String,
    },
    Stop {},
    BeginHandoff {
        message_id: String,
        ticket_id: String,
        attempt_id: String,
    },
    BeginProvenHandoff {
        message_id: String,
        ticket_id: String,
        attempt_id: String,
        normalized_sha256: String,
    },
    ObserveProven {
        message_id: String,
        ticket_id: String,
        attempt_id: String,
        proof_sha256: String,
        evidence_id: String,
        observation: AdmissionObservation,
    },
    ReconcileProven {
        message_id: String,
        ticket_id: String,
        attempt_id: String,
        proof_sha256: String,
        evidence_id: String,
        observation: AdmissionObservation,
    },
    Observe {
        message_id: String,
        ticket_id: String,
        attempt_id: String,
        evidence_id: String,
        disposition: Disposition,
    },
    /// Explicit owner reconciliation of a persisted uncertain attempt.
    Reconcile {
        message_id: String,
        ticket_id: String,
        attempt_id: String,
        evidence_id: String,
        disposition: Disposition,
    },
    /// Explicit review after cancellation/recall/retirement; unknown inputs
    /// cannot be reviewed into automatic delivery without evidence.
    ReviewUnsent {
        message_id: String,
        ticket_id: String,
        new_ticket_id: String,
    },
    DiscardUnsent {
        message_id: String,
        ticket_id: String,
    },
    Retire {
        next_owner_id: String,
        custody_sha256: String,
    },
    ObserveNativeConsumed {
        receipt: NativeConsumptionReceipt,
    },
    ObserveNativeRemovals {
        receipt: NativeRemovalReceipt,
    },
    ObserveNativeRemovalLedger {
        ledger: NativeRemovalLedger,
    },
    ObserveNativeRemovalLedgerChunk {
        chunk: NativeRemovalLedgerChunk,
    },
    PrepareNativeRetirement {
        next_owner_id: String,
        capture: NativeInventoryCapture,
        capture_sha256: String,
    },
    MarkNativeRetirementUnknown {
        proof_sha256: String,
        evidence_id: String,
    },
    CompleteNativeRetirement {
        proof_sha256: String,
        extraction: NativeExtractionReceipt,
        extraction_sha256: String,
    },
    ReconcileNativeRetirement {
        proof_sha256: String,
        extraction: NativeExtractionReceipt,
        extraction_sha256: String,
    },
    ReviewExtracted {
        message_id: String,
        ticket_id: String,
        new_ticket_id: String,
    },
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Envelope {
    pub schema_version: u16,
    pub scope: Scope,
    pub owner_id: String,
    pub generation: u64,
    pub expected_revision: u64,
    pub request_id: String,
    pub command: Command,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Projection {
    pub schema_version: u16,
    pub scope: Scope,
    pub owner_id: String,
    pub generation: u64,
    pub revision: u64,
    pub head_sha256: String,
    pub custody_sha256: String,
    pub entries: Vec<Entry>,
    pub execution_authorized: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub native_retirement: Option<NativeRetirementProjection>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub native_removal_cursor: Option<NativeRemovalCursor>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Effect {
    Prepared,
    /// Accepted means insertion into the owned queue only, not model execution.
    Enqueued,
    Held {
        disposition: Disposition,
    },
    Stopped,
    HandoffPending,
    HandoffProven {
        proof: AdmissionProof,
    },
    ObservedProven {
        observation: AdmissionObservation,
        disposition: Disposition,
    },
    Observed {
        disposition: Disposition,
    },
    Reviewed,
    Discarded,
    Transferred,
    NativeConsumed {
        source_receipt_sha256: String,
    },
    NativeRemovalsObserved {
        source_receipt_sha256: String,
    },
    NativeRemovalLedgerObserved {
        source_receipt_sha256: String,
        cursor: NativeRemovalCursor,
    },
    NativeRetirementPrepared {
        proof: NativeRetirementProjection,
    },
    NativeRetirementUnknown {
        proof_sha256: String,
    },
    NativeInventoryTransferred {
        proof_sha256: String,
        extraction_sha256: String,
    },
    ExtractedReviewed,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Receipt {
    pub revision: u64,
    pub duplicate: bool,
    pub effect: Effect,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Event {
    revision: u64,
    envelope: Envelope,
    effect: Effect,
}

/// One serial domain owner. No external enqueue callbacks, active worker,
/// network, model or implicit dispatch. The SQLite fixture exercises this
/// reducer under BEGIN IMMEDIATE and only acknowledges after COMMIT.
pub struct QueueState {
    projection: Projection,
    requests: BTreeMap<String, Event>,
    tickets: BTreeSet<String>,
    attempts: BTreeSet<String>,
    admission_proofs: BTreeMap<String, AdmissionProof>,
    evidence: BTreeSet<String>,
    owners: BTreeSet<String>,
    native_source_owners: BTreeMap<String, String>,
    native_source_revisions: BTreeMap<String, u64>,
    native_source_ids: BTreeSet<String>,
    consumed_or_extracted_rows: BTreeSet<(String, String)>,
    pending_retirement: Option<PendingRetirement>,
}
fn json<T: Serialize>(value: &T) -> Result<String, QueueError> {
    canonical(value).map_err(|_| QueueError::Invalid)
}
fn custody(p: &Projection) -> Result<String, QueueError> {
    // All entries in stable original order, including accepted history. Exact
    // owner/gen/revision CAS prevents stale transfer with same visible digest.
    Ok(hash(
        b"pi-independent-queue-custody-v1\0",
        &[json(&p.entries)?.as_bytes()],
    ))
}
fn hold(e: &mut Entry) -> Option<Disposition> {
    match e.phase {
        Phase::Preparing | Phase::Queued => {
            e.phase = Phase::HeldUnsent;
            Some(Disposition::ConfirmedUnsent)
        }
        Phase::HandoffPending => {
            e.phase = Phase::HeldUncertain;
            Some(Disposition::Uncertain)
        }
        Phase::HeldUnsent => Some(Disposition::ConfirmedUnsent),
        Phase::HeldUncertain => Some(Disposition::Uncertain),
        Phase::Accepted | Phase::DiscardedUnsent | Phase::HeldExtracted => None,
    }
}
impl QueueState {
    pub fn new(scope: Scope, owner_id: String) -> Result<Self, QueueError> {
        if !valid_id(&scope.session_id) || !valid_id(&scope.incarnation_id) || !valid_id(&owner_id)
        {
            return Err(QueueError::Invalid);
        }
        let mut projection = Projection {
            schema_version: 1,
            head_sha256: hash(
                b"pi-independent-queue-genesis-v1\0",
                &[json(&scope)?.as_bytes(), owner_id.as_bytes()],
            ),
            scope,
            owner_id: owner_id.clone(),
            generation: 1,
            revision: 0,
            custody_sha256: String::new(),
            entries: Vec::new(),
            execution_authorized: false,
            native_retirement: None,
            native_removal_cursor: None,
        };
        projection.custody_sha256 = custody(&projection)?;
        Ok(Self {
            projection,
            requests: BTreeMap::new(),
            tickets: BTreeSet::new(),
            attempts: BTreeSet::new(),
            admission_proofs: BTreeMap::new(),
            evidence: BTreeSet::new(),
            owners: BTreeSet::from([owner_id]),
            native_source_owners: BTreeMap::new(),
            native_source_revisions: BTreeMap::new(),
            native_source_ids: BTreeSet::new(),
            consumed_or_extracted_rows: BTreeSet::new(),
            pending_retirement: None,
        })
    }
    pub fn projection(&self) -> Projection {
        self.projection.clone()
    }
    fn entry(&self, message_id: &str, ticket_id: &str) -> Result<usize, QueueError> {
        self.projection
            .entries
            .iter()
            .position(|e| e.message_id == message_id && e.ticket_id == ticket_id)
            .ok_or(QueueError::Missing)
    }
    fn source_scope_ok(&self, epoch: &str, owner: &str, revision: u64) -> bool {
        valid_id(epoch)
            && revision <= MAX_SOURCE_REV
            && self
                .native_source_owners
                .get(epoch)
                .is_none_or(|known| known == owner)
            && self
                .native_source_revisions
                .get(epoch)
                .is_none_or(|old| revision >= *old)
    }
    fn record_source(&mut self, epoch: &str, owner: &str, revision: u64, id: &str) {
        self.native_source_owners.insert(epoch.into(), owner.into());
        self.native_source_revisions.insert(epoch.into(), revision);
        self.native_source_ids.insert(id.into());
    }
    fn row_matches(
        &self,
        row: &NativeQueueRow,
        entry: &Entry,
        owner: &str,
    ) -> Result<(), QueueError> {
        if !valid_id(&row.queue_row_id)
            || entry.phase != Phase::Accepted
            || entry.native_queue_mark.is_some()
            || !matches!(entry.mode, Mode::Steer | Mode::FollowUp)
            || entry.mode != row.mode
            || entry.message_id != row.message_id
            || entry.ticket_id != row.ticket_id
            || entry.attempt_id.as_ref() != Some(&row.attempt_id)
            || entry.admission_proof_sha256.as_ref() != Some(&row.proof_sha256)
        {
            return Err(QueueError::Conflict);
        }
        let proof = self
            .admission_proofs
            .get(&row.attempt_id)
            .ok_or(QueueError::Conflict)?;
        let binding = &proof.binding;
        if proof.proof_sha256 != row.proof_sha256
            || binding.owner_id != owner
            || binding.scope != self.projection.scope
            || binding.message_id != entry.message_id
            || binding.ticket_id != entry.ticket_id
            || binding.attempt_id != row.attempt_id
            || binding.generation != entry.ticket_generation
            || binding.mode != entry.mode
            || binding.normalized_sha256 != row.normalized_sha256
            || normalized_sha256(entry.normalized.as_ref().ok_or(QueueError::Corrupt)?)?
                != row.normalized_sha256
        {
            return Err(QueueError::Conflict);
        }
        Ok(())
    }
    fn check_capture(&self, c: &NativeInventoryCapture) -> Result<(), QueueError> {
        let p = &self.projection;
        if c.schema_version != 1
            || c.scope != p.scope
            || c.owner_id != p.owner_id
            || c.generation != p.generation
            || c.durable_revision != p.revision
            || c.durable_head_sha256 != p.head_sha256
            || c.custody_sha256 != p.custody_sha256
        {
            return Err(QueueError::Conflict);
        }
        if !c.complete
            || !c.dispatch_fenced
            || !c.consumer_idle
            || c.opaque_count != 0
            || c.pending_blocker_count != 0
            || !valid_id(&c.capture_id)
            || self.native_source_ids.contains(&c.capture_id)
            || !self.source_scope_ok(&c.source_epoch, &c.owner_id, c.source_revision)
            || p.native_removal_cursor.as_ref().is_some_and(|cursor| {
                cursor.owner_id != c.owner_id
                    || cursor.source_epoch != c.source_epoch
                    || c.source_revision < cursor.observed_revision
            })
            || c.steering.len() + c.follow_up.len() > MAX_ITEMS
        {
            return Err(QueueError::Transition);
        }
        // Pending/unknown attempts could have escaped app custody. Absence
        // from even a complete source capture never proves they were consumed.
        if p.entries
            .iter()
            .any(|entry| matches!(entry.phase, Phase::HandoffPending | Phase::HeldUncertain))
        {
            return Err(QueueError::Transition);
        }
        let mut steering = c.steering.iter();
        let mut follow_up = c.follow_up.iter();
        let mut row_ids = BTreeSet::new();
        // Stable order within each SDK native queue (not a combined peek).
        for entry in &p.entries {
            if entry.phase != Phase::Accepted
                || entry
                    .native_queue_mark
                    .as_ref()
                    .is_some_and(|m| m.kind == NativeQueueMarkKind::Consumed)
            {
                continue;
            }
            let row = match entry.mode {
                Mode::Steer => steering.next(),
                Mode::FollowUp => follow_up.next(),
                _ => None,
            }
            .ok_or(QueueError::Conflict)?;
            self.row_matches(row, entry, &c.owner_id)?;
            if !row_ids.insert(&row.queue_row_id)
                || self
                    .consumed_or_extracted_rows
                    .contains(&(c.source_epoch.clone(), row.queue_row_id.clone()))
            {
                return Err(QueueError::Conflict);
            }
        }
        if steering.next().is_some() || follow_up.next().is_some() {
            return Err(QueueError::Conflict);
        }
        Ok(())
    }
    fn finish_native_retirement(
        &mut self,
        proof_sha256: &str,
        extraction: &NativeExtractionReceipt,
        extraction_sha256: &str,
        reconcile: bool,
    ) -> Result<Effect, QueueError> {
        let pending = self
            .pending_retirement
            .as_ref()
            .ok_or(QueueError::Transition)?;
        let proof = &pending.proof;
        let c = &pending.capture;
        if proof.proof_sha256 != proof_sha256
            || proof.state
                != (if reconcile {
                    RetirementState::Uncertain
                } else {
                    RetirementState::Prepared
                })
        {
            return Err(QueueError::Transition);
        }
        if extraction.schema_version != 1
            || extraction.scope != c.scope
            || extraction.owner_id != c.owner_id
            || extraction.generation != c.generation
            || extraction.source_epoch != c.source_epoch
            || extraction.capture_id != c.capture_id
            || extraction.capture_sha256 != proof.capture_sha256
            || extraction.previous_source_revision != c.source_revision
            || extraction.source_revision <= c.source_revision
            || !self.source_scope_ok(
                &extraction.source_epoch,
                &extraction.owner_id,
                extraction.source_revision,
            )
            || !valid_id(&extraction.receipt_id)
            || self.native_source_ids.contains(&extraction.receipt_id)
            || !extraction.complete
            || !extraction.dispatch_fenced
            || !extraction.consumer_idle
            || extraction.remaining_steering != 0
            || extraction.remaining_follow_up != 0
            || extraction.remaining_opaque != 0
            || extraction.remaining_pending_blockers != 0
            || extraction.steering != c.steering
            || extraction.follow_up != c.follow_up
            || native_extraction_sha256(extraction)? != extraction_sha256
        {
            return Err(QueueError::Conflict);
        }
        // Verify every extracted row against the still-fenced durable entries
        // before mutating any one; source receipt is not SDK authentication.
        let mut indices = Vec::new();
        for row in extraction.steering.iter().chain(&extraction.follow_up) {
            let index = self.entry(&row.message_id, &row.ticket_id)?;
            self.row_matches(row, &self.projection.entries[index], &c.owner_id)?;
            indices.push((index, row.queue_row_id.clone()));
        }
        let next_owner = proof.next_owner_id.clone();
        let proof_sha = proof.proof_sha256.clone();
        self.record_source(
            &extraction.source_epoch,
            &extraction.owner_id,
            extraction.source_revision,
            &extraction.receipt_id,
        );
        for (index, row_id) in indices {
            let entry = &mut self.projection.entries[index];
            entry.phase = Phase::HeldExtracted;
            entry.native_queue_mark = Some(NativeQueueMark {
                kind: NativeQueueMarkKind::Extracted,
                source_receipt_sha256: extraction_sha256.into(),
            });
            self.consumed_or_extracted_rows
                .insert((extraction.source_epoch.clone(), row_id));
        }
        self.owners.insert(next_owner.clone());
        self.projection.owner_id = next_owner;
        self.projection.native_removal_cursor = None;
        self.projection.generation += 1;
        for entry in &mut self.projection.entries {
            hold(entry);
        }
        self.pending_retirement = None;
        self.projection.native_retirement = None;
        Ok(Effect::NativeInventoryTransferred {
            proof_sha256: proof_sha,
            extraction_sha256: extraction_sha256.into(),
        })
    }
    /// Pure mutation admission; actual durable queue callers must use a single
    /// transaction/owner. On any rejection the original reducer is unchanged.
    fn validate_recall_proof(
        &self,
        receipt: &NativeRemovalReceipt,
        proof: &Option<NativeRecallProof>,
    ) -> Result<BTreeSet<String>, QueueError> {
        let recalls: Vec<_> = receipt
            .rows
            .iter()
            .filter(|r| r.disposition == NativeRemovalDisposition::Recalled)
            .collect();
        let mut recall_ids = BTreeSet::new();
        match (proof, recalls.is_empty()) {
            (None, true) => {}
            (Some(proof), false) => {
                if proof.previous_source_revision.checked_add(1) != Some(proof.source_revision)
                    || proof.source_revision != receipt.observed_revision
                    || proof
                        .selected_row_ids
                        .iter()
                        .map(String::as_str)
                        .ne(recalls.iter().map(|r| r.row.queue_row_id.as_str()))
                    || recalls.iter().any(|r| {
                        r.source_revision != proof.source_revision
                            || r.previous_source_revision != proof.previous_source_revision
                    })
                {
                    return Err(QueueError::Conflict);
                }
                for id in std::iter::once(&proof.capture_id)
                    .chain(std::iter::once(&proof.recall_id))
                    .chain(proof.review_id.iter())
                {
                    if !valid_id(id)
                        || !recall_ids.insert(id.clone())
                        || self.native_source_ids.contains(id)
                        || receipt.rows.iter().any(|r| r.receipt_id == *id)
                    {
                        return Err(QueueError::Conflict);
                    }
                }
            }
            _ => return Err(QueueError::Conflict),
        }
        Ok(recall_ids)
    }
    fn observe_native_removals(
        &mut self,
        e: &Envelope,
        receipt: &NativeRemovalReceipt,
    ) -> Result<String, QueueError> {
        if receipt.schema_version != 1
            || receipt.scope != e.scope
            || receipt.owner_id != e.owner_id
            || receipt.generation != e.generation
            || receipt.rows.is_empty()
            || receipt.rows.len() > 8
            || !self.source_scope_ok(
                &receipt.source_epoch,
                &receipt.owner_id,
                receipt.observed_revision,
            )
        {
            return Err(QueueError::Conflict);
        }
        // Validate every row before any mutation. Same revision denotes
        // one native batch, not duplicate events. Never infer absence.
        let mut ids = BTreeSet::new();
        let mut row_ids = BTreeSet::new();
        let mut indexes = BTreeSet::new();
        let mut last_revision = 0;
        let mut last_disposition = None;
        let previous_observed = self
            .native_source_revisions
            .get(&receipt.source_epoch)
            .copied();
        for removal in &receipt.rows {
            if !valid_id(&removal.receipt_id)
                || !ids.insert(&removal.receipt_id)
                || self.native_source_ids.contains(&removal.receipt_id)
                || !row_ids.insert(&removal.row.queue_row_id)
                || self.consumed_or_extracted_rows.contains(&(
                    receipt.source_epoch.clone(),
                    removal.row.queue_row_id.clone(),
                ))
                || removal.previous_source_revision.checked_add(1) != Some(removal.source_revision)
                || removal.source_revision > receipt.observed_revision
                || previous_observed.is_some_and(|p| removal.source_revision <= p)
                || removal.source_revision < last_revision
                || (removal.source_revision == last_revision
                    && last_disposition != Some(removal.disposition))
            {
                return Err(QueueError::Conflict);
            }
            let index = self.entry(&removal.row.message_id, &removal.row.ticket_id)?;
            if !indexes.insert(index) {
                return Err(QueueError::Conflict);
            }
            self.row_matches(&removal.row, &self.projection.entries[index], &e.owner_id)?;
            last_revision = removal.source_revision;
            last_disposition = Some(removal.disposition);
        }
        let source_receipt_sha256 = native_removal_sha256(receipt)?;
        for removal in &receipt.rows {
            let index = self.entry(&removal.row.message_id, &removal.row.ticket_id)?;
            self.record_source(
                &receipt.source_epoch,
                &receipt.owner_id,
                receipt.observed_revision,
                &removal.receipt_id,
            );
            self.consumed_or_extracted_rows.insert((
                receipt.source_epoch.clone(),
                removal.row.queue_row_id.clone(),
            ));
            let entry = &mut self.projection.entries[index];
            let kind = match removal.disposition {
                NativeRemovalDisposition::DequeuedForDelivery => NativeQueueMarkKind::Consumed,
                NativeRemovalDisposition::Recalled => {
                    entry.phase = Phase::HeldExtracted;
                    NativeQueueMarkKind::Recalled
                }
                NativeRemovalDisposition::LegacyCleared => {
                    entry.phase = Phase::HeldUncertain;
                    NativeQueueMarkKind::LegacyCleared
                }
            };
            entry.native_queue_mark = Some(NativeQueueMark {
                kind,
                source_receipt_sha256: source_receipt_sha256.clone(),
            });
        }
        Ok(source_receipt_sha256)
    }
    fn apply(&mut self, e: Envelope) -> Result<(Receipt, Option<Event>), QueueError> {
        if e.schema_version != 1
            || !valid_id(&e.request_id)
            || !valid_id(&e.owner_id)
            || json(&e)?.len() > MAX_PAYLOAD
        {
            return Err(QueueError::Invalid);
        }
        if e.scope != self.projection.scope {
            return Err(QueueError::WrongScope);
        }
        if let Some(prior) = self.requests.get(&e.request_id) {
            return if prior.envelope == e {
                Ok((
                    Receipt {
                        revision: prior.revision,
                        duplicate: true,
                        effect: prior.effect.clone(),
                    },
                    None,
                ))
            } else {
                Err(QueueError::RequestConflict)
            };
        }
        if e.owner_id != self.projection.owner_id || e.generation != self.projection.generation {
            return Err(QueueError::StaleOwner);
        }
        if e.expected_revision != self.projection.revision {
            return Err(QueueError::Conflict);
        }
        if self.projection.revision >= MAX_EVENTS {
            return Err(QueueError::Limit);
        }
        if self.pending_retirement.is_some()
            && !matches!(
                e.command,
                Command::MarkNativeRetirementUnknown { .. }
                    | Command::CompleteNativeRetirement { .. }
                    | Command::ReconcileNativeRetirement { .. }
            )
        {
            return Err(QueueError::Transition);
        }
        let effect = match &e.command {
            Command::Begin {
                message_id,
                ticket_id,
                mode,
                original,
            } => {
                if !valid_id(message_id) || !valid_id(ticket_id) || !original.valid() {
                    return Err(QueueError::Invalid);
                }
                if self.projection.entries.len() >= MAX_ITEMS {
                    return Err(QueueError::Limit);
                }
                if self
                    .projection
                    .entries
                    .iter()
                    .any(|x| x.message_id == *message_id)
                    || self.tickets.contains(ticket_id)
                {
                    return Err(QueueError::Transition);
                }
                self.tickets.insert(ticket_id.clone());
                self.projection.entries.push(Entry {
                    message_id: message_id.clone(),
                    ticket_id: ticket_id.clone(),
                    ticket_generation: e.generation,
                    mode: *mode,
                    original: original.clone(),
                    normalized: None,
                    phase: Phase::Preparing,
                    attempt_id: None,
                    evidence_id: None,
                    admission_proof_sha256: None,
                    native_queue_mark: None,
                });
                Effect::Prepared
            }
            Command::Enqueue {
                message_id,
                ticket_id,
                normalized,
            } => {
                if !normalized.valid() {
                    return Err(QueueError::Invalid);
                }
                let index = self.entry(message_id, ticket_id)?;
                let entry = &mut self.projection.entries[index];
                // Actual queue insertion linearization: generation and ticket
                // checked here, immediately before transition under the same lock.
                if entry.ticket_generation != e.generation || entry.phase != Phase::Preparing {
                    return Err(QueueError::Transition);
                }
                // Attachment IDs represent stable original bytes. A hook may
                // remove/add attachments, but must not silently reuse an ID for
                // different content/metadata.
                if normalized.attachments.iter().any(|a| {
                    entry
                        .original
                        .attachments
                        .iter()
                        .any(|b| a.id == b.id && a != b)
                }) {
                    return Err(QueueError::Invalid);
                }
                entry.normalized = Some(normalized.clone());
                entry.phase = Phase::Queued;
                Effect::Enqueued
            }
            Command::Recall {
                message_id,
                ticket_id,
            } => {
                let index = self.entry(message_id, ticket_id)?;
                let disposition =
                    hold(&mut self.projection.entries[index]).ok_or(QueueError::Transition)?;
                Effect::Held { disposition }
            }
            Command::Stop {} => {
                self.projection.generation += 1;
                for entry in &mut self.projection.entries {
                    hold(entry);
                }
                Effect::Stopped
            }
            Command::BeginHandoff {
                message_id,
                ticket_id,
                attempt_id,
            }
            | Command::BeginProvenHandoff {
                message_id,
                ticket_id,
                attempt_id,
                ..
            } => {
                if !valid_id(attempt_id) || self.attempts.contains(attempt_id) {
                    return Err(QueueError::Invalid);
                }
                let index = self.entry(message_id, ticket_id)?;
                // FIFO: don't skip prior unresolved custody/held rows.
                if self.projection.entries[..index]
                    .iter()
                    .any(|x| !matches!(x.phase, Phase::Accepted | Phase::DiscardedUnsent))
                {
                    return Err(QueueError::Transition);
                }
                let entry = &mut self.projection.entries[index];
                if entry.phase != Phase::Queued
                    || entry.ticket_generation != e.generation
                    || entry.normalized.is_none()
                {
                    return Err(QueueError::Transition);
                }
                let proof = if let Command::BeginProvenHandoff {
                    normalized_sha256: expected,
                    ..
                } = &e.command
                {
                    let normalized = entry.normalized.as_ref().ok_or(QueueError::Transition)?;
                    let actual = normalized_sha256(normalized)?;
                    if expected != &actual {
                        return Err(QueueError::Conflict);
                    }
                    Some(AdmissionProof::new(AdmissionBinding {
                        schema_version: 1,
                        scope: e.scope.clone(),
                        owner_id: e.owner_id.clone(),
                        generation: e.generation,
                        revision: e.expected_revision + 1,
                        previous_head_sha256: self.projection.head_sha256.clone(),
                        request_id: e.request_id.clone(),
                        message_id: message_id.clone(),
                        ticket_id: ticket_id.clone(),
                        attempt_id: attempt_id.clone(),
                        mode: entry.mode,
                        normalized_sha256: actual,
                    })?)
                } else {
                    None
                };
                self.attempts.insert(attempt_id.clone());
                entry.attempt_id = Some(attempt_id.clone());
                entry.phase = Phase::HandoffPending;
                if let Some(proof) = proof {
                    entry.admission_proof_sha256 = Some(proof.proof_sha256.clone());
                    self.admission_proofs
                        .insert(attempt_id.clone(), proof.clone());
                    Effect::HandoffProven { proof }
                } else {
                    Effect::HandoffPending
                }
            }
            Command::Observe {
                message_id,
                ticket_id,
                attempt_id,
                evidence_id,
                disposition,
            }
            | Command::Reconcile {
                message_id,
                ticket_id,
                attempt_id,
                evidence_id,
                disposition,
            } => {
                let reconcile = matches!(e.command, Command::Reconcile { .. });
                if !valid_id(evidence_id) || self.evidence.contains(evidence_id) {
                    return Err(QueueError::Invalid);
                }
                let index = self.entry(message_id, ticket_id)?;
                let entry = &mut self.projection.entries[index];
                let phase_allowed = if reconcile {
                    matches!(entry.phase, Phase::HandoffPending | Phase::HeldUncertain)
                } else {
                    entry.phase == Phase::HandoffPending && entry.ticket_generation == e.generation
                };
                if !phase_allowed
                    || entry.attempt_id.as_ref() != Some(attempt_id)
                    || entry.admission_proof_sha256.is_some()
                {
                    return Err(QueueError::Transition);
                }
                // Explicit trusted observation, never derived from timeout,
                // local promise rejection, or absence of queue content.
                entry.phase = match disposition {
                    Disposition::Accepted => Phase::Accepted,
                    Disposition::ConfirmedUnsent => Phase::HeldUnsent,
                    Disposition::Uncertain => Phase::HeldUncertain,
                };
                entry.evidence_id = Some(evidence_id.clone());
                self.evidence.insert(evidence_id.clone());
                Effect::Observed {
                    disposition: *disposition,
                }
            }
            Command::ObserveProven {
                message_id,
                ticket_id,
                attempt_id,
                proof_sha256,
                evidence_id,
                observation,
            }
            | Command::ReconcileProven {
                message_id,
                ticket_id,
                attempt_id,
                proof_sha256,
                evidence_id,
                observation,
            } => {
                let reconcile = matches!(e.command, Command::ReconcileProven { .. });
                if !valid_id(evidence_id)
                    || self.evidence.contains(evidence_id)
                    || !digest(proof_sha256)
                {
                    return Err(QueueError::Invalid);
                }
                let index = self.entry(message_id, ticket_id)?;
                let entry = &mut self.projection.entries[index];
                let phase_allowed = if reconcile {
                    matches!(entry.phase, Phase::HandoffPending | Phase::HeldUncertain)
                } else {
                    entry.phase == Phase::HandoffPending && entry.ticket_generation == e.generation
                };
                if !phase_allowed
                    || entry.native_queue_mark.is_some()
                    || entry.attempt_id.as_ref() != Some(attempt_id)
                    || entry.admission_proof_sha256.as_ref() != Some(proof_sha256)
                {
                    return Err(QueueError::Transition);
                }
                let proof = self
                    .admission_proofs
                    .get(attempt_id)
                    .ok_or(QueueError::Corrupt)?;
                let binding = &proof.binding;
                let normalized = entry.normalized.as_ref().ok_or(QueueError::Corrupt)?;
                if proof.proof_sha256 != *proof_sha256
                    || binding.scope != e.scope
                    || binding.message_id != *message_id
                    || binding.ticket_id != *ticket_id
                    || binding.attempt_id != *attempt_id
                    || binding.generation != entry.ticket_generation
                    || binding.mode != entry.mode
                    || binding.normalized_sha256 != normalized_sha256(normalized)?
                {
                    return Err(QueueError::Corrupt);
                }
                // Automatic observation requires exact original live owner.
                // Only an explicit reconciliation may bring an older proof
                // to the current owner; neither path verifies SDK authenticity.
                if !reconcile
                    && (binding.owner_id != e.owner_id || binding.generation != e.generation)
                {
                    return Err(QueueError::StaleOwner);
                }
                let disposition = observation.disposition();
                entry.phase = match disposition {
                    Disposition::Accepted => Phase::Accepted,
                    Disposition::ConfirmedUnsent => Phase::HeldUnsent,
                    Disposition::Uncertain => Phase::HeldUncertain,
                };
                entry.evidence_id = Some(evidence_id.clone());
                self.evidence.insert(evidence_id.clone());
                Effect::ObservedProven {
                    observation: *observation,
                    disposition,
                }
            }
            Command::ReviewUnsent {
                message_id,
                ticket_id,
                new_ticket_id,
            } => {
                if !valid_id(new_ticket_id) || self.tickets.contains(new_ticket_id) {
                    return Err(QueueError::Invalid);
                }
                let index = self.entry(message_id, ticket_id)?;
                let entry = &mut self.projection.entries[index];
                if entry.phase != Phase::HeldUnsent {
                    return Err(QueueError::Transition);
                }
                self.tickets.insert(new_ticket_id.clone());
                entry.ticket_id = new_ticket_id.clone();
                entry.ticket_generation = e.generation;
                entry.attempt_id = None;
                entry.evidence_id = None;
                entry.admission_proof_sha256 = None;
                entry.native_queue_mark = None;
                entry.phase = if entry.normalized.is_some() {
                    Phase::Queued
                } else {
                    Phase::Preparing
                };
                Effect::Reviewed
            }
            Command::DiscardUnsent {
                message_id,
                ticket_id,
            } => {
                let index = self.entry(message_id, ticket_id)?;
                let entry = &mut self.projection.entries[index];
                if entry.phase != Phase::HeldUnsent {
                    return Err(QueueError::Transition);
                }
                entry.phase = Phase::DiscardedUnsent;
                Effect::Discarded
            }
            Command::ObserveNativeRemovals { receipt } => {
                if self.projection.native_removal_cursor.is_some() {
                    return Err(QueueError::Conflict);
                }
                Effect::NativeRemovalsObserved {
                    source_receipt_sha256: self.observe_native_removals(&e, receipt)?,
                }
            }
            Command::ObserveNativeRemovalLedger { ledger } => {
                let p = &self.projection;
                if ledger.schema_version != 1
                    || ledger.scope != p.scope
                    || ledger.owner_id != p.owner_id
                    || ledger.generation != p.generation
                    || ledger.previous_cursor != p.native_removal_cursor
                    || ledger.rows.is_empty()
                    || ledger.rows.len() > 8
                    || !self.source_scope_ok(
                        &ledger.source_epoch,
                        &ledger.owner_id,
                        ledger.observed_revision,
                    )
                {
                    return Err(QueueError::Conflict);
                }
                let prefix_count = if let Some(cursor) = &p.native_removal_cursor {
                    if cursor.algorithm.is_some()
                        || cursor.owner_id != ledger.owner_id
                        || cursor.source_epoch != ledger.source_epoch
                        || cursor.count >= ledger.rows.len()
                        || cursor.observed_revision >= ledger.observed_revision
                        || native_removal_prefix_sha256(ledger, cursor.count)?
                            != cursor.prefix_sha256
                    {
                        return Err(QueueError::Conflict);
                    }
                    cursor.count
                } else {
                    // v1 observations cannot be invented as authenticated cursor history.
                    if self
                        .native_source_owners
                        .values()
                        .any(|owner| owner == &ledger.owner_id)
                    {
                        return Err(QueueError::Conflict);
                    }
                    0
                };
                if ledger
                    .rows
                    .iter()
                    .any(|item| item.timestamp > MAX_SOURCE_REV)
                {
                    return Err(QueueError::Conflict);
                }
                let cursor = NativeRemovalCursor {
                    owner_id: ledger.owner_id.clone(),
                    source_epoch: ledger.source_epoch.clone(),
                    observed_revision: ledger.observed_revision,
                    count: ledger.rows.len(),
                    prefix_sha256: native_removal_prefix_sha256(ledger, ledger.rows.len())?,
                    algorithm: None,
                };
                let receipt = NativeRemovalReceipt {
                    schema_version: ledger.schema_version,
                    scope: ledger.scope.clone(),
                    owner_id: ledger.owner_id.clone(),
                    generation: ledger.generation,
                    source_epoch: ledger.source_epoch.clone(),
                    observed_revision: ledger.observed_revision,
                    rows: ledger.rows[prefix_count..]
                        .iter()
                        .map(|item| item.removal.clone())
                        .collect(),
                };
                let recall_ids = self.validate_recall_proof(&receipt, &ledger.recall_proof)?;
                let source_receipt_sha256 = self.observe_native_removals(&e, &receipt)?;
                self.native_source_ids.extend(recall_ids);
                self.projection.native_removal_cursor = Some(cursor.clone());
                Effect::NativeRemovalLedgerObserved {
                    source_receipt_sha256,
                    cursor,
                }
            }
            Command::ObserveNativeRemovalLedgerChunk { chunk } => {
                let p = &self.projection;
                if chunk.schema_version != 1
                    || chunk.scope != p.scope
                    || chunk.owner_id != p.owner_id
                    || chunk.generation != p.generation
                    || chunk.previous_cursor != p.native_removal_cursor
                    || chunk.rows.is_empty()
                    || chunk.rows.len() > 8
                    || !self.source_scope_ok(
                        &chunk.source_epoch,
                        &chunk.owner_id,
                        chunk.observed_revision,
                    )
                    || chunk
                        .rows
                        .iter()
                        .any(|item| item.timestamp > MAX_SOURCE_REV)
                {
                    return Err(QueueError::Conflict);
                }
                let seed = rolling_seed(&chunk.scope, &chunk.owner_id, &chunk.source_epoch)?;
                let (count, prefix) = match &p.native_removal_cursor {
                    Some(cursor) => {
                        if cursor.owner_id != chunk.owner_id
                            || cursor.source_epoch != chunk.source_epoch
                            || cursor.observed_revision >= chunk.observed_revision
                        {
                            return Err(QueueError::Conflict);
                        }
                        match cursor.algorithm {
                            Some(NativeRemovalAlgorithm::RollingSha256V1) => {
                                if chunk.legacy_prefix.is_some() {
                                    return Err(QueueError::Conflict);
                                }
                                (cursor.count, cursor.prefix_sha256.clone())
                            }
                            None => {
                                // Explicit old-prefix witness, exact historical cursor hash.
                                let witness =
                                    chunk.legacy_prefix.as_ref().ok_or(QueueError::Conflict)?;
                                if witness.len() != cursor.count
                                    || witness.len() > 8
                                    || witness.is_empty()
                                {
                                    return Err(QueueError::Conflict);
                                }
                                let legacy = NativeRemovalLedger {
                                    schema_version: 1,
                                    scope: chunk.scope.clone(),
                                    owner_id: chunk.owner_id.clone(),
                                    generation: chunk.generation,
                                    source_epoch: chunk.source_epoch.clone(),
                                    observed_revision: cursor.observed_revision,
                                    previous_cursor: None,
                                    rows: witness.clone(),
                                    recall_proof: None,
                                };
                                if native_removal_prefix_sha256(&legacy, witness.len())?
                                    != cursor.prefix_sha256
                                {
                                    return Err(QueueError::Conflict);
                                }
                                (cursor.count, rolling_append(seed, witness)?)
                            }
                        }
                    }
                    None => {
                        if chunk.legacy_prefix.is_some()
                            || self
                                .native_source_owners
                                .values()
                                .any(|owner| owner == &chunk.owner_id)
                        {
                            return Err(QueueError::Conflict);
                        }
                        (0, seed)
                    }
                };
                let count = count
                    .checked_add(chunk.rows.len())
                    .filter(|n| *n <= MAX_ROLLING_SOURCE_ROWS)
                    .ok_or(QueueError::Limit)?;
                let cursor = NativeRemovalCursor {
                    owner_id: chunk.owner_id.clone(),
                    source_epoch: chunk.source_epoch.clone(),
                    observed_revision: chunk.observed_revision,
                    count,
                    prefix_sha256: rolling_append(prefix, &chunk.rows)?,
                    algorithm: Some(NativeRemovalAlgorithm::RollingSha256V1),
                };
                let receipt = NativeRemovalReceipt {
                    schema_version: chunk.schema_version,
                    scope: chunk.scope.clone(),
                    owner_id: chunk.owner_id.clone(),
                    generation: chunk.generation,
                    source_epoch: chunk.source_epoch.clone(),
                    observed_revision: chunk.observed_revision,
                    rows: chunk.rows.iter().map(|item| item.removal.clone()).collect(),
                };
                let recall_ids = self.validate_recall_proof(&receipt, &chunk.recall_proof)?;
                let source_receipt_sha256 = self.observe_native_removals(&e, &receipt)?;
                self.native_source_ids.extend(recall_ids);
                self.projection.native_removal_cursor = Some(cursor.clone());
                Effect::NativeRemovalLedgerObserved {
                    source_receipt_sha256,
                    cursor,
                }
            }
            Command::ObserveNativeConsumed { receipt } => {
                if self.projection.native_removal_cursor.is_some()
                    || receipt.schema_version != 1
                    || receipt.scope != e.scope
                    || receipt.owner_id != e.owner_id
                    || receipt.generation != e.generation
                    || !valid_id(&receipt.evidence_id)
                    || self.native_source_ids.contains(&receipt.evidence_id)
                    || !self.source_scope_ok(
                        &receipt.source_epoch,
                        &receipt.owner_id,
                        receipt.source_revision,
                    )
                    || self
                        .native_source_revisions
                        .get(&receipt.source_epoch)
                        .is_some_and(|old| receipt.source_revision <= *old)
                    || self.consumed_or_extracted_rows.contains(&(
                        receipt.source_epoch.clone(),
                        receipt.row.queue_row_id.clone(),
                    ))
                {
                    return Err(QueueError::Conflict);
                }
                let index = self.entry(&receipt.row.message_id, &receipt.row.ticket_id)?;
                self.row_matches(&receipt.row, &self.projection.entries[index], &e.owner_id)?;
                let source_receipt_sha256 = native_consumption_sha256(receipt)?;
                self.record_source(
                    &receipt.source_epoch,
                    &receipt.owner_id,
                    receipt.source_revision,
                    &receipt.evidence_id,
                );
                self.consumed_or_extracted_rows.insert((
                    receipt.source_epoch.clone(),
                    receipt.row.queue_row_id.clone(),
                ));
                self.projection.entries[index].native_queue_mark = Some(NativeQueueMark {
                    kind: NativeQueueMarkKind::Consumed,
                    source_receipt_sha256: source_receipt_sha256.clone(),
                });
                Effect::NativeConsumed {
                    source_receipt_sha256,
                }
            }
            Command::PrepareNativeRetirement {
                next_owner_id,
                capture,
                capture_sha256,
            } => {
                if !valid_id(next_owner_id) || self.owners.contains(next_owner_id) {
                    return Err(QueueError::Invalid);
                }
                self.check_capture(capture)?;
                if native_capture_sha256(capture)? != *capture_sha256 {
                    return Err(QueueError::Conflict);
                }
                // Fixed ordered binding to this exact durable request, capture,
                // next owner, and prior head (already included in capture).
                let proof_sha256 = hash(
                    b"pi-independent-native-queue-retirement-v1\0",
                    &[json(&(capture_sha256, &e.request_id, next_owner_id))?.as_bytes()],
                );
                let proof = NativeRetirementProjection {
                    capture_sha256: capture_sha256.clone(),
                    proof_sha256,
                    next_owner_id: next_owner_id.clone(),
                    state: RetirementState::Prepared,
                };
                self.record_source(
                    &capture.source_epoch,
                    &capture.owner_id,
                    capture.source_revision,
                    &capture.capture_id,
                );
                self.pending_retirement = Some(PendingRetirement {
                    capture: capture.clone(),
                    proof: proof.clone(),
                });
                self.projection.native_retirement = Some(proof.clone());
                Effect::NativeRetirementPrepared { proof }
            }
            Command::MarkNativeRetirementUnknown {
                proof_sha256,
                evidence_id,
            } => {
                if !valid_id(evidence_id) || self.native_source_ids.contains(evidence_id) {
                    return Err(QueueError::Invalid);
                }
                let pending = self
                    .pending_retirement
                    .as_mut()
                    .ok_or(QueueError::Transition)?;
                if pending.proof.proof_sha256 != *proof_sha256
                    || pending.proof.state != RetirementState::Prepared
                {
                    return Err(QueueError::Transition);
                }
                pending.proof.state = RetirementState::Uncertain;
                self.projection.native_retirement = Some(pending.proof.clone());
                self.native_source_ids.insert(evidence_id.clone());
                Effect::NativeRetirementUnknown {
                    proof_sha256: proof_sha256.clone(),
                }
            }
            Command::CompleteNativeRetirement {
                proof_sha256,
                extraction,
                extraction_sha256,
            }
            | Command::ReconcileNativeRetirement {
                proof_sha256,
                extraction,
                extraction_sha256,
            } => self.finish_native_retirement(
                proof_sha256,
                extraction,
                extraction_sha256,
                matches!(e.command, Command::ReconcileNativeRetirement { .. }),
            )?,
            Command::ReviewExtracted {
                message_id,
                ticket_id,
                new_ticket_id,
            } => {
                if !valid_id(new_ticket_id) || self.tickets.contains(new_ticket_id) {
                    return Err(QueueError::Invalid);
                }
                let index = self.entry(message_id, ticket_id)?;
                let entry = &mut self.projection.entries[index];
                if entry.phase != Phase::HeldExtracted
                    || !matches!(
                        entry.native_queue_mark.as_ref().map(|m| m.kind),
                        Some(NativeQueueMarkKind::Extracted | NativeQueueMarkKind::Recalled)
                    )
                    || entry.normalized.is_none()
                {
                    return Err(QueueError::Transition);
                }
                self.tickets.insert(new_ticket_id.clone());
                entry.ticket_id = new_ticket_id.clone();
                entry.ticket_generation = e.generation;
                entry.attempt_id = None;
                entry.evidence_id = None;
                entry.admission_proof_sha256 = None;
                entry.native_queue_mark = None;
                entry.phase = Phase::Queued;
                Effect::ExtractedReviewed
            }
            Command::Retire {
                next_owner_id,
                custody_sha256,
            } => {
                if !valid_id(next_owner_id) || self.owners.contains(next_owner_id) {
                    return Err(QueueError::Invalid);
                }
                if custody_sha256 != &self.projection.custody_sha256 {
                    return Err(QueueError::Conflict);
                }
                self.owners.insert(next_owner_id.clone());
                self.projection.owner_id = next_owner_id.clone();
                self.projection.native_removal_cursor = None;
                self.projection.generation += 1;
                for entry in &mut self.projection.entries {
                    hold(entry);
                }
                Effect::Transferred
            }
        };
        let revision = self.projection.revision + 1;
        let event = Event {
            revision,
            envelope: e,
            effect: effect.clone(),
        };
        self.projection.revision = revision;
        self.projection.head_sha256 = hash(
            b"pi-independent-queue-event-v1\0",
            &[
                self.projection.head_sha256.as_bytes(),
                json(&event)?.as_bytes(),
            ],
        );
        self.projection.custody_sha256 = custody(&self.projection)?;
        self.requests
            .insert(event.envelope.request_id.clone(), event.clone());
        Ok((
            Receipt {
                revision,
                duplicate: false,
                effect,
            },
            Some(event),
        ))
    }
}
/// Strict typed request parsing, independent of app/SDK input normalization.
pub fn decode(raw: &str) -> Result<Envelope, QueueError> {
    if raw.len() > MAX_PAYLOAD {
        return Err(QueueError::Limit);
    }
    serde_json::from_str(raw).map_err(|_| QueueError::Invalid)
}

#[cfg(unix)]
mod persisted {
    use super::*;
    use crate::journal::{connect, metadata, same_identity, Scratch};
    use rusqlite::{params, Connection, Transaction, TransactionBehavior};
    use std::{
        fs::{Metadata, OpenOptions},
        os::unix::fs::OpenOptionsExt,
        path::PathBuf,
    };
    const APP: i64 = 0x50535131;
    const GEN:&str="CREATE TABLE queue_genesis (singleton INTEGER PRIMARY KEY CHECK(singleton=1), scope TEXT NOT NULL, initial_owner TEXT NOT NULL, revision INTEGER NOT NULL, head TEXT NOT NULL) STRICT";
    const EVT:&str="CREATE TABLE queue_events (revision INTEGER PRIMARY KEY CHECK(revision>0), request_id TEXT NOT NULL UNIQUE, payload TEXT NOT NULL, head TEXT NOT NULL) STRICT";
    fn sql<T>(r: rusqlite::Result<T>) -> Result<T, QueueError> {
        r.map_err(|_| QueueError::Unavailable)
    }
    fn format(tx: &Transaction<'_>) -> Result<(), QueueError> {
        let app: i64 = sql(tx.pragma_query_value(None, "application_id", |r| r.get(0)))?;
        let version: i64 = sql(tx.pragma_query_value(None, "user_version", |r| r.get(0)))?;
        let sync: i64 = sql(tx.pragma_query_value(None, "synchronous", |r| r.get(0)))?;
        let mode: String = sql(tx.pragma_query_value(None, "journal_mode", |r| r.get(0)))?;
        let pages: i64 = sql(tx.pragma_query_value(None, "page_count", |r| r.get(0)))?;
        let size: i64 = sql(tx.pragma_query_value(None, "page_size", |r| r.get(0)))?;
        if app != APP
            || version != 1
            || sync != 2
            || mode != "delete"
            || pages < 1
            || size < 1
            || pages.checked_mul(size).is_none_or(|n| n > 16 * 1024 * 1024)
        {
            return Err(QueueError::Corrupt);
        }
        let mut q=sql(tx.prepare("SELECT type,name,tbl_name,CASE WHEN length(CAST(sql AS BLOB))<=4096 THEN sql END,sql IS NULL FROM sqlite_schema ORDER BY name LIMIT 4"))?;
        let rows = sql(q.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, Option<String>>(3)?,
                r.get::<_, bool>(4)?,
            ))
        }))?;
        let mut count = 0;
        for r in rows {
            let (kind, name, table, ddl, null) = sql(r)?;
            match (
                kind.as_str(),
                name.as_str(),
                table.as_str(),
                ddl.as_deref(),
                null,
            ) {
                ("table", "queue_genesis", "queue_genesis", Some(GEN), false)
                | ("table", "queue_events", "queue_events", Some(EVT), false)
                | ("index", "sqlite_autoindex_queue_events_1", "queue_events", None, true) => {}
                _ => return Err(QueueError::Corrupt),
            }
            count += 1;
        }
        if count != 3 {
            return Err(QueueError::Corrupt);
        }
        Ok(())
    }
    /// The exact canonical bytes of each already verified event, bounded by
    /// MAX_LOG and MAX_EVENTS. Kept only in this private writer's memory.
    /// Every new transaction scans and compares every SQLite row. No header,
    /// data_version, mtime, claimed digest, or disk checkpoint is trusted.
    #[derive(PartialEq, Eq)]
    struct VerifiedRow {
        revision: i64,
        request_id: String,
        payload: String,
        head: String,
    }
    struct VerifiedReplay {
        state: QueueState,
        rows: Vec<VerifiedRow>,
        bytes: usize,
    }
    fn replay_verified(
        tx: &Transaction<'_>,
        scope: &Scope,
        initial_owner: &str,
        cached: Option<VerifiedReplay>,
    ) -> Result<VerifiedReplay, QueueError> {
        format(tx)?;
        let mut stmt=sql(tx.prepare("SELECT singleton,CASE WHEN length(CAST(scope AS BLOB))<=1024 THEN scope END,CASE WHEN length(CAST(initial_owner AS BLOB))<=128 THEN initial_owner END,revision,CASE WHEN length(head)=64 THEN head END FROM queue_genesis LIMIT 2"))?;
        let mut rows = sql(stmt.query([]))?;
        let row = sql(rows.next())?.ok_or(QueueError::Corrupt)?;
        let singleton: i64 = sql(row.get(0))?;
        let stored_scope: Option<String> = sql(row.get(1))?;
        let owner: Option<String> = sql(row.get(2))?;
        let revision: i64 = sql(row.get(3))?;
        let head: Option<String> = sql(row.get(4))?;
        if singleton != 1
            || revision < 0
            || revision > MAX_EVENTS as i64
            || sql(rows.next())?.is_some()
        {
            return Err(QueueError::Corrupt);
        }
        if stored_scope.as_deref() != Some(&json(scope)?) || owner.as_deref() != Some(initial_owner)
        {
            return Err(QueueError::WrongScope);
        }
        let mut verified = match cached {
            Some(cache) => {
                if cache.state.projection.scope != *scope
                    || cache.state.projection.revision as usize != cache.rows.len()
                    || cache.rows.len() > MAX_EVENTS as usize
                    || cache.bytes > MAX_LOG
                    || revision < cache.rows.len() as i64
                {
                    return Err(QueueError::Corrupt);
                }
                cache
            }
            None => VerifiedReplay {
                state: QueueState::new(scope.clone(), initial_owner.into())?,
                rows: Vec::new(),
                bytes: 0,
            },
        };
        let prefix_count = verified.rows.len();
        let mut q=sql(tx.prepare("SELECT revision,CASE WHEN length(request_id)<=128 THEN request_id END,CASE WHEN length(CAST(payload AS BLOB))<=?1 THEN payload END,CASE WHEN length(head)=64 THEN head END FROM queue_events ORDER BY revision LIMIT ?2"))?;
        let mut rows = sql(q.query(params![MAX_PAYLOAD as i64 + 1024, MAX_EVENTS as i64 + 1]))?;
        let mut bytes = 0usize;
        let mut seen = 0usize;
        while let Some(r) = sql(rows.next())? {
            let raw = VerifiedRow {
                revision: sql(r.get(0))?,
                request_id: sql(r.get::<_, Option<String>>(1))?.ok_or(QueueError::Corrupt)?,
                payload: sql(r.get::<_, Option<String>>(2))?.ok_or(QueueError::Corrupt)?,
                head: sql(r.get::<_, Option<String>>(3))?.ok_or(QueueError::Corrupt)?,
            };
            bytes = bytes
                .checked_add(raw.payload.len())
                .filter(|n| *n <= MAX_LOG)
                .ok_or(QueueError::Corrupt)?;
            if raw.revision != (seen + 1) as i64 || seen >= MAX_EVENTS as usize {
                return Err(QueueError::Corrupt);
            }
            if seen < prefix_count {
                // Exact byte equality against a previously fully reduced event
                // (including stored hash), not a shortcut based on metadata.
                if raw != verified.rows[seen] {
                    return Err(QueueError::Corrupt);
                }
                seen += 1;
                continue;
            }
            let event: Event =
                serde_json::from_str(&raw.payload).map_err(|_| QueueError::Corrupt)?;
            if json(&event)? != raw.payload
                || raw.request_id != event.envelope.request_id
                || raw.revision != event.revision as i64
                || event.revision != verified.state.projection.revision + 1
            {
                return Err(QueueError::Corrupt);
            }
            let (_, actual) = verified
                .state
                .apply(event.envelope.clone())
                .map_err(|_| QueueError::Corrupt)?;
            if actual.as_ref() != Some(&event) || raw.head != verified.state.projection.head_sha256
            {
                return Err(QueueError::Corrupt);
            }
            verified.rows.push(raw);
            seen += 1;
        }
        if seen != verified.rows.len()
            || revision != verified.state.projection.revision as i64
            || head.as_deref() != Some(&verified.state.projection.head_sha256)
        {
            return Err(QueueError::Corrupt);
        }
        verified.bytes = bytes;
        Ok(verified)
    }
    fn replay(
        tx: &Transaction<'_>,
        scope: &Scope,
        initial_owner: &str,
    ) -> Result<(QueueState, usize), QueueError> {
        let verified = replay_verified(tx, scope, initial_owner, None)?;
        Ok((verified.state, verified.bytes))
    }
    struct Store {
        connection: Option<Connection>,
        scope: Scope,
        initial_owner: String,
        path: PathBuf,
        original: Metadata,
        verified: Option<VerifiedReplay>,
        #[cfg(test)]
        reuse_verified: bool,
    }
    impl Store {
        fn create(scratch: &Scratch, scope: Scope, owner: String) -> Result<Self, QueueError> {
            let path = scratch.path();
            let state = QueueState::new(scope.clone(), owner.clone())?;
            let reserved = OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&path)
                .map_err(|_| QueueError::Unavailable)?;
            let original = reserved.metadata().map_err(|_| QueueError::Unavailable)?;
            same_identity(&path, &original).map_err(|_| QueueError::Unavailable)?;
            let mut conn = connect(&path).map_err(|_| QueueError::Unavailable)?;
            let tx = sql(conn.transaction_with_behavior(TransactionBehavior::Immediate))?;
            sql(tx.pragma_update(None, "application_id", APP))?;
            sql(tx.pragma_update(None, "user_version", 1))?;
            sql(tx.execute_batch(&format!("{GEN};{EVT};")))?;
            sql(tx.execute(
                "INSERT INTO queue_genesis VALUES(1,?1,?2,0,?3)",
                params![json(&scope)?, owner, state.projection.head_sha256],
            ))?;
            tx.commit().map_err(|_| QueueError::Unknown)?;
            let mut store = Self {
                connection: Some(conn),
                scope,
                initial_owner: owner,
                path,
                original,
                verified: None,
                #[cfg(test)]
                reuse_verified: true,
            };
            store.inspect()?;
            Ok(store)
        }
        fn reopen(scratch: &Scratch, scope: Scope, owner: String) -> Result<Self, QueueError> {
            let path = scratch.path();
            let original = metadata(&path).map_err(|_| QueueError::Unavailable)?;
            let conn = connect(&path).map_err(|_| QueueError::Unavailable)?;
            same_identity(&path, &original).map_err(|_| QueueError::Unavailable)?;
            let mut store = Self {
                connection: Some(conn),
                scope,
                initial_owner: owner,
                path,
                original,
                verified: None,
                #[cfg(test)]
                reuse_verified: true,
            };
            store.inspect()?;
            Ok(store)
        }
        fn checked<T>(
            &mut self,
            behavior: TransactionBehavior,
            work: impl FnOnce(&Transaction<'_>, &Scope, &str) -> Result<T, QueueError>,
        ) -> Result<T, QueueError> {
            if same_identity(&self.path, &self.original).is_err() {
                self.connection.take();
                return Err(QueueError::Unknown);
            }
            let conn = self.connection.as_mut().ok_or(QueueError::Unknown)?;
            let result = if !conn.is_autocommit() {
                Err(QueueError::Unknown)
            } else {
                match conn.transaction_with_behavior(behavior) {
                    Ok(tx) => match work(&tx, &self.scope, &self.initial_owner) {
                        Ok(value) => tx.commit().map(|_| value).map_err(|_| QueueError::Unknown),
                        Err(error) => match tx.finish() {
                            Ok(()) => Err(error),
                            Err(_) => Err(QueueError::Unknown),
                        },
                    },
                    Err(_) => Err(QueueError::Unavailable),
                }
            };
            if !conn.is_autocommit()
                || result.as_ref().err() == Some(&QueueError::Unknown)
                || same_identity(&self.path, &self.original).is_err()
            {
                self.connection.take();
                return Err(QueueError::Unknown);
            }
            if result.as_ref().err() == Some(&QueueError::Corrupt) {
                self.connection.take();
            }
            result
        }
        fn remember(&mut self, verified: VerifiedReplay) {
            #[cfg(test)]
            if !self.reuse_verified {
                return;
            }
            self.verified = Some(verified);
        }
        fn inspect(&mut self) -> Result<Projection, QueueError> {
            let cached = self.verified.take();
            let verified = self.checked(TransactionBehavior::Deferred, |tx, scope, owner| {
                replay_verified(tx, scope, owner, cached)
            })?;
            let projection = verified.state.projection();
            self.remember(verified);
            Ok(projection)
        }
        fn apply(&mut self, e: Envelope) -> Result<Receipt, QueueError> {
            self.apply_with_projection(e).map(|(receipt, _)| receipt)
        }
        fn apply_with_projection(
            &mut self,
            e: Envelope,
        ) -> Result<(Receipt, Projection), QueueError> {
            if json(&e)?.len() > MAX_PAYLOAD {
                return Err(QueueError::Limit);
            }
            let cached = self.verified.take();
            let (receipt,verified)=self.checked(TransactionBehavior::Immediate,|tx,scope,owner|{
                let mut verified=replay_verified(tx,scope,owner,cached)?;
                let (receipt,event)=verified.state.apply(e)?;
                if let Some(event)=event{
                    let payload=json(&event)?;
                    let bytes=verified.bytes.checked_add(payload.len()).filter(|n|*n<=MAX_LOG).ok_or(QueueError::Limit)?;
                    if payload.len()>MAX_PAYLOAD+1024 {return Err(QueueError::Limit);}
                    let row=VerifiedRow {revision:event.revision as i64,request_id:event.envelope.request_id,payload,head:verified.state.projection.head_sha256.clone()};
                    if sql(tx.execute("INSERT INTO queue_events VALUES(?1,?2,?3,?4)",params![row.revision,row.request_id,row.payload,row.head]))?!=1{return Err(QueueError::Corrupt);}
                    if sql(tx.execute("UPDATE queue_genesis SET revision=?1,head=?2 WHERE singleton=1 AND revision=?3",params![row.revision,row.head,row.revision-1]))?!=1{return Err(QueueError::Corrupt);}
                    verified.rows.push(row);
                    verified.bytes=bytes;
                }
                Ok((receipt,verified))
            })?;
            // A successful receipt and projection share the committing
            // transaction's linearization point. checked() has committed,
            // confirmed autocommit, and revalidated the exact inode. On
            // failure the taken cache is dropped; never publish it.
            let projection = verified.state.projection();
            self.remember(verified);
            Ok((receipt, projection))
        }
    }
    // The transport owns an exact generated DB inode throughout its lifetime.
    // Stopped/faulted inspection is genuinely read-only, not a hidden writer.
    #[cfg(target_os = "linux")]
    fn inspect_readonly(scratch: &Scratch, original: &Metadata) -> Result<Projection, QueueError> {
        use rusqlite::OpenFlags;
        let path = scratch.path();
        same_identity(&path, original).map_err(|_| QueueError::Unknown)?;
        let mut conn = sql(Connection::open_with_flags(
            &path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NOFOLLOW,
        ))?;
        sql(conn.busy_timeout(std::time::Duration::from_secs(2)))?;
        sql(conn.pragma_update(None, "trusted_schema", false))?;
        // Connection-local durability setting; cannot modify read-only DB.
        sql(conn.pragma_update(None, "synchronous", "FULL"))?;
        same_identity(&path, original).map_err(|_| QueueError::Unknown)?;
        let tx = sql(conn.transaction_with_behavior(TransactionBehavior::Deferred))?;
        let result = replay(&tx, &scope(), "fixture-owner-1").map(|(state, _)| state.projection);
        tx.finish().map_err(|_| QueueError::Unknown)?;
        same_identity(&path, original).map_err(|_| QueueError::Unknown)?;
        result
    }

    #[cfg(target_os = "linux")]
    fn is_fixture_id(value: &str) -> bool {
        valid_id(value) && value.starts_with("fixture-") && value.len() > 8
    }

    #[cfg(target_os = "linux")]
    fn message_number(value: &str) -> Option<u8> {
        let raw = value.strip_prefix("fixture-message-")?;
        let number = raw.parse::<u8>().ok()?;
        (number >= 1 && number as usize <= MAX_ROLLING_SOURCE_ROWS && raw == number.to_string())
            .then_some(number)
    }

    #[cfg(target_os = "linux")]
    fn transport_input(n: u8, normalized: bool) -> Input {
        // Valid fixed 1x1 RGB PNG, generated with stdlib zlib and CRC.
        // No external file/asset/user content. Matches the app test's
        // message-owned attachment ID convention (messageId:index).
        let bytes = vec![
            137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1,
            8, 2, 0, 0, 0, 144, 119, 83, 222, 0, 0, 0, 12, 73, 68, 65, 84, 120, 156, 99, 96, 104,
            248, 15, 0, 2, 3, 1, 128, 36, 97, 245, 151, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96,
            130,
        ];
        let text = if normalized {
            format!("fixture input {n} normalized")
        } else {
            format!("fixture input {n}")
        };
        Input {
            text_sha256: hash(b"", &[text.as_bytes()]),
            text,
            attachments: vec![Attachment {
                id: format!("fixture-message-{n}:0"),
                media_type: "image/png".into(),
                sha256: hash(b"", &[&bytes]),
                byte_length: bytes.len(),
                bytes,
            }],
        }
    }

    #[cfg(target_os = "linux")]
    fn fixed_envelope(e: &Envelope) -> Result<(), QueueError> {
        if e.scope != scope() || !is_fixture_id(&e.owner_id) || !is_fixture_id(&e.request_id) {
            return Err(QueueError::WrongScope);
        }
        let message_and_ticket = |message: &str, ticket: &str| {
            message_number(message).is_some() && is_fixture_id(ticket)
        };
        let row_valid = |row: &NativeQueueRow| {
            message_and_ticket(&row.message_id, &row.ticket_id)
                && is_fixture_id(&row.queue_row_id)
                && is_fixture_id(&row.attempt_id)
                && digest(&row.proof_sha256)
                && digest(&row.normalized_sha256)
        };
        let valid = match &e.command {
            Command::Begin {
                message_id,
                ticket_id,
                original,
                ..
            } => {
                message_and_ticket(message_id, ticket_id)
                    && message_number(message_id)
                        .is_some_and(|n| transport_input(n, false) == *original)
            }
            Command::Enqueue {
                message_id,
                ticket_id,
                normalized,
            } => {
                message_and_ticket(message_id, ticket_id)
                    && message_number(message_id)
                        .is_some_and(|n| transport_input(n, true) == *normalized)
            }
            Command::Recall {
                message_id,
                ticket_id,
            }
            | Command::DiscardUnsent {
                message_id,
                ticket_id,
            } => message_and_ticket(message_id, ticket_id),
            Command::BeginHandoff {
                message_id,
                ticket_id,
                attempt_id,
            } => message_and_ticket(message_id, ticket_id) && is_fixture_id(attempt_id),
            Command::BeginProvenHandoff {
                message_id,
                ticket_id,
                attempt_id,
                normalized_sha256,
            } => {
                message_and_ticket(message_id, ticket_id)
                    && is_fixture_id(attempt_id)
                    && digest(normalized_sha256)
            }
            Command::ObserveProven {
                message_id,
                ticket_id,
                attempt_id,
                proof_sha256,
                evidence_id,
                ..
            }
            | Command::ReconcileProven {
                message_id,
                ticket_id,
                attempt_id,
                proof_sha256,
                evidence_id,
                ..
            } => {
                message_and_ticket(message_id, ticket_id)
                    && is_fixture_id(attempt_id)
                    && digest(proof_sha256)
                    && is_fixture_id(evidence_id)
            }
            Command::Observe {
                message_id,
                ticket_id,
                attempt_id,
                evidence_id,
                ..
            }
            | Command::Reconcile {
                message_id,
                ticket_id,
                attempt_id,
                evidence_id,
                ..
            } => {
                message_and_ticket(message_id, ticket_id)
                    && is_fixture_id(attempt_id)
                    && is_fixture_id(evidence_id)
            }
            Command::ReviewUnsent {
                message_id,
                ticket_id,
                new_ticket_id,
            } => message_and_ticket(message_id, ticket_id) && is_fixture_id(new_ticket_id),
            Command::Retire {
                next_owner_id,
                custody_sha256,
            } => is_fixture_id(next_owner_id) && digest(custody_sha256),
            Command::ObserveNativeRemovalLedger { ledger } => {
                is_fixture_id(&ledger.owner_id)
                    && is_fixture_id(&ledger.source_epoch)
                    && ledger.previous_cursor.as_ref().is_none_or(|c| {
                        is_fixture_id(&c.owner_id)
                            && is_fixture_id(&c.source_epoch)
                            && digest(&c.prefix_sha256)
                    })
                    && ledger.recall_proof.as_ref().is_none_or(|p| {
                        is_fixture_id(&p.capture_id)
                            && is_fixture_id(&p.recall_id)
                            && p.review_id.as_ref().is_none_or(|id| is_fixture_id(id))
                            && p.selected_row_ids.iter().all(|id| is_fixture_id(id))
                    })
                    && ledger.rows.len() <= 8
                    && ledger.rows.iter().all(|item| {
                        is_fixture_id(&item.removal.receipt_id) && row_valid(&item.removal.row)
                    })
            }
            Command::ObserveNativeRemovalLedgerChunk { chunk } => {
                is_fixture_id(&chunk.owner_id)
                    && is_fixture_id(&chunk.source_epoch)
                    && chunk.previous_cursor.as_ref().is_none_or(|c| {
                        is_fixture_id(&c.owner_id)
                            && is_fixture_id(&c.source_epoch)
                            && digest(&c.prefix_sha256)
                    })
                    && chunk.recall_proof.as_ref().is_none_or(|p| {
                        is_fixture_id(&p.capture_id)
                            && is_fixture_id(&p.recall_id)
                            && p.review_id.as_ref().is_none_or(|id| is_fixture_id(id))
                            && p.selected_row_ids.iter().all(|id| is_fixture_id(id))
                    })
                    && chunk.legacy_prefix.as_ref().is_none_or(|rows| {
                        rows.len() <= 8
                            && rows.iter().all(|item| {
                                is_fixture_id(&item.removal.receipt_id)
                                    && row_valid(&item.removal.row)
                            })
                    })
                    && chunk.rows.len() <= 8
                    && chunk.rows.iter().all(|item| {
                        is_fixture_id(&item.removal.receipt_id) && row_valid(&item.removal.row)
                    })
            }
            Command::ObserveNativeRemovals { receipt } => {
                is_fixture_id(&receipt.owner_id)
                    && is_fixture_id(&receipt.source_epoch)
                    && receipt.rows.len() <= 8
                    && receipt
                        .rows
                        .iter()
                        .all(|r| is_fixture_id(&r.receipt_id) && row_valid(&r.row))
            }
            Command::ObserveNativeConsumed { receipt } => {
                is_fixture_id(&receipt.owner_id)
                    && is_fixture_id(&receipt.source_epoch)
                    && is_fixture_id(&receipt.evidence_id)
                    && row_valid(&receipt.row)
            }
            Command::PrepareNativeRetirement {
                next_owner_id,
                capture,
                capture_sha256,
            } => {
                is_fixture_id(next_owner_id)
                    && is_fixture_id(&capture.owner_id)
                    && is_fixture_id(&capture.source_epoch)
                    && is_fixture_id(&capture.capture_id)
                    && digest(capture_sha256)
                    && capture
                        .steering
                        .iter()
                        .chain(&capture.follow_up)
                        .all(row_valid)
            }
            Command::MarkNativeRetirementUnknown {
                proof_sha256,
                evidence_id,
            } => digest(proof_sha256) && is_fixture_id(evidence_id),
            Command::CompleteNativeRetirement {
                proof_sha256,
                extraction,
                extraction_sha256,
            }
            | Command::ReconcileNativeRetirement {
                proof_sha256,
                extraction,
                extraction_sha256,
            } => {
                digest(proof_sha256)
                    && digest(extraction_sha256)
                    && is_fixture_id(&extraction.owner_id)
                    && is_fixture_id(&extraction.source_epoch)
                    && is_fixture_id(&extraction.capture_id)
                    && is_fixture_id(&extraction.receipt_id)
                    && extraction
                        .steering
                        .iter()
                        .chain(&extraction.follow_up)
                        .all(row_valid)
            }
            Command::ReviewExtracted {
                message_id,
                ticket_id,
                new_ticket_id,
            } => message_and_ticket(message_id, ticket_id) && is_fixture_id(new_ticket_id),
            Command::Stop {} => true,
        };
        if !valid {
            return Err(QueueError::Invalid);
        }
        Ok(())
    }

    /// Exclusive fixed queue rehearsal owner, no path/source input, independent
    /// scratch from lifecycle transport. Only fixture data/identities accepted.
    #[cfg(target_os = "linux")]
    pub(crate) struct SyntheticQueueSession {
        scratch: Option<Scratch>,
        store: Option<Store>,
        original: Option<Metadata>,
        phase: &'static str,
    }
    #[cfg(target_os = "linux")]
    impl SyntheticQueueSession {
        pub(crate) fn new() -> Self {
            Self {
                scratch: None,
                store: None,
                original: None,
                phase: "fresh",
            }
        }
        pub(crate) fn phase(&self) -> &'static str {
            self.phase
        }
        fn fault(&mut self) {
            self.store.take();
            self.phase = "faulted";
        }
        pub(crate) fn open(&mut self) -> Result<Projection, QueueError> {
            if self.phase != "fresh" {
                return Err(QueueError::Transition);
            }
            self.scratch = Some(Scratch::create().map_err(|_| QueueError::Unavailable)?);
            let result = Store::create(
                self.scratch.as_ref().ok_or(QueueError::Unknown)?,
                scope(),
                "fixture-owner-1".into(),
            );
            match result {
                Ok(mut store) => {
                    self.original = Some(store.original.clone());
                    match store.inspect() {
                        Ok(p) => {
                            self.store = Some(store);
                            self.phase = "open";
                            Ok(p)
                        }
                        Err(_) => {
                            drop(store);
                            self.fault();
                            Err(QueueError::Unknown)
                        }
                    }
                }
                Err(error) => {
                    self.fault();
                    Err(error)
                }
            }
        }
        pub(crate) fn apply(&mut self, e: Envelope) -> Result<(Receipt, Projection), QueueError> {
            if self.phase != "open" {
                return Err(QueueError::Transition);
            }
            fixed_envelope(&e)?;
            match self
                .store
                .as_mut()
                .ok_or(QueueError::Unknown)?
                .apply_with_projection(e)
            {
                Ok(result) => Ok(result),
                Err(error @ QueueError::Unknown) | Err(error @ QueueError::Corrupt) => {
                    self.fault();
                    Err(error)
                }
                Err(error) => Err(error),
            }
        }
        pub(crate) fn inspect(&mut self) -> Result<Projection, QueueError> {
            match self.phase {
                "open" => match self.store.as_mut().ok_or(QueueError::Unknown)?.inspect() {
                    Ok(p) => Ok(p),
                    Err(error @ QueueError::Unknown) | Err(error @ QueueError::Corrupt) => {
                        self.fault();
                        Err(error)
                    }
                    Err(error) => Err(error),
                },
                "stopped" | "faulted" => inspect_readonly(
                    self.scratch.as_ref().ok_or(QueueError::Unavailable)?,
                    self.original.as_ref().ok_or(QueueError::Unavailable)?,
                ),
                _ => Err(QueueError::Transition),
            }
        }
        /// Pause the database writer only; does not enqueue/stop/revoke an
        /// actual SDK or acknowledge an in-flight message effect.
        pub(crate) fn stop(&mut self) -> Result<Projection, QueueError> {
            if self.phase != "open" {
                return Err(QueueError::Transition);
            }
            let p = self.inspect()?;
            self.store.take();
            self.phase = "stopped";
            Ok(p)
        }
        pub(crate) fn resume(
            &mut self,
            revision: u64,
            head: &str,
            custody: &str,
        ) -> Result<Projection, QueueError> {
            if !matches!(self.phase, "stopped" | "faulted") {
                return Err(QueueError::Transition);
            }
            if revision > MAX_EVENTS || !digest(head) || !digest(custody) {
                return Err(QueueError::Invalid);
            }
            let before = self.inspect()?;
            if before.revision != revision
                || before.head_sha256 != head
                || before.custody_sha256 != custody
            {
                return Err(QueueError::Conflict);
            }
            let scratch = self.scratch.as_ref().ok_or(QueueError::Unavailable)?;
            let original = self.original.as_ref().ok_or(QueueError::Unavailable)?;
            same_identity(&scratch.path(), original).map_err(|_| QueueError::Unknown)?;
            let mut store = Store::reopen(scratch, scope(), "fixture-owner-1".into())?;
            same_identity(&scratch.path(), original).map_err(|_| QueueError::Unknown)?;
            let after = store.inspect()?;
            if after != before {
                return Err(QueueError::Conflict);
            }
            self.store = Some(store);
            self.phase = "open";
            Ok(after)
        }
        pub(crate) fn shutdown(&mut self) -> Result<(), QueueError> {
            self.store.take();
            if let Some(scratch) = self.scratch.as_mut() {
                if scratch.cleanup().is_err() {
                    self.phase = "faulted";
                    return Err(QueueError::Unknown);
                }
            }
            self.phase = "closed";
            Ok(())
        }
    }
    #[cfg(target_os = "linux")]
    impl Drop for SyntheticQueueSession {
        fn drop(&mut self) {
            let _ = self.shutdown();
        }
    }

    fn scope() -> Scope {
        Scope {
            session_id: "fixture-session".into(),
            incarnation_id: "fixture-incarnation".into(),
        }
    }
    fn input(n: u8) -> Input {
        let bytes = vec![n, 0, 1, 255];
        let text = format!("fixture input {n}");
        Input {
            text_sha256: hash(b"", &[text.as_bytes()]),
            text,
            attachments: vec![Attachment {
                id: format!("fixture-attachment-{n}"),
                media_type: "image/png".into(),
                sha256: hash(b"", &[&bytes]),
                byte_length: bytes.len(),
                bytes,
            }],
        }
    }
    fn envelope(p: &Projection, request: &str, command: Command) -> Envelope {
        Envelope {
            schema_version: 1,
            scope: p.scope.clone(),
            owner_id: p.owner_id.clone(),
            generation: p.generation,
            expected_revision: p.revision,
            request_id: request.into(),
            command,
        }
    }
    fn begin(n: u8) -> Command {
        Command::Begin {
            message_id: format!("fixture-message-{n}"),
            ticket_id: format!("fixture-ticket-{n}"),
            mode: Mode::Steer,
            original: input(n),
        }
    }
    fn enqueue(n: u8) -> Command {
        let mut normalized = input(n);
        normalized.text.push_str(" normalized");
        normalized.text_sha256 = hash(b"", &[normalized.text.as_bytes()]);
        Command::Enqueue {
            message_id: format!("fixture-message-{n}"),
            ticket_id: format!("fixture-ticket-{n}"),
            normalized,
        }
    }
    fn apply(store: &mut Store, id: &str, command: Command) -> Result<Receipt, QueueError> {
        let p = store.inspect()?;
        store.apply(envelope(&p, id, command))
    }
    pub(super) fn fixture() -> Result<Projection, QueueError> {
        let mut scratch = Scratch::create().map_err(|_| QueueError::Unavailable)?;
        let result = (|| {
            let owner = "fixture-owner-1".to_string();
            let mut store = Store::create(&scratch, scope(), owner.clone())?;
            apply(&mut store, "begin-one", begin(1))?;
            apply(&mut store, "enqueue-one", enqueue(1))?;
            apply(&mut store, "begin-two", begin(2))?;
            apply(
                &mut store,
                "start-handoff",
                Command::BeginHandoff {
                    message_id: "fixture-message-1".into(),
                    ticket_id: "fixture-ticket-1".into(),
                    attempt_id: "fixture-attempt-1".into(),
                },
            )?;
            let before = store.inspect()?;
            let late = envelope(&before, "late-enqueue", enqueue(2));
            apply(
                &mut store,
                "retire",
                Command::Retire {
                    next_owner_id: "fixture-owner-2".into(),
                    custody_sha256: before.custody_sha256,
                },
            )?;
            if store.apply(late) != Err(QueueError::StaleOwner) {
                return Err(QueueError::Corrupt);
            }
            let final_state = store.inspect()?;
            drop(store);
            let mut reopened = Store::reopen(&scratch, scope(), owner)?;
            if reopened.inspect()? != final_state {
                return Err(QueueError::Corrupt);
            }
            drop(reopened);
            Ok(final_state)
        })();
        scratch.cleanup().map_err(|_| QueueError::Unavailable)?;
        result
    }
    #[cfg(test)]
    mod tests {
        use super::*;
        #[test]
        fn verified_prefix_checks_every_raw_row_even_with_unchanged_genesis_head() {
            for kind in ["request", "payload", "head", "truncate", "genesis"] {
                let scratch = Scratch::create().unwrap();
                let mut store = Store::create(&scratch, scope(), "owner1".into()).unwrap();
                let initial = store.inspect().unwrap();
                let (_, p) = store
                    .apply_with_projection(envelope(&initial, "begin1", begin(1)))
                    .unwrap();
                let (_, p) = store
                    .apply_with_projection(envelope(&p, "enqueue1", enqueue(1)))
                    .unwrap();
                assert_eq!(store.verified.as_ref().unwrap().rows.len(), 2);
                assert_eq!(store.inspect().unwrap(), p);
                // A separate connection mutates owned fixture data only.
                let foreign = connect(&scratch.path()).unwrap();
                match kind {
                    "request" => {
                        foreign
                            .execute(
                                "UPDATE queue_events SET request_id='other' WHERE revision=1",
                                [],
                            )
                            .unwrap();
                    }
                    "payload" => {
                        foreign.execute("UPDATE queue_events SET payload=replace(payload,'begin1','beginX') WHERE revision=1",[]).unwrap();
                    }
                    "head" => {
                        foreign
                            .execute(
                                "UPDATE queue_events SET head=?1 WHERE revision=1",
                                params!["0".repeat(64)],
                            )
                            .unwrap();
                    }
                    "truncate" => {
                        foreign
                            .execute("DELETE FROM queue_events WHERE revision=1", [])
                            .unwrap();
                    }
                    "genesis" => {
                        foreign
                            .execute("UPDATE queue_genesis SET revision=1", [])
                            .unwrap();
                    }
                    _ => unreachable!(),
                }
                drop(foreign);
                assert_eq!(
                    store.apply_with_projection(envelope(&p, "stop", Command::Stop {})),
                    Err(QueueError::Corrupt),
                    "{kind}"
                );
                assert!(store.verified.is_none());
                assert!(store.connection.is_none());
                assert!(matches!(
                    Store::reopen(&scratch, scope(), "owner1".into()),
                    Err(QueueError::Corrupt)
                ));
            }
        }
        #[test]
        fn verified_prefix_external_valid_suffix_and_full_reopen_are_byte_identical() {
            let scratch = Scratch::create().unwrap();
            let mut a = Store::create(&scratch, scope(), "owner1".into()).unwrap();
            let p = a.inspect().unwrap();
            let (_, p) = a
                .apply_with_projection(envelope(&p, "begin1", begin(1)))
                .unwrap();
            let mut b = Store::reopen(&scratch, scope(), "owner1".into()).unwrap();
            let (_, latest) = b
                .apply_with_projection(envelope(&p, "enqueue1", enqueue(1)))
                .unwrap();
            // a still holds exactly one verified event; current transaction
            // must scan and reduce the other connection's valid appended suffix.
            assert_eq!(a.verified.as_ref().unwrap().rows.len(), 1);
            assert_eq!(json(&a.inspect().unwrap()).unwrap(), json(&latest).unwrap());
            assert_eq!(a.verified.as_ref().unwrap().rows.len(), 2);
            let rejected = a.apply_with_projection(envelope(&p, "stale", Command::Stop {}));
            assert!(rejected.is_err());
            assert!(a.verified.is_none());
            assert_eq!(a.inspect().unwrap(), latest);
            let request = envelope(&latest, "stop", Command::Stop {});
            let (receipt, committed) = a.apply_with_projection(request.clone()).unwrap();
            assert!(!receipt.duplicate);
            assert_eq!(receipt.revision, committed.revision);
            assert!(a.apply_with_projection(request).unwrap().0.duplicate);
            drop(a);
            drop(b);
            let mut reopened = Store::reopen(&scratch, scope(), "owner1".into()).unwrap();
            assert_eq!(
                json(&reopened.inspect().unwrap()).unwrap(),
                json(&committed).unwrap()
            );
        }

        // Deliberately ignored benchmark: the exact same binary, journal,
        // durability and deterministic synthetic commands across all modes.
        // Run with --ignored --nocapture; not part of standard CI.
        #[test]
        #[ignore = "synthetic SQLite comparative benchmark; run explicitly"]
        #[cfg(target_os = "linux")]
        fn benchmark_verified_replay_rolling_workload() {
            use std::time::Instant;
            fn run(n: u8, mode: &str) -> String {
                let scratch = Scratch::create().unwrap();
                let mut store = Store::create(&scratch, scope(), "fixture-owner-1".into()).unwrap();
                store.reuse_verified = mode == "verified_once";
                store.verified = None;
                let mut p = store.inspect().unwrap();
                let mut timings = Vec::new();
                let start = Instant::now();
                let mut seq = 0u32;
                fn apply_bench(
                    store: &mut Store,
                    p: &mut Projection,
                    mode: &str,
                    seq: &mut u32,
                    timings: &mut Vec<u128>,
                    command: Command,
                ) -> Effect {
                    *seq += 1;
                    let e = envelope(p, &format!("fixture-bench-{seq}"), command);
                    let t = Instant::now();
                    let (r, committed) = store.apply_with_projection(e).unwrap();
                    let read = if mode == "full_twice" {
                        Some(store.inspect().unwrap())
                    } else {
                        None
                    };
                    timings.push(t.elapsed().as_micros());
                    if let Some(read) = read {
                        assert_eq!(read, committed);
                    }
                    *p = committed;
                    r.effect
                }
                let mut rows = Vec::new();
                for i in 1..=n {
                    let message_id = format!("fixture-message-{i}");
                    let ticket_id = format!("fixture-ticket-{i}");
                    let attempt_id = format!("fixture-attempt-{i}");
                    let original = transport_input(i, false);
                    let normalized = transport_input(i, true);
                    let normalized_sha256 = normalized_sha256(&normalized).unwrap();
                    apply_bench(
                        &mut store,
                        &mut p,
                        mode,
                        &mut seq,
                        &mut timings,
                        Command::Begin {
                            message_id: message_id.clone(),
                            ticket_id: ticket_id.clone(),
                            mode: Mode::Steer,
                            original,
                        },
                    );
                    apply_bench(
                        &mut store,
                        &mut p,
                        mode,
                        &mut seq,
                        &mut timings,
                        Command::Enqueue {
                            message_id: message_id.clone(),
                            ticket_id: ticket_id.clone(),
                            normalized,
                        },
                    );
                    let Effect::HandoffProven { proof } = apply_bench(
                        &mut store,
                        &mut p,
                        mode,
                        &mut seq,
                        &mut timings,
                        Command::BeginProvenHandoff {
                            message_id: message_id.clone(),
                            ticket_id: ticket_id.clone(),
                            attempt_id: attempt_id.clone(),
                            normalized_sha256: normalized_sha256.clone(),
                        },
                    ) else {
                        panic!()
                    };
                    let proof_sha256 = proof.proof_sha256;
                    apply_bench(
                        &mut store,
                        &mut p,
                        mode,
                        &mut seq,
                        &mut timings,
                        Command::ObserveProven {
                            message_id: message_id.clone(),
                            ticket_id: ticket_id.clone(),
                            attempt_id: attempt_id.clone(),
                            proof_sha256: proof_sha256.clone(),
                            evidence_id: format!("fixture-bench-ack-{i}"),
                            observation: AdmissionObservation::Queued,
                        },
                    );
                    rows.push(NativeQueueRow {
                        queue_row_id: format!("fixture-bench-row-{i}"),
                        message_id,
                        ticket_id,
                        attempt_id,
                        proof_sha256,
                        mode: Mode::Steer,
                        normalized_sha256,
                    });
                }
                for (batch, group) in rows.chunks(8).enumerate() {
                    let source_revision = (batch + 1) as u64;
                    let chunk = NativeRemovalLedgerChunk {
                        schema_version: 1,
                        scope: p.scope.clone(),
                        owner_id: p.owner_id.clone(),
                        generation: p.generation,
                        source_epoch: "fixture-bench-epoch".into(),
                        observed_revision: source_revision,
                        previous_cursor: p.native_removal_cursor.clone(),
                        legacy_prefix: None,
                        rows: group
                            .iter()
                            .enumerate()
                            .map(|(j, row)| NativeRemovalLedgerItem {
                                removal: NativeRemovalRow {
                                    receipt_id: format!("fixture-bench-remove-{batch}-{j}"),
                                    previous_source_revision: source_revision - 1,
                                    source_revision,
                                    disposition: NativeRemovalDisposition::DequeuedForDelivery,
                                    row: row.clone(),
                                },
                                timestamp: source_revision,
                            })
                            .collect(),
                        recall_proof: None,
                    };
                    apply_bench(
                        &mut store,
                        &mut p,
                        mode,
                        &mut seq,
                        &mut timings,
                        Command::ObserveNativeRemovalLedgerChunk { chunk },
                    );
                }
                let total_ms = start.elapsed().as_millis();
                timings.sort_unstable();
                let percentile = |p: usize| timings[(timings.len() * p).div_ceil(100) - 1];
                let db_bytes = std::fs::metadata(scratch.path()).unwrap().len();
                println!("BENCH mode={mode} rows={n} tx={} total_ms={total_ms} p50_us={} p95_us={} p99_us={} db_bytes={db_bytes}",timings.len(),percentile(50),percentile(95),percentile(99));
                let expected = json(&p).unwrap();
                drop(store);
                let mut reopened =
                    Store::reopen(&scratch, scope(), "fixture-owner-1".into()).unwrap();
                assert_eq!(json(&reopened.inspect().unwrap()).unwrap(), expected);
                expected
            }
            for (n, modes) in [
                (16, ["full_twice", "verified_once", "full_once"]),
                (32, ["verified_once", "full_once", "full_twice"]),
            ] {
                let mut reference = None;
                for mode in modes {
                    let actual = run(n, mode);
                    if let Some(old) = &reference {
                        assert_eq!(&actual, old);
                    } else {
                        reference = Some(actual);
                    }
                }
            }
        }
        #[test]
        fn real_durable_transfer_fences_old_tickets_preserves_exact_bytes() {
            let p = fixture().unwrap();
            assert_eq!(p.owner_id, "fixture-owner-2");
            assert_eq!(p.generation, 2);
            assert_eq!(p.revision, 5);
            assert_eq!(p.entries[0].phase, Phase::HeldUncertain);
            assert_eq!(p.entries[1].phase, Phase::HeldUnsent);
            assert_eq!(p.entries[0].original, input(1));
            assert_eq!(
                p.entries[0].normalized.as_ref().unwrap().attachments,
                input(1).attachments
            );
            assert_eq!(p.entries[1].original, input(2));
            assert!(!p.execution_authorized);
        }
        #[test]
        fn recall_individual_keeps_unrelated_and_stop_fences_late_normalization() {
            let scratch = Scratch::create().unwrap();
            let mut store = Store::create(&scratch, scope(), "owner1".into()).unwrap();
            apply(&mut store, "begin1", begin(1)).unwrap();
            apply(&mut store, "begin2", begin(2)).unwrap();
            apply(
                &mut store,
                "recall1",
                Command::Recall {
                    message_id: "fixture-message-1".into(),
                    ticket_id: "fixture-ticket-1".into(),
                },
            )
            .unwrap();
            assert_eq!(
                apply(&mut store, "bad-late", enqueue(1)),
                Err(QueueError::Transition)
            );
            assert_eq!(
                apply(&mut store, "enqueue2", enqueue(2)).unwrap().effect,
                Effect::Enqueued
            );
            let before = store.inspect().unwrap();
            assert_eq!(before.entries[0].phase, Phase::HeldUnsent);
            assert_eq!(before.entries[1].phase, Phase::Queued);
            apply(&mut store, "stop", Command::Stop {}).unwrap();
            assert_eq!(
                store.apply(envelope(&before, "stale", enqueue(2))),
                Err(QueueError::StaleOwner)
            );
            let after = store.inspect().unwrap();
            assert_eq!(after.entries[1].phase, Phase::HeldUnsent);
            assert_eq!(after.entries[1].normalized, before.entries[1].normalized);
        }
        #[test]
        fn exact_cas_two_real_connections_enqueue_vs_stop() {
            let scratch = Scratch::create().unwrap();
            let mut store = Store::create(&scratch, scope(), "owner1".into()).unwrap();
            apply(&mut store, "begin1", begin(1)).unwrap();
            let p = store.inspect().unwrap();
            let mut second = Store::reopen(&scratch, scope(), "owner1".into()).unwrap();
            let gate = std::sync::Arc::new(std::sync::Barrier::new(2));
            let gate2 = gate.clone();
            let stop = envelope(&p, "stop", Command::Stop {});
            let enqueue = envelope(&p, "enqueue", enqueue(1));
            let handle = std::thread::spawn(move || {
                gate2.wait();
                second.apply(stop)
            });
            gate.wait();
            let a = store.apply(enqueue);
            let b = handle.join().unwrap();
            assert_ne!(a.is_ok(), b.is_ok());
            let p = store.inspect().unwrap();
            assert_eq!(p.revision, 2);
            if b.is_ok() {
                assert_eq!(p.entries[0].phase, Phase::HeldUnsent);
            } else {
                assert_eq!(p.entries[0].phase, Phase::Queued);
            }
        }
        #[test]
        fn uncertain_handoff_cannot_replay_until_exact_reconciliation() {
            let scratch = Scratch::create().unwrap();
            let mut store = Store::create(&scratch, scope(), "owner1".into()).unwrap();
            apply(&mut store, "begin1", begin(1)).unwrap();
            apply(&mut store, "enqueue1", enqueue(1)).unwrap();
            let handoff = Command::BeginHandoff {
                message_id: "fixture-message-1".into(),
                ticket_id: "fixture-ticket-1".into(),
                attempt_id: "attempt1".into(),
            };
            let request = envelope(&store.inspect().unwrap(), "handoff", handoff.clone());
            let receipt = store.apply(request.clone()).unwrap();
            drop(store);
            let mut store = Store::reopen(&scratch, scope(), "owner1".into()).unwrap();
            assert_eq!(
                store.inspect().unwrap().entries[0].phase,
                Phase::HandoffPending
            );
            assert!(store.apply(request).unwrap().duplicate);
            assert_eq!(receipt.effect, Effect::HandoffPending);
            assert!(apply(&mut store, "repeat", handoff).is_err());
            apply(&mut store, "stop", Command::Stop {}).unwrap();
            let review = Command::ReviewUnsent {
                message_id: "fixture-message-1".into(),
                ticket_id: "fixture-ticket-1".into(),
                new_ticket_id: "ticket2".into(),
            };
            assert_eq!(
                apply(&mut store, "review", review.clone()),
                Err(QueueError::Transition)
            );
            let late = Command::Observe {
                message_id: "fixture-message-1".into(),
                ticket_id: "fixture-ticket-1".into(),
                attempt_id: "attempt1".into(),
                evidence_id: "late-auto".into(),
                disposition: Disposition::ConfirmedUnsent,
            };
            assert_eq!(
                apply(&mut store, "late-auto", late),
                Err(QueueError::Transition)
            );
            let observe = |attempt: &str| Command::Reconcile {
                message_id: "fixture-message-1".into(),
                ticket_id: "fixture-ticket-1".into(),
                attempt_id: attempt.into(),
                evidence_id: "receipt1".into(),
                disposition: Disposition::ConfirmedUnsent,
            };
            assert_eq!(
                apply(&mut store, "wrong-evidence", observe("wrong")),
                Err(QueueError::Transition)
            );
            apply(&mut store, "confirmed", observe("attempt1")).unwrap();
            apply(&mut store, "reviewed", review).unwrap();
            let p = store.inspect().unwrap();
            assert_eq!(p.entries[0].phase, Phase::Queued);
            assert_eq!(p.entries[0].ticket_id, "ticket2");
            assert_eq!(p.entries[0].original, input(1));
        }
        unsafe extern "C" fn deny_commit(
            _: *mut std::ffi::c_void,
            action: std::ffi::c_int,
            value: *const std::ffi::c_char,
            _: *const std::ffi::c_char,
            _: *const std::ffi::c_char,
            _: *const std::ffi::c_char,
        ) -> std::ffi::c_int {
            if action==rusqlite::ffi::SQLITE_TRANSACTION&&!value.is_null()
                // SAFETY: SQLite provides a NUL-terminated action.
                && unsafe {std::ffi::CStr::from_ptr(value)}.to_bytes()==b"COMMIT"
            {
                return rusqlite::ffi::SQLITE_DENY;
            }
            rusqlite::ffi::SQLITE_OK
        }
        #[test]
        fn real_failed_enqueue_commit_closes_owner_no_automatic_replay() {
            let scratch = Scratch::create().unwrap();
            let mut store = Store::create(&scratch, scope(), "owner1".into()).unwrap();
            apply(&mut store, "begin1", begin(1)).unwrap();
            let request = envelope(&store.inspect().unwrap(), "enqueue1", enqueue(1));
            // SAFETY: isolated test connection; callback has no userdata/unwind.
            assert_eq!(
                unsafe {
                    rusqlite::ffi::sqlite3_set_authorizer(
                        store.connection.as_ref().unwrap().handle(),
                        Some(deny_commit),
                        std::ptr::null_mut(),
                    )
                },
                rusqlite::ffi::SQLITE_OK
            );
            assert_eq!(store.apply(request.clone()), Err(QueueError::Unknown));
            assert!(store.connection.is_none());
            assert!(store.verified.is_none());
            assert_eq!(store.apply(request), Err(QueueError::Unknown));
            drop(store);
            let mut recovered = Store::reopen(&scratch, scope(), "owner1".into()).unwrap();
            let p = recovered.inspect().unwrap();
            assert_eq!(p.revision, 1);
            assert_eq!(p.entries[0].phase, Phase::Preparing);
            // Explicit Stop resolves the never-committed owned enqueue. No
            // automatic retry even after confirmed replay.
            apply(&mut recovered, "stop", Command::Stop {}).unwrap();
            assert_eq!(
                recovered.inspect().unwrap().entries[0].phase,
                Phase::HeldUnsent
            );
        }
        #[test]
        fn explicit_known_unsent_discard_does_not_drop_unrelated_attachments() {
            let scratch = Scratch::create().unwrap();
            let mut store = Store::create(&scratch, scope(), "owner1".into()).unwrap();
            apply(&mut store, "begin1", begin(1)).unwrap();
            apply(&mut store, "begin2", begin(2)).unwrap();
            apply(&mut store, "enqueue2", enqueue(2)).unwrap();
            apply(
                &mut store,
                "recall1",
                Command::Recall {
                    message_id: "fixture-message-1".into(),
                    ticket_id: "fixture-ticket-1".into(),
                },
            )
            .unwrap();
            let handoff = Command::BeginHandoff {
                message_id: "fixture-message-2".into(),
                ticket_id: "fixture-ticket-2".into(),
                attempt_id: "fixture-attempt-2".into(),
            };
            assert_eq!(
                apply(&mut store, "blocked", handoff.clone()),
                Err(QueueError::Transition)
            );
            apply(
                &mut store,
                "discard1",
                Command::DiscardUnsent {
                    message_id: "fixture-message-1".into(),
                    ticket_id: "fixture-ticket-1".into(),
                },
            )
            .unwrap();
            apply(&mut store, "handoff2", handoff).unwrap();
            let p = store.inspect().unwrap();
            assert_eq!(p.entries[0].phase, Phase::DiscardedUnsent);
            assert_eq!(p.entries[0].original, input(1));
            assert_eq!(p.entries[1].original, input(2));
            assert_eq!(
                p.entries[1].normalized.as_ref().unwrap().attachments,
                input(2).attachments
            );
        }
        #[cfg(target_os = "linux")]
        #[test]
        fn transport_faulted_owner_requires_readonly_exact_full_checkpoint() {
            let mut session = SyntheticQueueSession::new();
            let p = session.open().unwrap();
            let begin = Command::Begin {
                message_id: "fixture-message-1".into(),
                ticket_id: "fixture-ticket-1".into(),
                mode: Mode::Steer,
                original: transport_input(1, false),
            };
            let (_, before) = session.apply(envelope(&p, "fixture-begin", begin)).unwrap();
            let request = envelope(
                &before,
                "fixture-enqueue",
                Command::Enqueue {
                    message_id: "fixture-message-1".into(),
                    ticket_id: "fixture-ticket-1".into(),
                    normalized: transport_input(1, true),
                },
            );
            // SAFETY: only the isolated synthetic fixture connection; no userdata.
            assert_eq!(
                unsafe {
                    rusqlite::ffi::sqlite3_set_authorizer(
                        session
                            .store
                            .as_ref()
                            .unwrap()
                            .connection
                            .as_ref()
                            .unwrap()
                            .handle(),
                        Some(deny_commit),
                        std::ptr::null_mut(),
                    )
                },
                rusqlite::ffi::SQLITE_OK
            );
            assert_eq!(session.apply(request.clone()), Err(QueueError::Unknown));
            assert_eq!(session.phase(), "faulted");
            assert_eq!(session.apply(request), Err(QueueError::Transition));
            let path = session.scratch.as_ref().unwrap().path();
            let bytes = std::fs::read(&path).unwrap();
            let modified = std::fs::metadata(&path).unwrap().modified().unwrap();
            assert_eq!(session.inspect().unwrap(), before);
            assert_eq!(std::fs::read(&path).unwrap(), bytes);
            assert_eq!(
                std::fs::metadata(&path).unwrap().modified().unwrap(),
                modified
            );
            assert_eq!(
                session.resume(before.revision, &before.head_sha256, &"0".repeat(64)),
                Err(QueueError::Conflict)
            );
            assert_eq!(
                session
                    .resume(before.revision, &before.head_sha256, &before.custody_sha256)
                    .unwrap(),
                before
            );
            assert_eq!(
                session.inspect().unwrap().entries[0].phase,
                Phase::Preparing
            );
            session.shutdown().unwrap();
            assert!(!path.exists());
        }
        #[cfg(target_os = "linux")]
        #[test]
        fn all_eight_fixed_inputs_and_maximum_ids_fit_existing_reply_bound() {
            let mut session = SyntheticQueueSession::new();
            let mut p = session.open().unwrap();
            let long = |prefix: &str, n: u8| {
                format!("fixture-{prefix}-{n}-")
                    .chars()
                    .chain(std::iter::repeat('x'))
                    .take(128)
                    .collect::<String>()
            };
            for n in 1..=8 {
                let message_id = format!("fixture-message-{n}");
                let ticket_id = long("ticket", n);
                let attempt_id = long("attempt", n);
                for command in [
                    Command::Begin {
                        message_id: message_id.clone(),
                        ticket_id: ticket_id.clone(),
                        mode: Mode::Steer,
                        original: transport_input(n, false),
                    },
                    Command::Enqueue {
                        message_id: message_id.clone(),
                        ticket_id: ticket_id.clone(),
                        normalized: transport_input(n, true),
                    },
                    Command::BeginHandoff {
                        message_id: message_id.clone(),
                        ticket_id: ticket_id.clone(),
                        attempt_id: attempt_id.clone(),
                    },
                    Command::Observe {
                        message_id,
                        ticket_id,
                        attempt_id,
                        evidence_id: long("evidence", n),
                        disposition: Disposition::Accepted,
                    },
                ] {
                    let request_id = long("request", p.revision as u8);
                    let (receipt, next) =
                        session.apply(envelope(&p, &request_id, command)).unwrap();
                    let response = serde_json::json!({"schemaVersion":1,"requestId":long("transport",p.revision as u8),"phase":"open","status":"reply","code":null,"data":{"receipt":receipt,"projection":next}});
                    assert!(serde_json::to_vec(&response).unwrap().len() <= 16 * 1024);
                    p = next;
                }
            }
            assert_eq!(p.entries.len(), 8);
            assert_eq!(p.revision, 32);
            session.shutdown().unwrap();
        }
        #[cfg(target_os = "linux")]
        #[test]
        fn maximal_proven_projection_and_full_receipt_fit_bound() {
            let mut session = SyntheticQueueSession::new();
            let mut p = session.open().unwrap();
            let long = |prefix: &str, n: u8| {
                format!("fixture-{prefix}-{n}-")
                    .chars()
                    .chain(std::iter::repeat('x'))
                    .take(128)
                    .collect::<String>()
            };
            let transfer = Command::Retire {
                next_owner_id: long("owner", 0),
                custody_sha256: p.custody_sha256.clone(),
            };
            p = session
                .apply(envelope(&p, &long("request", 0), transfer))
                .unwrap()
                .1;
            for n in 1..=8 {
                let message_id = format!("fixture-message-{n}");
                let ticket_id = long("ticket", n);
                let attempt_id = long("attempt", n);
                let normalized = transport_input(n, true);
                let digest = normalized_sha256(&normalized).unwrap();
                let mut proof = None;
                for command in [
                    Command::Begin {
                        message_id: message_id.clone(),
                        ticket_id: ticket_id.clone(),
                        mode: Mode::FollowUp,
                        original: transport_input(n, false),
                    },
                    Command::Enqueue {
                        message_id: message_id.clone(),
                        ticket_id: ticket_id.clone(),
                        normalized,
                    },
                    Command::BeginProvenHandoff {
                        message_id: message_id.clone(),
                        ticket_id: ticket_id.clone(),
                        attempt_id: attempt_id.clone(),
                        normalized_sha256: digest,
                    },
                ] {
                    let id = long("request", p.revision as u8);
                    let (receipt, next) = session.apply(envelope(&p, &id, command)).unwrap();
                    if let Effect::HandoffProven { proof: admission } = &receipt.effect {
                        proof = Some(admission.proof_sha256.clone());
                    }
                    let reply = serde_json::json!({"schemaVersion":1,"requestId":long("transport",p.revision as u8),"phase":"open","status":"reply","code":null,"data":{"receipt":receipt,"projection":next}});
                    assert!(serde_json::to_vec(&reply).unwrap().len() <= 16 * 1024);
                    p = next;
                }
                let obs = Command::ObserveProven {
                    message_id,
                    ticket_id,
                    attempt_id,
                    proof_sha256: proof.unwrap(),
                    evidence_id: long("evidence", n),
                    observation: AdmissionObservation::Queued,
                };
                let id = long("request", p.revision as u8);
                let (receipt, next) = session.apply(envelope(&p, &id, obs)).unwrap();
                let reply = serde_json::json!({"schemaVersion":1,"requestId":long("transport",p.revision as u8),"phase":"open","status":"reply","code":null,"data":{"receipt":receipt,"projection":next}});
                assert!(serde_json::to_vec(&reply).unwrap().len() <= 16 * 1024);
                p = next;
            }
            assert_eq!(p.entries.len(), 8);
            assert_eq!(p.revision, 33);
            session.shutdown().unwrap();
        }
        #[test]
        fn proven_admission_binds_exact_input_owner_ticket_and_historical_receipt() {
            let scratch = Scratch::create().unwrap();
            let mut store = Store::create(&scratch, scope(), "owner1".into()).unwrap();
            apply(&mut store, "begin1", begin(1)).unwrap();
            apply(&mut store, "enqueue1", enqueue(1)).unwrap();
            let before = store.inspect().unwrap();
            let input = before.entries[0].normalized.as_ref().unwrap();
            let expected = normalized_sha256(input).unwrap();
            let admission = |digest: String| Command::BeginProvenHandoff {
                message_id: "fixture-message-1".into(),
                ticket_id: "fixture-ticket-1".into(),
                attempt_id: "fixture-attempt-1".into(),
                normalized_sha256: digest,
            };
            assert_eq!(
                apply(&mut store, "wrong-digest", admission("0".repeat(64))),
                Err(QueueError::Conflict)
            );
            assert_eq!(store.inspect().unwrap(), before);
            let request = envelope(&before, "handoff-proven", admission(expected.clone()));
            let receipt = store.apply(request.clone()).unwrap();
            let Effect::HandoffProven { proof } = receipt.effect.clone() else {
                panic!("missing proof")
            };
            assert_eq!(
                proof.binding,
                AdmissionBinding {
                    schema_version: 1,
                    scope: scope(),
                    owner_id: "owner1".into(),
                    generation: 1,
                    revision: 3,
                    previous_head_sha256: before.head_sha256,
                    request_id: "handoff-proven".into(),
                    message_id: "fixture-message-1".into(),
                    ticket_id: "fixture-ticket-1".into(),
                    attempt_id: "fixture-attempt-1".into(),
                    mode: Mode::Steer,
                    normalized_sha256: expected
                }
            );
            assert_eq!(AdmissionProof::new(proof.binding.clone()).unwrap(), proof);
            assert_eq!(
                store.inspect().unwrap().entries[0].admission_proof_sha256,
                Some(proof.proof_sha256.clone())
            );
            drop(store);
            let mut store = Store::reopen(&scratch, scope(), "owner1".into()).unwrap();
            let duplicate = store.apply(request.clone()).unwrap();
            assert!(duplicate.duplicate);
            assert_eq!(duplicate.effect, receipt.effect);
            assert_eq!(store.inspect().unwrap().revision, 3);
            let legacy = Command::Observe {
                message_id: "fixture-message-1".into(),
                ticket_id: "fixture-ticket-1".into(),
                attempt_id: "fixture-attempt-1".into(),
                evidence_id: "legacy".into(),
                disposition: Disposition::ConfirmedUnsent,
            };
            assert_eq!(
                apply(&mut store, "legacy", legacy),
                Err(QueueError::Transition)
            );
            let observe = |digest: String, observation| Command::ObserveProven {
                message_id: "fixture-message-1".into(),
                ticket_id: "fixture-ticket-1".into(),
                attempt_id: "fixture-attempt-1".into(),
                proof_sha256: digest,
                evidence_id: "observe".into(),
                observation,
            };
            assert_eq!(
                apply(
                    &mut store,
                    "wrong-proof",
                    observe("0".repeat(64), AdmissionObservation::NotQueued)
                ),
                Err(QueueError::Transition)
            );
            let effect = apply(
                &mut store,
                "unknown",
                observe(proof.proof_sha256.clone(), AdmissionObservation::Unknown),
            )
            .unwrap()
            .effect;
            assert_eq!(
                effect,
                Effect::ObservedProven {
                    observation: AdmissionObservation::Unknown,
                    disposition: Disposition::Uncertain
                }
            );
            apply(&mut store, "stop", Command::Stop {}).unwrap();
            let held = store.inspect().unwrap();
            apply(
                &mut store,
                "retire",
                Command::Retire {
                    next_owner_id: "owner2".into(),
                    custody_sha256: held.custody_sha256,
                },
            )
            .unwrap();
            assert!(
                store.apply(request).unwrap().duplicate,
                "historical receipt remains historical"
            );
            assert_eq!(
                apply(
                    &mut store,
                    "stale-auto",
                    observe(proof.proof_sha256.clone(), AdmissionObservation::Queued)
                ),
                Err(QueueError::Invalid)
            ); // reused evidence
            let late = Command::ObserveProven {
                message_id: "fixture-message-1".into(),
                ticket_id: "fixture-ticket-1".into(),
                attempt_id: "fixture-attempt-1".into(),
                proof_sha256: proof.proof_sha256.clone(),
                evidence_id: "late-auto-new".into(),
                observation: AdmissionObservation::Queued,
            };
            assert_eq!(
                apply(&mut store, "late-auto-new", late),
                Err(QueueError::Transition)
            );
            let reconcile = Command::ReconcileProven {
                message_id: "fixture-message-1".into(),
                ticket_id: "fixture-ticket-1".into(),
                attempt_id: "fixture-attempt-1".into(),
                proof_sha256: proof.proof_sha256.clone(),
                evidence_id: "trusted-fixture-reconcile".into(),
                observation: AdmissionObservation::Queued,
            };
            apply(&mut store, "explicit-reconcile", reconcile).unwrap();
            let p = store.inspect().unwrap();
            assert_eq!(p.owner_id, "owner2");
            assert_eq!(p.entries[0].phase, Phase::Accepted);
            assert_eq!(
                p.entries[0].admission_proof_sha256,
                Some(proof.proof_sha256)
            );
            assert!(!p.execution_authorized);
        }
        #[test]
        fn not_queued_proof_requires_explicit_fresh_ticket_and_preserves_bytes() {
            let scratch = Scratch::create().unwrap();
            let mut store = Store::create(&scratch, scope(), "owner1".into()).unwrap();
            apply(&mut store, "begin1", begin(1)).unwrap();
            apply(&mut store, "enqueue1", enqueue(1)).unwrap();
            let queued = store.inspect().unwrap().entries[0].clone();
            let digest = normalized_sha256(queued.normalized.as_ref().unwrap()).unwrap();
            let command = Command::BeginProvenHandoff {
                message_id: queued.message_id.clone(),
                ticket_id: queued.ticket_id.clone(),
                attempt_id: "attempt1".into(),
                normalized_sha256: digest.clone(),
            };
            let Effect::HandoffProven { proof } =
                apply(&mut store, "proof", command).unwrap().effect
            else {
                panic!()
            };
            let observed = Command::ObserveProven {
                message_id: queued.message_id.clone(),
                ticket_id: queued.ticket_id.clone(),
                attempt_id: "attempt1".into(),
                proof_sha256: proof.proof_sha256,
                evidence_id: "notqueued".into(),
                observation: AdmissionObservation::NotQueued,
            };
            let effect = apply(&mut store, "observed", observed.clone())
                .unwrap()
                .effect;
            assert_eq!(
                effect,
                Effect::ObservedProven {
                    observation: AdmissionObservation::NotQueued,
                    disposition: Disposition::ConfirmedUnsent
                }
            );
            assert_eq!(store.inspect().unwrap().entries[0].phase, Phase::HeldUnsent);
            apply(
                &mut store,
                "review",
                Command::ReviewUnsent {
                    message_id: queued.message_id.clone(),
                    ticket_id: queued.ticket_id,
                    new_ticket_id: "ticket2".into(),
                },
            )
            .unwrap();
            let refreshed = store.inspect().unwrap().entries[0].clone();
            assert_eq!(refreshed.phase, Phase::Queued);
            assert_eq!(refreshed.original, queued.original);
            assert_eq!(refreshed.normalized, queued.normalized);
            assert!(refreshed.admission_proof_sha256.is_none());
            assert!(apply(&mut store, "late-old", observed).is_err());
            let new = |attempt: &str| Command::BeginProvenHandoff {
                message_id: refreshed.message_id.clone(),
                ticket_id: refreshed.ticket_id.clone(),
                attempt_id: attempt.into(),
                normalized_sha256: digest.clone(),
            };
            assert_eq!(
                apply(&mut store, "reused-attempt", new("attempt1")),
                Err(QueueError::Invalid)
            );
            let Effect::HandoffProven { proof: newproof } =
                apply(&mut store, "new-attempt", new("attempt2"))
                    .unwrap()
                    .effect
            else {
                panic!()
            };
            assert_eq!(newproof.binding.attempt_id, "attempt2");
            assert_eq!(newproof.binding.ticket_id, "ticket2");
        }
        #[test]
        fn normalized_digest_binds_order_and_attachment_bytes() {
            let mut two = input(1);
            two.attachments.extend(input(2).attachments);
            let first = normalized_sha256(&two).unwrap();
            two.attachments.reverse();
            assert_ne!(first, normalized_sha256(&two).unwrap());
            two.attachments[0].bytes[0] ^= 1;
            assert_eq!(normalized_sha256(&two), Err(QueueError::Invalid));
        }
        // Independently composed synthetic native source receipts. No SDK
        // capture API exists here: these test the durable verifier only.
        fn proven_queued_row(store: &mut Store, n: u8, mode: Mode) -> NativeQueueRow {
            let message_id = format!("fixture-message-{n}");
            let ticket_id = format!("fixture-ticket-{n}");
            let attempt_id = format!("fixture-attempt-{n}");
            let mut normalized = input(n);
            normalized.text.push_str(" normalized");
            normalized.text_sha256 = hash(b"", &[normalized.text.as_bytes()]);
            let digest = normalized_sha256(&normalized).unwrap();
            apply(
                store,
                &format!("begin-{n}"),
                Command::Begin {
                    message_id: message_id.clone(),
                    ticket_id: ticket_id.clone(),
                    mode,
                    original: input(n),
                },
            )
            .unwrap();
            apply(
                store,
                &format!("enqueue-{n}"),
                Command::Enqueue {
                    message_id: message_id.clone(),
                    ticket_id: ticket_id.clone(),
                    normalized,
                },
            )
            .unwrap();
            let Effect::HandoffProven { proof } = apply(
                store,
                &format!("proof-{n}"),
                Command::BeginProvenHandoff {
                    message_id: message_id.clone(),
                    ticket_id: ticket_id.clone(),
                    attempt_id: attempt_id.clone(),
                    normalized_sha256: digest.clone(),
                },
            )
            .unwrap()
            .effect
            else {
                panic!()
            };
            apply(
                store,
                &format!("ack-{n}"),
                Command::ObserveProven {
                    message_id: message_id.clone(),
                    ticket_id: ticket_id.clone(),
                    attempt_id: attempt_id.clone(),
                    proof_sha256: proof.proof_sha256.clone(),
                    evidence_id: format!("fixture-ack-{n}"),
                    observation: AdmissionObservation::Queued,
                },
            )
            .unwrap();
            NativeQueueRow {
                queue_row_id: format!("fixture-source-row-{n}"),
                message_id,
                ticket_id,
                attempt_id,
                proof_sha256: proof.proof_sha256,
                mode,
                normalized_sha256: digest,
            }
        }
        fn capture(
            p: &Projection,
            steering: Vec<NativeQueueRow>,
            follow_up: Vec<NativeQueueRow>,
        ) -> NativeInventoryCapture {
            NativeInventoryCapture {
                schema_version: 1,
                scope: p.scope.clone(),
                owner_id: p.owner_id.clone(),
                generation: p.generation,
                durable_revision: p.revision,
                durable_head_sha256: p.head_sha256.clone(),
                custody_sha256: p.custody_sha256.clone(),
                source_epoch: "fixture-source-epoch".into(),
                source_revision: 20,
                capture_id: "fixture-capture".into(),
                complete: true,
                dispatch_fenced: true,
                consumer_idle: true,
                opaque_count: 0,
                pending_blocker_count: 0,
                steering,
                follow_up,
            }
        }
        fn extraction(c: &NativeInventoryCapture) -> NativeExtractionReceipt {
            NativeExtractionReceipt {
                schema_version: 1,
                scope: c.scope.clone(),
                owner_id: c.owner_id.clone(),
                generation: c.generation,
                source_epoch: c.source_epoch.clone(),
                capture_id: c.capture_id.clone(),
                capture_sha256: native_capture_sha256(c).unwrap(),
                previous_source_revision: c.source_revision,
                source_revision: c.source_revision + 1,
                receipt_id: "fixture-extracted-all".into(),
                complete: true,
                dispatch_fenced: true,
                consumer_idle: true,
                steering: c.steering.clone(),
                follow_up: c.follow_up.clone(),
                remaining_steering: 0,
                remaining_follow_up: 0,
                remaining_opaque: 0,
                remaining_pending_blockers: 0,
            }
        }
        fn prepare(
            store: &mut Store,
            id: &str,
            c: NativeInventoryCapture,
        ) -> Result<Receipt, QueueError> {
            let digest = native_capture_sha256(&c)?;
            apply(
                store,
                id,
                Command::PrepareNativeRetirement {
                    next_owner_id: "fixture-owner-2".into(),
                    capture: c,
                    capture_sha256: digest,
                },
            )
        }
        #[test]
        fn removal_batch_atomicity_and_replay_preserve_exact_receipts() {
            let scratch = Scratch::create().unwrap();
            let mut store = Store::create(&scratch, scope(), "fixture-owner-1".into()).unwrap();
            let a = proven_queued_row(&mut store, 1, Mode::Steer);
            let b = proven_queued_row(&mut store, 2, Mode::Steer);
            let c = proven_queued_row(&mut store, 3, Mode::FollowUp);
            let before = store.inspect().unwrap();
            let receipt = NativeRemovalReceipt {
                schema_version: 1,
                scope: before.scope.clone(),
                owner_id: before.owner_id.clone(),
                generation: before.generation,
                source_epoch: "fixture-removal-epoch".into(),
                observed_revision: 5,
                rows: vec![
                    NativeRemovalRow {
                        receipt_id: "fixture-remove-a".into(),
                        previous_source_revision: 3,
                        source_revision: 4,
                        disposition: NativeRemovalDisposition::DequeuedForDelivery,
                        row: a,
                    },
                    NativeRemovalRow {
                        receipt_id: "fixture-remove-b".into(),
                        previous_source_revision: 3,
                        source_revision: 4,
                        disposition: NativeRemovalDisposition::DequeuedForDelivery,
                        row: b,
                    },
                    NativeRemovalRow {
                        receipt_id: "fixture-remove-c".into(),
                        previous_source_revision: 4,
                        source_revision: 5,
                        disposition: NativeRemovalDisposition::Recalled,
                        row: c,
                    },
                ],
            };
            let mut bad = receipt.clone();
            bad.rows[2].row.normalized_sha256 = "0".repeat(64);
            let mut reordered = receipt.clone();
            reordered.rows.swap(0, 2);
            let mut duplicate = receipt.clone();
            duplicate.rows[1].receipt_id = duplicate.rows[0].receipt_id.clone();
            let mut mixed = receipt.clone();
            mixed.rows[1].disposition = NativeRemovalDisposition::LegacyCleared;
            for (i, invalid) in [bad, reordered, duplicate, mixed].into_iter().enumerate() {
                assert_eq!(
                    apply(
                        &mut store,
                        &format!("invalid-removal-{i}"),
                        Command::ObserveNativeRemovals { receipt: invalid }
                    ),
                    Err(QueueError::Conflict)
                );
                assert_eq!(store.inspect().unwrap(), before);
            }
            let request = envelope(
                &before,
                "fixture-remove-batch",
                Command::ObserveNativeRemovals {
                    receipt: receipt.clone(),
                },
            );
            let result = store.apply(request.clone()).unwrap();
            let digest = native_removal_sha256(&receipt).unwrap();
            assert_eq!(
                result.effect,
                Effect::NativeRemovalsObserved {
                    source_receipt_sha256: digest.clone()
                }
            );
            let after = store.inspect().unwrap();
            assert_eq!(
                after.entries[0].native_queue_mark.as_ref().unwrap().kind,
                NativeQueueMarkKind::Consumed
            );
            assert_eq!(after.entries[1].phase, Phase::Accepted);
            assert_eq!(after.entries[2].phase, Phase::HeldExtracted);
            assert_eq!(
                after.entries[2].native_queue_mark.as_ref().unwrap().kind,
                NativeQueueMarkKind::Recalled
            );
            for (old, new) in before.entries.iter().zip(&after.entries) {
                assert_eq!(old.original, new.original);
                assert_eq!(old.normalized, new.normalized);
                assert_eq!(
                    new.native_queue_mark
                        .as_ref()
                        .unwrap()
                        .source_receipt_sha256,
                    digest
                );
            }
            drop(store);
            let mut store = Store::reopen(&scratch, scope(), "fixture-owner-1".into()).unwrap();
            assert_eq!(store.inspect().unwrap(), after);
            assert!(store.apply(request).unwrap().duplicate);
            assert_eq!(
                apply(
                    &mut store,
                    "fixture-new-duplicate",
                    Command::ObserveNativeRemovals { receipt }
                ),
                Err(QueueError::Conflict)
            );
            assert_eq!(store.inspect().unwrap(), after);
        }
        #[test]
        fn durable_ledger_prefix_cannot_be_skipped_changed_or_bypassed_after_reopen() {
            let scratch = Scratch::create().unwrap();
            let mut store = Store::create(&scratch, scope(), "fixture-owner-1".into()).unwrap();
            let a = proven_queued_row(&mut store, 1, Mode::Steer);
            let b = proven_queued_row(&mut store, 2, Mode::FollowUp);
            let before = store.inspect().unwrap();
            let mut ledger = NativeRemovalLedger {
                schema_version: 1,
                scope: before.scope.clone(),
                owner_id: before.owner_id.clone(),
                generation: before.generation,
                source_epoch: "fixture-removal-ledger".into(),
                observed_revision: 7,
                previous_cursor: None,
                recall_proof: Some(NativeRecallProof {
                    capture_id: "fixture-ledger-capture".into(),
                    recall_id: "fixture-ledger-recall".into(),
                    previous_source_revision: 6,
                    source_revision: 7,
                    selected_row_ids: vec![a.queue_row_id.clone()],
                    review_id: Some("fixture-ledger-review".into()),
                }),
                rows: vec![NativeRemovalLedgerItem {
                    removal: NativeRemovalRow {
                        receipt_id: "fixture-ledger-a".into(),
                        previous_source_revision: 6,
                        source_revision: 7,
                        disposition: NativeRemovalDisposition::Recalled,
                        row: a,
                    },
                    timestamp: 123,
                }],
            };
            let first_request = envelope(
                &before,
                "fixture-ledger-first",
                Command::ObserveNativeRemovalLedger {
                    ledger: ledger.clone(),
                },
            );
            let Effect::NativeRemovalLedgerObserved { cursor, .. } =
                store.apply(first_request.clone()).unwrap().effect
            else {
                panic!()
            };
            assert_eq!(cursor.count, 1);
            let after_first = store.inspect().unwrap();
            drop(store);
            let mut store = Store::reopen(&scratch, scope(), "fixture-owner-1".into()).unwrap();
            assert_eq!(store.inspect().unwrap(), after_first);
            assert!(store.apply(first_request).unwrap().duplicate);
            ledger.previous_cursor = Some(cursor);
            ledger.recall_proof = None;
            ledger.observed_revision = 8;
            let second = NativeRemovalRow {
                receipt_id: "fixture-ledger-b".into(),
                previous_source_revision: 7,
                source_revision: 8,
                disposition: NativeRemovalDisposition::DequeuedForDelivery,
                row: b,
            };
            ledger.rows.push(NativeRemovalLedgerItem {
                removal: second.clone(),
                timestamp: 124,
            });
            let mut bad = ledger.clone();
            bad.rows[0].timestamp += 1;
            let mut truncated = ledger.clone();
            truncated.rows.remove(0);
            let mut no_cursor = ledger.clone();
            no_cursor.previous_cursor = None;
            let mut foreign = ledger.clone();
            foreign.source_epoch = "fixture-foreign-epoch".into();
            for (i, invalid) in [bad, truncated, no_cursor, foreign].into_iter().enumerate() {
                assert_eq!(
                    apply(
                        &mut store,
                        &format!("fixture-bad-ledger-{i}"),
                        Command::ObserveNativeRemovalLedger { ledger: invalid }
                    ),
                    Err(QueueError::Conflict)
                );
                assert_eq!(store.inspect().unwrap(), after_first);
            }
            let old = NativeRemovalReceipt {
                schema_version: 1,
                scope: ledger.scope.clone(),
                owner_id: ledger.owner_id.clone(),
                generation: ledger.generation,
                source_epoch: ledger.source_epoch.clone(),
                observed_revision: ledger.observed_revision,
                rows: vec![second],
            };
            assert_eq!(
                apply(
                    &mut store,
                    "fixture-old-bypass",
                    Command::ObserveNativeRemovals { receipt: old }
                ),
                Err(QueueError::Conflict)
            );
            let Effect::NativeRemovalLedgerObserved { cursor, .. } = apply(
                &mut store,
                "fixture-ledger-second",
                Command::ObserveNativeRemovalLedger { ledger },
            )
            .unwrap()
            .effect
            else {
                panic!()
            };
            let after = store.inspect().unwrap();
            assert_eq!(cursor.count, 2);
            assert_eq!(after.entries[0], after_first.entries[0]);
            assert_eq!(after.native_removal_cursor.as_ref(), Some(&cursor));
            assert_eq!(
                after.entries[1].native_queue_mark.as_ref().unwrap().kind,
                NativeQueueMarkKind::Consumed
            );
            drop(store);
            let mut store = Store::reopen(&scratch, scope(), "fixture-owner-1".into()).unwrap();
            assert_eq!(store.inspect().unwrap(), after);
            let mut wrong = capture(&after, vec![], vec![]);
            wrong.source_epoch = "fixture-wrong-source".into();
            assert!(prepare(&mut store, "fixture-wrong-source-capture", wrong).is_err());
        }
        #[test]
        fn rolling_ledger_caps_total_source_rows_and_rejects_old_bypass_after_reopen() {
            let scratch = Scratch::create().unwrap();
            let mut store = Store::create(&scratch, scope(), "fixture-owner-1".into()).unwrap();
            let rows: Vec<_> = (1..=33)
                .map(|n| proven_queued_row(&mut store, n, Mode::Steer))
                .collect();
            let mut prior = None;
            for (batch, group) in rows[..32].chunks(8).enumerate() {
                let p = store.inspect().unwrap();
                let revision = (batch + 1) as u64;
                let chunk = NativeRemovalLedgerChunk {
                    schema_version: 1,
                    scope: p.scope.clone(),
                    owner_id: p.owner_id.clone(),
                    generation: p.generation,
                    source_epoch: "fixture-rolling-cap".into(),
                    observed_revision: revision,
                    previous_cursor: prior.clone(),
                    legacy_prefix: None,
                    rows: group
                        .iter()
                        .enumerate()
                        .map(|(i, row)| NativeRemovalLedgerItem {
                            removal: NativeRemovalRow {
                                receipt_id: format!("fixture-rolling-{batch}-{i}"),
                                previous_source_revision: revision - 1,
                                source_revision: revision,
                                disposition: NativeRemovalDisposition::DequeuedForDelivery,
                                row: row.clone(),
                            },
                            timestamp: 100 + revision,
                        })
                        .collect(),
                    recall_proof: None,
                };
                let request = envelope(
                    &p,
                    &format!("fixture-rolling-chunk-{batch}"),
                    Command::ObserveNativeRemovalLedgerChunk { chunk },
                );
                let Effect::NativeRemovalLedgerObserved { cursor, .. } =
                    store.apply(request.clone()).unwrap().effect
                else {
                    panic!()
                };
                assert_eq!(
                    cursor.algorithm,
                    Some(NativeRemovalAlgorithm::RollingSha256V1)
                );
                assert_eq!(cursor.count, (batch + 1) * 8);
                assert!(store.apply(request).unwrap().duplicate);
                prior = Some(cursor);
            }
            let full = store.inspect().unwrap();
            drop(store);
            let mut store = Store::reopen(&scratch, scope(), "fixture-owner-1".into()).unwrap();
            assert_eq!(store.inspect().unwrap(), full);
            let last = NativeRemovalLedgerItem {
                removal: NativeRemovalRow {
                    receipt_id: "fixture-rolling-overflow".into(),
                    previous_source_revision: 4,
                    source_revision: 5,
                    disposition: NativeRemovalDisposition::DequeuedForDelivery,
                    row: rows[32].clone(),
                },
                timestamp: 105,
            };
            let overflow = NativeRemovalLedgerChunk {
                schema_version: 1,
                scope: full.scope.clone(),
                owner_id: full.owner_id.clone(),
                generation: full.generation,
                source_epoch: "fixture-rolling-cap".into(),
                observed_revision: 5,
                previous_cursor: prior.clone(),
                legacy_prefix: None,
                rows: vec![last.clone()],
                recall_proof: None,
            };
            assert_eq!(
                apply(
                    &mut store,
                    "fixture-rolling-limit",
                    Command::ObserveNativeRemovalLedgerChunk { chunk: overflow }
                ),
                Err(QueueError::Limit)
            );
            let old = NativeRemovalLedger {
                schema_version: 1,
                scope: full.scope.clone(),
                owner_id: full.owner_id.clone(),
                generation: full.generation,
                source_epoch: "fixture-rolling-cap".into(),
                observed_revision: 5,
                previous_cursor: prior,
                rows: vec![last],
                recall_proof: None,
            };
            assert_eq!(
                apply(
                    &mut store,
                    "fixture-rolling-old-bypass",
                    Command::ObserveNativeRemovalLedger { ledger: old }
                ),
                Err(QueueError::Conflict)
            );
            assert_eq!(store.inspect().unwrap(), full);
            assert_eq!(full.entries[32].phase, Phase::Accepted);
            assert_eq!(full.entries[32].native_queue_mark, None);
        }
        #[test]
        fn exact_full_native_capture_rejects_partial_reordered_extra_and_unmapped_rows() {
            let scratch = Scratch::create().unwrap();
            let mut store = Store::create(&scratch, scope(), "fixture-owner-1".into()).unwrap();
            let a = proven_queued_row(&mut store, 1, Mode::Steer);
            let b = proven_queued_row(&mut store, 2, Mode::Steer);
            let c = proven_queued_row(&mut store, 3, Mode::FollowUp);
            let p = store.inspect().unwrap();
            let full = capture(&p, vec![a.clone(), b.clone()], vec![c.clone()]);
            let mut bad = Vec::new();
            let mut t = full.clone();
            t.steering.pop();
            bad.push(t);
            let mut t = full.clone();
            t.steering.reverse();
            bad.push(t);
            let mut t = full.clone();
            t.follow_up.push(c.clone());
            bad.push(t);
            let mut t = full.clone();
            t.steering[1].queue_row_id = a.queue_row_id.clone();
            bad.push(t);
            let mut t = full.clone();
            t.follow_up[0].proof_sha256 = "0".repeat(64);
            bad.push(t);
            let mut t = full.clone();
            t.follow_up[0].normalized_sha256 = "0".repeat(64);
            bad.push(t);
            let mut t = full.clone();
            t.follow_up[0].mode = Mode::Steer;
            bad.push(t);
            let mut t = full.clone();
            t.generation += 1;
            bad.push(t);
            let mut t = full.clone();
            t.durable_revision -= 1;
            bad.push(t);
            let mut t = full.clone();
            t.durable_head_sha256 = "0".repeat(64);
            bad.push(t);
            let mut t = full.clone();
            t.custody_sha256 = "0".repeat(64);
            bad.push(t);
            let mut t = full.clone();
            t.scope.incarnation_id = "other".into();
            bad.push(t);
            let mut t = full.clone();
            t.complete = false;
            bad.push(t);
            let mut t = full.clone();
            t.dispatch_fenced = false;
            bad.push(t);
            let mut t = full.clone();
            t.consumer_idle = false;
            bad.push(t);
            let mut t = full.clone();
            t.opaque_count = 1;
            bad.push(t);
            let mut t = full.clone();
            t.pending_blocker_count = 1;
            bad.push(t);
            for (i, bad) in bad.into_iter().enumerate() {
                assert!(prepare(&mut store, &format!("invalid-{i}"), bad).is_err());
                assert_eq!(store.inspect().unwrap(), p);
            }
            let Effect::NativeRetirementPrepared { proof } =
                prepare(&mut store, "prepare", full.clone()).unwrap().effect
            else {
                panic!()
            };
            assert_eq!(proof.state, RetirementState::Prepared);
            // Exact source proof fences every new queue mutation.
            assert_eq!(
                apply(&mut store, "mutate", Command::Stop {}),
                Err(QueueError::Transition)
            );
            let prepared = store.inspect().unwrap();
            let mut wrong = extraction(&full);
            wrong.steering.reverse();
            let wrong_sha = native_extraction_sha256(&wrong).unwrap();
            assert_eq!(
                apply(
                    &mut store,
                    "wrong-extract",
                    Command::CompleteNativeRetirement {
                        proof_sha256: proof.proof_sha256.clone(),
                        extraction: wrong,
                        extraction_sha256: wrong_sha
                    }
                ),
                Err(QueueError::Conflict)
            );
            let mut wrong = extraction(&full);
            wrong.remaining_pending_blockers = 1;
            let wrong_sha = native_extraction_sha256(&wrong).unwrap();
            assert_eq!(
                apply(
                    &mut store,
                    "wrong-remain",
                    Command::CompleteNativeRetirement {
                        proof_sha256: proof.proof_sha256.clone(),
                        extraction: wrong,
                        extraction_sha256: wrong_sha
                    }
                ),
                Err(QueueError::Conflict)
            );
            assert_eq!(store.inspect().unwrap(), prepared);
        }
        #[test]
        fn complete_source_retirement_reopen_unknown_and_extract_exact_rows_preserves_bytes() {
            let scratch = Scratch::create().unwrap();
            let mut store = Store::create(&scratch, scope(), "fixture-owner-1".into()).unwrap();
            let a = proven_queued_row(&mut store, 1, Mode::Steer);
            let b = proven_queued_row(&mut store, 2, Mode::FollowUp);
            let c = proven_queued_row(&mut store, 3, Mode::FollowUp);
            let before = store.inspect().unwrap();
            // Native source row 3 is explicitly consumed. Its absence alone
            // must first fail (not inferred consumption).
            assert_eq!(
                prepare(
                    &mut store,
                    "missing-consumed",
                    capture(&before, vec![a.clone()], vec![b.clone()])
                ),
                Err(QueueError::Conflict)
            );
            let consumed = NativeConsumptionReceipt {
                schema_version: 1,
                scope: before.scope.clone(),
                owner_id: before.owner_id.clone(),
                generation: before.generation,
                source_epoch: "fixture-source-epoch".into(),
                source_revision: 19,
                evidence_id: "fixture-explicit-drain".into(),
                row: c,
            };
            apply(
                &mut store,
                "consume",
                Command::ObserveNativeConsumed { receipt: consumed },
            )
            .unwrap();
            apply(&mut store, "begin-unrelated", begin(4)).unwrap();
            apply(&mut store, "enqueue-unrelated", enqueue(4)).unwrap();
            let before = store.inspect().unwrap();
            let mut stale = capture(&before, vec![a.clone()], vec![b.clone()]);
            stale.source_revision = 18;
            assert!(prepare(&mut store, "stale-source", stale).is_err());
            let full = capture(&before, vec![a], vec![b]);
            let Effect::NativeRetirementPrepared { proof } =
                prepare(&mut store, "prepare", full.clone()).unwrap().effect
            else {
                panic!()
            };
            let prepared = store.inspect().unwrap();
            drop(store);
            let mut store = Store::reopen(&scratch, scope(), "fixture-owner-1".into()).unwrap();
            assert_eq!(store.inspect().unwrap(), prepared);
            apply(
                &mut store,
                "unknown",
                Command::MarkNativeRetirementUnknown {
                    proof_sha256: proof.proof_sha256.clone(),
                    evidence_id: "fixture-lost-extract-reply".into(),
                },
            )
            .unwrap();
            let uncertain = store.inspect().unwrap();
            assert_eq!(
                uncertain.native_retirement.as_ref().unwrap().state,
                RetirementState::Uncertain
            );
            assert_eq!(
                apply(&mut store, "stop-after-unknown", Command::Stop {}),
                Err(QueueError::Transition)
            );
            let receipt = extraction(&full);
            let digest = native_extraction_sha256(&receipt).unwrap();
            assert_eq!(
                apply(
                    &mut store,
                    "stale-auto-extract",
                    Command::CompleteNativeRetirement {
                        proof_sha256: proof.proof_sha256.clone(),
                        extraction: receipt.clone(),
                        extraction_sha256: digest.clone()
                    }
                ),
                Err(QueueError::Transition)
            );
            assert_eq!(store.inspect().unwrap(), uncertain);
            let effect = apply(
                &mut store,
                "manual-extract",
                Command::ReconcileNativeRetirement {
                    proof_sha256: proof.proof_sha256.clone(),
                    extraction: receipt,
                    extraction_sha256: digest.clone(),
                },
            )
            .unwrap()
            .effect;
            assert_eq!(
                effect,
                Effect::NativeInventoryTransferred {
                    proof_sha256: proof.proof_sha256,
                    extraction_sha256: digest.clone()
                }
            );
            let after = store.inspect().unwrap();
            assert_eq!(after.owner_id, "fixture-owner-2");
            assert_eq!(after.generation, 2);
            assert_eq!(after.entries[0].phase, Phase::HeldExtracted);
            assert_eq!(after.entries[1].phase, Phase::HeldExtracted);
            assert_eq!(
                after.entries[0].native_queue_mark,
                Some(NativeQueueMark {
                    kind: NativeQueueMarkKind::Extracted,
                    source_receipt_sha256: digest
                })
            );
            assert_eq!(after.entries[2].phase, Phase::Accepted);
            assert_eq!(
                after.entries[2].native_queue_mark.as_ref().unwrap().kind,
                NativeQueueMarkKind::Consumed
            );
            assert_eq!(after.entries[3].phase, Phase::HeldUnsent);
            assert!(after.native_retirement.is_none());
            for (old, new) in before.entries.iter().zip(&after.entries) {
                assert_eq!(old.original, new.original);
                assert_eq!(old.normalized, new.normalized);
            }
            let wrong = Command::ReviewUnsent {
                message_id: "fixture-message-1".into(),
                ticket_id: "fixture-ticket-1".into(),
                new_ticket_id: "fixture-new".into(),
            };
            assert_eq!(
                apply(&mut store, "wrong-review", wrong),
                Err(QueueError::Transition)
            );
            apply(
                &mut store,
                "explicit-review",
                Command::ReviewExtracted {
                    message_id: "fixture-message-1".into(),
                    ticket_id: "fixture-ticket-1".into(),
                    new_ticket_id: "fixture-new".into(),
                },
            )
            .unwrap();
            let reviewed = store.inspect().unwrap();
            assert_eq!(reviewed.entries[0].phase, Phase::Queued);
            assert_eq!(reviewed.entries[0].original, before.entries[0].original);
            assert!(reviewed.entries[0].admission_proof_sha256.is_none());
            assert_eq!(reviewed.entries[1].phase, Phase::HeldExtracted);
        }
        #[test]
        fn unresolved_or_legacy_native_acceptance_never_allows_empty_capture() {
            for unresolved in [false, true] {
                let scratch = Scratch::create().unwrap();
                let mut store = Store::create(&scratch, scope(), "fixture-owner-1".into()).unwrap();
                apply(&mut store, "begin", begin(1)).unwrap();
                apply(&mut store, "enqueue", enqueue(1)).unwrap();
                apply(
                    &mut store,
                    "handoff",
                    Command::BeginHandoff {
                        message_id: "fixture-message-1".into(),
                        ticket_id: "fixture-ticket-1".into(),
                        attempt_id: "fixture-attempt-1".into(),
                    },
                )
                .unwrap();
                apply(
                    &mut store,
                    "observe",
                    Command::Observe {
                        message_id: "fixture-message-1".into(),
                        ticket_id: "fixture-ticket-1".into(),
                        attempt_id: "fixture-attempt-1".into(),
                        evidence_id: "fixture-observe".into(),
                        disposition: if unresolved {
                            Disposition::Uncertain
                        } else {
                            Disposition::Accepted
                        },
                    },
                )
                .unwrap();
                let p = store.inspect().unwrap();
                assert!(prepare(&mut store, "empty", capture(&p, vec![], vec![])).is_err());
                assert_eq!(store.inspect().unwrap(), p);
            }
        }
        #[test]
        fn wrong_scope_tamper_attachment_reuse_and_stale_transfer_refused() {
            let scratch = Scratch::create().unwrap();
            let mut store = Store::create(&scratch, scope(), "owner1".into()).unwrap();
            apply(&mut store, "begin1", begin(1)).unwrap();
            let p = store.inspect().unwrap();
            assert_eq!(
                apply(
                    &mut store,
                    "transfer",
                    Command::Retire {
                        next_owner_id: "owner2".into(),
                        custody_sha256: "0".repeat(64)
                    }
                ),
                Err(QueueError::Conflict)
            );
            let mut altered = input(1);
            altered.attachments[0].bytes.push(1);
            altered.attachments[0].byte_length = altered.attachments[0].bytes.len();
            altered.attachments[0].sha256 = hash(b"", &[&altered.attachments[0].bytes]);
            assert_eq!(
                apply(
                    &mut store,
                    "alter",
                    Command::Enqueue {
                        message_id: "fixture-message-1".into(),
                        ticket_id: "fixture-ticket-1".into(),
                        normalized: altered
                    }
                ),
                Err(QueueError::Invalid)
            );
            assert_eq!(store.inspect().unwrap(), p);
            let mut wrong = scope();
            wrong.incarnation_id = "other".into();
            assert!(matches!(
                Store::reopen(&scratch, wrong, "owner1".into()),
                Err(QueueError::WrongScope)
            ));
            store
                .connection
                .as_ref()
                .unwrap()
                .execute(
                    "UPDATE queue_events SET head=?1 WHERE revision=1",
                    params!["0".repeat(64)],
                )
                .unwrap();
            assert_eq!(store.inspect(), Err(QueueError::Corrupt));
        }
    }
}

/// Fixed synthetic queue custody rehearsal: no caller-selected path/content.
pub fn run_synthetic_queue_custody() -> Result<Projection, QueueError> {
    #[cfg(unix)]
    {
        persisted::fixture()
    }
    #[cfg(not(unix))]
    {
        Err(QueueError::Unavailable)
    }
}

#[cfg(target_os = "linux")]
pub(crate) use persisted::SyntheticQueueSession;
