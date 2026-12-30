//! Standalone conversation lifecycle evidence, not a model/worker executor.
//! The durable journal is private to generated synthetic fixtures; no live
//! path/API, provider, actual user session or automatic recovery is exposed.
mod journal;
#[cfg(feature = "synthetic-http")]
pub mod provider_http;
pub mod provider_stream;
pub mod queue_custody;
#[cfg(target_os = "linux")]
mod transport;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};

pub const MAX_COMMAND_BYTES: usize = 8192;
const MAX_EVENTS: u64 = 2048;
const MAX_LOG_BYTES: usize = 4 * 1024 * 1024;
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Scope {
    pub session_id: String,
    pub incarnation_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    Completed,
    Failed,
    Cancelled,
    NotStarted,
}

/// First private provider step's observed transport disposition, never run
/// settlement or permission to execute tools. Actual receipt bytes are
/// returned by the fixture; the journal retains their exact digest.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum ProviderStepDisposition {
    Finished {
        reason: provider_stream::FinishReason,
    },
    ProviderError,
    Unknown,
    NotDispatched,
    NoAcceptedResponse,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProviderStepEvidence {
    pub schema_version: u16,
    pub evidence_id: String,
    pub request_sha256: String,
    pub receipt_sha256: String,
    pub event_count: u32,
    pub disposition: ProviderStepDisposition,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Command {
    Admit {
        input_sha256: String,
    },
    ObserveHostStarted {
        evidence_id: String,
    },
    RequestCancel {},
    ObserveUnknown {
        evidence_id: String,
    },
    ObserveProviderStep {
        evidence: ProviderStepEvidence,
    },
    Settle {
        outcome: Outcome,
        evidence_id: String,
    },
    Reconcile {
        outcome: Outcome,
        evidence_id: String,
    },
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Envelope {
    pub schema_version: u16,
    pub scope: Scope,
    pub request_id: String,
    pub expected_revision: u64,
    pub run_id: String,
    pub attempt_id: String,
    pub command: Command,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    Admitted,
    Running,
    CancelRequested,
    Uncertain,
    Settled,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Run {
    pub run_id: String,
    pub attempt_id: String,
    pub input_sha256: String,
    pub phase: Phase,
    pub host_started: bool,
    pub cancel_requested: bool,
    pub settlement: Option<Outcome>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_step: Option<ProviderStepEvidence>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Projection {
    pub schema_version: u16,
    pub scope: Scope,
    pub revision: u64,
    pub head_sha256: String,
    pub active: Option<Run>,
    pub last_settled: Option<Run>,
    pub execution_authorized: bool,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Event {
    revision: u64,
    envelope: Envelope,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum Receipt {
    Applied { revision: u64 },
    Duplicate { revision: u64 },
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Error {
    InvalidWire,
    InvalidIdentity,
    WrongScope,
    RevisionConflict,
    RequestConflict,
    ActiveRun,
    AttemptMismatch,
    RunReuse,
    InvalidTransition,
    EvidenceConflict,
    LimitExceeded,
    StoreUnavailable,
    CorruptStore,
    OutcomeUnknown,
    CleanupFailed,
}
fn valid_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':'))
}
fn digest(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
}
fn hash(domain: &[u8], parts: &[&[u8]]) -> String {
    let mut d = Sha256::new();
    d.update(domain);
    for part in parts {
        d.update(part);
    }
    format!("{:x}", d.finalize())
}
fn canonical<T: Serialize>(value: &T) -> Result<String, Error> {
    serde_json::to_string(value).map_err(|_| Error::InvalidWire)
}
fn genesis_head(scope: &Scope) -> Result<String, Error> {
    Ok(hash(
        b"pi-independent-run-genesis-v1\0",
        &[canonical(scope)?.as_bytes()],
    ))
}
fn event_head(previous: &str, event: &str) -> String {
    hash(
        b"pi-independent-run-event-v1\0",
        &[previous.as_bytes(), event.as_bytes()],
    )
}

/// Strict typed wire decoding. No arbitrary paths or free-text/model payload.
/// Struct and tagged enum reject duplicate/unknown fields.
pub fn decode_envelope(raw: &str) -> Result<Envelope, Error> {
    if raw.len() > MAX_COMMAND_BYTES {
        return Err(Error::LimitExceeded);
    }
    let e: Envelope = serde_json::from_str(raw).map_err(|_| Error::InvalidWire)?;
    validate_envelope(&e)?;
    Ok(e)
}
fn validate_scope(scope: &Scope) -> Result<(), Error> {
    if !valid_id(&scope.session_id) || !valid_id(&scope.incarnation_id) {
        return Err(Error::InvalidIdentity);
    }
    Ok(())
}
fn validate_envelope(e: &Envelope) -> Result<(), Error> {
    validate_scope(&e.scope)?;
    if e.schema_version != 1
        || !valid_id(&e.request_id)
        || !valid_id(&e.run_id)
        || !valid_id(&e.attempt_id)
        || e.expected_revision > MAX_EVENTS
    {
        return Err(Error::InvalidIdentity);
    }
    match &e.command {
        Command::Admit { input_sha256 } if !digest(input_sha256) => {
            return Err(Error::InvalidIdentity)
        }
        Command::ObserveProviderStep { evidence }
            if evidence.schema_version != 1
                || !valid_id(&evidence.evidence_id)
                || !digest(&evidence.request_sha256)
                || !digest(&evidence.receipt_sha256)
                || evidence.event_count > 128
                || (matches!(
                    evidence.disposition,
                    ProviderStepDisposition::Finished { .. }
                ) && evidence.event_count == 0) =>
        {
            return Err(Error::InvalidIdentity)
        }
        Command::ObserveHostStarted { evidence_id }
        | Command::ObserveUnknown { evidence_id }
        | Command::Settle { evidence_id, .. }
        | Command::Reconcile { evidence_id, .. }
            if !valid_id(evidence_id) =>
        {
            return Err(Error::InvalidIdentity)
        }
        _ => {}
    }
    Ok(())
}
struct State {
    projection: Projection,
    requests: HashMap<String, Event>,
    run_ids: HashSet<String>,
    attempts: HashSet<String>,
    evidence: HashSet<String>,
}
impl State {
    fn new(scope: &Scope) -> Result<Self, Error> {
        validate_scope(scope)?;
        Ok(Self {
            projection: Projection {
                schema_version: 1,
                scope: scope.clone(),
                revision: 0,
                head_sha256: genesis_head(scope)?,
                active: None,
                last_settled: None,
                execution_authorized: false,
            },
            requests: HashMap::new(),
            run_ids: HashSet::new(),
            attempts: HashSet::new(),
            evidence: HashSet::new(),
        })
    }
    /// Exact idempotency before CAS; late transport replay isn't a new event.
    /// Same request ID with any changed field is conflict.
    fn apply(&mut self, e: Envelope) -> Result<(Receipt, Option<Event>), Error> {
        validate_envelope(&e)?;
        if e.scope != self.projection.scope {
            return Err(Error::WrongScope);
        }
        if let Some(prior) = self.requests.get(&e.request_id) {
            return if prior.envelope == e {
                Ok((
                    Receipt::Duplicate {
                        revision: prior.revision,
                    },
                    None,
                ))
            } else {
                Err(Error::RequestConflict)
            };
        }
        if e.expected_revision != self.projection.revision {
            return Err(Error::RevisionConflict);
        }
        if self.projection.revision >= MAX_EVENTS {
            return Err(Error::LimitExceeded);
        }
        self.transition(&e)?;
        let event = Event {
            revision: self.projection.revision + 1,
            envelope: e,
        };
        self.projection.head_sha256 = event_head(&self.projection.head_sha256, &canonical(&event)?);
        self.projection.revision = event.revision;
        self.requests
            .insert(event.envelope.request_id.clone(), event.clone());
        Ok((
            Receipt::Applied {
                revision: event.revision,
            },
            Some(event),
        ))
    }
    fn transition(&mut self, e: &Envelope) -> Result<(), Error> {
        if let Command::Admit { input_sha256 } = &e.command {
            if self.projection.active.is_some() {
                return Err(Error::ActiveRun);
            }
            if self.run_ids.contains(&e.run_id) || self.attempts.contains(&e.attempt_id) {
                return Err(Error::RunReuse);
            }
            self.run_ids.insert(e.run_id.clone());
            self.attempts.insert(e.attempt_id.clone());
            self.projection.active = Some(Run {
                run_id: e.run_id.clone(),
                attempt_id: e.attempt_id.clone(),
                input_sha256: input_sha256.clone(),
                phase: Phase::Admitted,
                host_started: false,
                cancel_requested: false,
                settlement: None,
                provider_step: None,
            });
            return Ok(());
        }
        let run = self
            .projection
            .active
            .as_mut()
            .filter(|r| r.run_id == e.run_id && r.attempt_id == e.attempt_id)
            .ok_or(Error::AttemptMismatch)?;
        let evidence = match &e.command {
            Command::ObserveProviderStep { evidence } => Some(&evidence.evidence_id),
            Command::ObserveHostStarted { evidence_id }
            | Command::ObserveUnknown { evidence_id }
            | Command::Settle { evidence_id, .. }
            | Command::Reconcile { evidence_id, .. } => Some(evidence_id),
            _ => None,
        };
        if evidence.is_some_and(|id| self.evidence.contains(id)) {
            return Err(Error::EvidenceConflict);
        }
        match &e.command {
            Command::Admit { .. } => unreachable!(),
            // A late start after cancellation/uncertainty is evidence, not
            // permission to erase cancel intent or clear uncertainty.
            Command::ObserveHostStarted { .. } => {
                if run.host_started {
                    return Err(Error::InvalidTransition);
                }
                run.host_started = true;
                if run.phase == Phase::Admitted {
                    run.phase = Phase::Running;
                }
            }
            Command::RequestCancel {} => {
                if run.cancel_requested {
                    return Err(Error::InvalidTransition);
                }
                run.cancel_requested = true;
                if run.phase != Phase::Uncertain {
                    run.phase = Phase::CancelRequested;
                }
            }
            Command::ObserveUnknown { .. } => {
                if run.phase == Phase::Uncertain {
                    return Err(Error::InvalidTransition);
                }
                run.phase = Phase::Uncertain;
            }
            Command::ObserveProviderStep { evidence } => {
                if !run.host_started
                    || run.provider_step.is_some()
                    || run.input_sha256 != evidence.request_sha256
                {
                    return Err(Error::InvalidTransition);
                }
                // A genuine provider step finish does not complete the agent;
                // cancellation intent/previous uncertainty are not erased.
                // No automatic dispatch of another provider step is permitted.
                if !matches!(
                    evidence.disposition,
                    ProviderStepDisposition::Finished { .. }
                ) {
                    run.phase = Phase::Uncertain;
                }
                run.provider_step = Some(evidence.clone());
            }
            Command::Settle { outcome, .. } | Command::Reconcile { outcome, .. } => {
                let reconcile = matches!(e.command, Command::Reconcile { .. });
                if reconcile != (run.phase == Phase::Uncertain) {
                    return Err(Error::InvalidTransition);
                }
                // Cancellation intent does not dictate terminal outcome: a
                // genuine completion can race cancel. Unknown does not permit
                // another attempt without independently observed settlement.
                if matches!(outcome, Outcome::Completed) && !run.host_started
                    || matches!(outcome, Outcome::Cancelled) && !run.cancel_requested
                    || matches!(outcome, Outcome::NotStarted) && run.host_started
                {
                    return Err(Error::InvalidTransition);
                }
                run.phase = Phase::Settled;
                run.settlement = Some(outcome.clone());
                self.projection.last_settled = self.projection.active.take();
            }
        }
        if let Some(id) = evidence {
            self.evidence.insert(id.clone());
        }
        Ok(())
    }
}

/// Executable rehearsal returns only actual durable projection after reopen
/// and cleanup. It uses fixed synthetic receipt IDs, not real worker evidence.
pub fn run_synthetic_fixture() -> Result<Projection, Error> {
    journal::run_synthetic_fixture()
}

/// Strict fixed synthetic process transport. No filesystem/path argument,
/// real model, worker, or production writer. Unsupported outside Linux.
#[cfg(target_os = "linux")]
pub fn run_synthetic_transport() -> i32 {
    transport::run()
}
#[cfg(not(target_os = "linux"))]
pub fn run_synthetic_transport() -> i32 {
    2
}

/// Fixed Linux queue custody process transport. No caller paths or live data.
#[cfg(target_os = "linux")]
pub fn run_synthetic_queue_transport() -> i32 {
    transport::run_queue()
}
#[cfg(not(target_os = "linux"))]
pub fn run_synthetic_queue_transport() -> i32 {
    2
}
