//! Pure, deterministic team-domain experiment. Not the live scheduler or store.
//! The adapter must authenticate actors, persist events before external effects,
//! and supply evidence for this aggregate; no host/network access lives here.
use std::collections::BTreeMap;

pub const SCHEMA_VERSION: u16 = 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "wire", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "wire", serde(rename_all = "snake_case"))]
pub enum Delivery {
    Pending,
    Sent,
    NotSent,
    Uncertain,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "wire", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "wire", serde(rename_all = "snake_case"))]
pub enum Host {
    Unknown,
    Alive,
    Unreachable,
    Exited,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "wire", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "wire", serde(rename_all = "snake_case"))]
pub enum Activity {
    Unknown,
    Idle,
    Working,
    Blocked,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Acceptance {
    Unknown,
    Pending,
    Accepted,
    Rejected,
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "wire", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "wire", serde(rename_all = "camelCase", deny_unknown_fields))]
pub struct AttemptRef {
    pub task_id: String,
    pub assignment_id: String,
    pub attempt_id: String,
    pub worker_id: String,
}

/// Independent fields, never derived from one another. `closed` means the
/// attempt no longer consumes capacity; it says nothing about accepted results.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Attempt {
    pub identity: AttemptRef,
    pub delivery: Delivery,
    pub host: Host,
    pub activity: Activity,
    pub result_id: Option<String>,
    pub acceptance: Acceptance,
    pub reviewer_id: Option<String>,
    pub cancel_requested: bool,
    pub closed: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "wire", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "wire", serde(rename_all = "snake_case"))]
pub enum Reconciliation {
    /// Independent proof that admission never caused an external dispatch.
    NotSent,
    /// An operator confirmed the attempt's host actually exited.
    Exited,
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "wire", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(
    feature = "wire",
    serde(
        tag = "type",
        rename_all = "snake_case",
        rename_all_fields = "camelCase",
        deny_unknown_fields
    )
)]
pub enum Command {
    RegisterTask {
        task_id: String,
    },
    AdmitAttempt {
        identity: AttemptRef,
    },
    RecordDelivery {
        identity: AttemptRef,
        delivery: Delivery,
    },
    ObserveHost {
        identity: AttemptRef,
        host: Host,
    },
    ObserveActivity {
        identity: AttemptRef,
        activity: Activity,
    },
    ReportResult {
        identity: AttemptRef,
        result_id: String,
    },
    AcceptResult {
        identity: AttemptRef,
        result_id: String,
        reviewer_id: String,
    },
    RejectResult {
        identity: AttemptRef,
        result_id: String,
        reviewer_id: String,
    },
    RequestCancel {
        identity: AttemptRef,
    },
    ReconcileAttempt {
        identity: AttemptRef,
        disposition: Reconciliation,
    },
}

/// Version/identity/revision are checked before a command changes state.
/// The command_id is stable across retries; reusing it with a different
/// payload is a conflict, including attempts to target another incarnation.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "wire", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "wire", serde(rename_all = "camelCase", deny_unknown_fields))]
pub struct Envelope {
    #[cfg_attr(feature = "wire", serde(deserialize_with = "wire::required_version"))]
    pub schema_version: u16,
    pub team_id: String,
    pub incarnation_id: String,
    #[cfg_attr(feature = "wire", serde(deserialize_with = "wire::required_revision"))]
    pub expected_revision: u64,
    pub command_id: String,
    pub command: Command,
}

/// A versioned accepted transition. Replay verifies revision and identity as
/// well as the command's invariants. The optional wire feature encodes it;
/// this aggregate itself is not a durable log.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "wire", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "wire", serde(rename_all = "camelCase", deny_unknown_fields))]
pub struct Event {
    #[cfg_attr(feature = "wire", serde(deserialize_with = "wire::required_revision"))]
    pub revision: u64,
    pub envelope: Envelope,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ApplyOutcome {
    Applied(Event),
    Duplicate { revision: u64 },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Error {
    InvalidIdentity,
    UnsupportedVersion,
    RevisionConflict { current: u64 },
    RevisionExhausted,
    DuplicateCommandConflict,
    UnknownTask,
    DuplicateTask,
    DuplicateAttempt,
    IdentityCollision,
    UnknownAttempt,
    CapacityExceeded,
    WorkerBusy,
    TaskBusy,
    TaskAccepted,
    ResultPending,
    InvalidTransition,
    SelfAcceptance,
    ReplayConflict,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Task {
    current_attempt_id: Option<String>,
    accepted_result_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Team {
    team_id: String,
    incarnation_id: String,
    revision: u64,
    capacity: usize,
    occupied_slots: usize,
    tasks: BTreeMap<String, Task>,
    attempts: BTreeMap<String, Attempt>,
    /// Assignment IDs belong to exactly one task and worker. A new attempt for the same
    /// assignment may be admitted only after its prior attempt is reconciled.
    assignments: BTreeMap<String, (String, String)>,
    active_workers: BTreeMap<String, String>,
    /// Result ID belongs to exactly one attempt.
    results: BTreeMap<String, String>,
    /// Retain idempotency evidence until a future durable compaction protocol.
    applied: BTreeMap<String, Event>,
}

fn valid_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 256
        && !value.chars().any(char::is_control)
        // ECMAScript also trims BOM; do not admit an all-BOM or
        // BOM-wrapped identity that cannot round-trip through the v1 view.
        && value.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}') == value
}

impl AttemptRef {
    fn valid(&self) -> bool {
        [
            &self.task_id,
            &self.assignment_id,
            &self.attempt_id,
            &self.worker_id,
        ]
        .iter()
        .all(|value| valid_id(value))
    }
}

impl Team {
    pub fn new(team_id: String, incarnation_id: String, capacity: usize) -> Result<Self, Error> {
        if !valid_id(&team_id) || !valid_id(&incarnation_id) || capacity == 0 {
            return Err(Error::InvalidIdentity);
        }
        Ok(Self {
            team_id,
            incarnation_id,
            revision: 0,
            capacity,
            occupied_slots: 0,
            tasks: BTreeMap::new(),
            attempts: BTreeMap::new(),
            assignments: BTreeMap::new(),
            active_workers: BTreeMap::new(),
            results: BTreeMap::new(),
            applied: BTreeMap::new(),
        })
    }

    pub fn team_id(&self) -> &str {
        &self.team_id
    }
    pub fn incarnation_id(&self) -> &str {
        &self.incarnation_id
    }
    pub fn revision(&self) -> u64 {
        self.revision
    }
    pub fn occupied_slots(&self) -> usize {
        self.occupied_slots
    }
    pub fn capacity(&self) -> usize {
        self.capacity
    }
    /// Read-only deterministic attempt history, including unresolved receipts.
    pub fn attempts(&self) -> impl Iterator<Item = &Attempt> {
        self.attempts.values()
    }
    pub fn attempt(&self, attempt_id: &str) -> Option<&Attempt> {
        self.attempts.get(attempt_id)
    }
    pub fn accepted_result(&self, task_id: &str) -> Option<&str> {
        self.tasks.get(task_id)?.accepted_result_id.as_deref()
    }

    pub fn apply(&mut self, envelope: Envelope) -> Result<ApplyOutcome, Error> {
        if envelope.schema_version != SCHEMA_VERSION {
            return Err(Error::UnsupportedVersion);
        }
        if envelope.team_id != self.team_id
            || envelope.incarnation_id != self.incarnation_id
            || !valid_id(&envelope.command_id)
        {
            return Err(Error::InvalidIdentity);
        }
        if let Some(old) = self.applied.get(&envelope.command_id) {
            return if old.envelope == envelope {
                Ok(ApplyOutcome::Duplicate {
                    revision: old.revision,
                })
            } else {
                Err(Error::DuplicateCommandConflict)
            };
        }
        if envelope.expected_revision != self.revision {
            return Err(Error::RevisionConflict {
                current: self.revision,
            });
        }
        let revision = self
            .revision
            .checked_add(1)
            .ok_or(Error::RevisionExhausted)?;
        self.transition(&envelope.command)?;
        self.revision = revision;
        let event = Event { revision, envelope };
        self.applied
            .insert(event.envelope.command_id.clone(), event.clone());
        Ok(ApplyOutcome::Applied(event))
    }

    /// Replay a complete ordered accepted log from explicit genesis parameters.
    /// Duplicate or skipped events fail instead of being silently dropped.
    pub fn replay(
        team_id: String,
        incarnation_id: String,
        capacity: usize,
        events: impl IntoIterator<Item = Event>,
    ) -> Result<Self, Error> {
        let mut team = Self::new(team_id, incarnation_id, capacity)?;
        for supplied in events {
            if team.revision.checked_add(1) != Some(supplied.revision) {
                return Err(Error::ReplayConflict);
            }
            match team.apply(supplied.envelope.clone())? {
                ApplyOutcome::Applied(actual) if actual == supplied => {}
                _ => return Err(Error::ReplayConflict),
            }
        }
        Ok(team)
    }

    fn attempt_for(&self, identity: &AttemptRef) -> Result<&Attempt, Error> {
        if !identity.valid() {
            return Err(Error::InvalidIdentity);
        }
        let attempt = self
            .attempts
            .get(&identity.attempt_id)
            .ok_or(Error::UnknownAttempt)?;
        if attempt.identity != *identity {
            return Err(Error::InvalidIdentity);
        }
        Ok(attempt)
    }

    fn close(&mut self, attempt: &mut Attempt) {
        if !attempt.closed {
            // Only the active owner can remove its own slot.
            debug_assert_eq!(
                self.active_workers.get(&attempt.identity.worker_id),
                Some(&attempt.identity.attempt_id)
            );
            self.active_workers.remove(&attempt.identity.worker_id);
            self.occupied_slots -= 1;
            attempt.closed = true;
        }
    }

    fn transition(&mut self, command: &Command) -> Result<(), Error> {
        match command {
            Command::RegisterTask { task_id } => {
                if !valid_id(task_id) {
                    return Err(Error::InvalidIdentity);
                }
                if self.tasks.contains_key(task_id) {
                    return Err(Error::DuplicateTask);
                }
                self.tasks.insert(
                    task_id.clone(),
                    Task {
                        current_attempt_id: None,
                        accepted_result_id: None,
                    },
                );
                return Ok(());
            }
            Command::AdmitAttempt { identity } => {
                if !identity.valid() {
                    return Err(Error::InvalidIdentity);
                }
                if self.attempts.contains_key(&identity.attempt_id) {
                    return Err(Error::DuplicateAttempt);
                }
                if let Some((task_id, worker_id)) = self.assignments.get(&identity.assignment_id) {
                    if task_id != &identity.task_id || worker_id != &identity.worker_id {
                        return Err(Error::IdentityCollision);
                    }
                }
                let task = self
                    .tasks
                    .get(&identity.task_id)
                    .ok_or(Error::UnknownTask)?;
                if task.accepted_result_id.is_some() {
                    return Err(Error::TaskAccepted);
                }
                if let Some(attempt_id) = &task.current_attempt_id {
                    let previous = &self.attempts[attempt_id];
                    if !previous.closed {
                        return Err(Error::TaskBusy);
                    }
                    if previous.acceptance == Acceptance::Pending {
                        return Err(Error::ResultPending);
                    }
                }
                if self.active_workers.contains_key(&identity.worker_id) {
                    return Err(Error::WorkerBusy);
                }
                if self.occupied_slots >= self.capacity {
                    return Err(Error::CapacityExceeded);
                }
                self.assignments.insert(
                    identity.assignment_id.clone(),
                    (identity.task_id.clone(), identity.worker_id.clone()),
                );
                self.active_workers
                    .insert(identity.worker_id.clone(), identity.attempt_id.clone());
                self.occupied_slots += 1;
                self.tasks
                    .get_mut(&identity.task_id)
                    .expect("validated task")
                    .current_attempt_id = Some(identity.attempt_id.clone());
                self.attempts.insert(
                    identity.attempt_id.clone(),
                    Attempt {
                        identity: identity.clone(),
                        delivery: Delivery::Pending,
                        host: Host::Unknown,
                        activity: Activity::Unknown,
                        result_id: None,
                        acceptance: Acceptance::Unknown,
                        reviewer_id: None,
                        cancel_requested: false,
                        closed: false,
                    },
                );
                return Ok(());
            }
            _ => {}
        }
        let identity = match command {
            Command::RecordDelivery { identity, .. }
            | Command::ObserveHost { identity, .. }
            | Command::ObserveActivity { identity, .. }
            | Command::ReportResult { identity, .. }
            | Command::AcceptResult { identity, .. }
            | Command::RejectResult { identity, .. }
            | Command::RequestCancel { identity }
            | Command::ReconcileAttempt { identity, .. } => identity,
            _ => unreachable!("task commands handled above"),
        };
        let mut attempt = self.attempt_for(identity)?.clone();
        // Validate all transitions on a copy before changing aggregate state.
        match command {
            Command::RecordDelivery { delivery, .. } => {
                if attempt.closed
                    || !matches!(attempt.delivery, Delivery::Pending | Delivery::Uncertain)
                    || *delivery == Delivery::Pending
                {
                    return Err(Error::InvalidTransition);
                }
                if *delivery == Delivery::NotSent {
                    if attempt.host != Host::Unknown
                        || attempt.activity != Activity::Unknown
                        || attempt.result_id.is_some()
                    {
                        return Err(Error::InvalidTransition);
                    }
                    self.close(&mut attempt);
                }
                attempt.delivery = *delivery;
            }
            Command::ObserveHost { host, .. } => {
                if attempt.closed || *host == Host::Unknown || attempt.host == Host::Exited {
                    return Err(Error::InvalidTransition);
                }
                // Exited is terminal evidence, not proof of accepted output or of
                // what happened during a delivery crash. Explicit close required.
                attempt.host = *host;
            }
            Command::ObserveActivity { activity, .. } => {
                if attempt.closed || attempt.host == Host::Exited {
                    return Err(Error::InvalidTransition);
                }
                attempt.activity = *activity;
            }
            Command::ReportResult { result_id, .. } => {
                if attempt.closed || attempt.result_id.is_some() || !valid_id(result_id) {
                    return Err(Error::InvalidTransition);
                }
                if self.results.contains_key(result_id) {
                    return Err(Error::IdentityCollision);
                }
                attempt.result_id = Some(result_id.clone());
                attempt.acceptance = Acceptance::Pending;
                self.results
                    .insert(result_id.clone(), identity.attempt_id.clone());
            }
            Command::AcceptResult {
                result_id,
                reviewer_id,
                ..
            }
            | Command::RejectResult {
                result_id,
                reviewer_id,
                ..
            } => {
                if !valid_id(reviewer_id) {
                    return Err(Error::InvalidIdentity);
                }
                if reviewer_id == &identity.worker_id {
                    return Err(Error::SelfAcceptance);
                }
                let task = &self.tasks[&identity.task_id];
                if task.current_attempt_id.as_deref() != Some(identity.attempt_id.as_str())
                    || task.accepted_result_id.is_some()
                    || attempt.acceptance != Acceptance::Pending
                    || attempt.result_id.as_deref() != Some(result_id.as_str())
                {
                    return Err(Error::InvalidTransition);
                }
                let accepted = matches!(command, Command::AcceptResult { .. });
                attempt.acceptance = if accepted {
                    Acceptance::Accepted
                } else {
                    Acceptance::Rejected
                };
                attempt.reviewer_id = Some(reviewer_id.clone());
                if accepted {
                    self.tasks
                        .get_mut(&identity.task_id)
                        .expect("validated task")
                        .accepted_result_id = Some(result_id.clone());
                }
            }
            Command::RequestCancel { .. } => {
                if attempt.closed || attempt.cancel_requested {
                    return Err(Error::InvalidTransition);
                }
                attempt.cancel_requested = true;
            }
            Command::ReconcileAttempt { disposition, .. } => {
                if attempt.closed {
                    return Err(Error::InvalidTransition);
                }
                match disposition {
                    Reconciliation::NotSent => {
                        if !matches!(attempt.delivery, Delivery::Pending | Delivery::Uncertain)
                            || attempt.host != Host::Unknown
                            || attempt.result_id.is_some()
                            || attempt.activity != Activity::Unknown
                        {
                            return Err(Error::InvalidTransition);
                        }
                        attempt.delivery = Delivery::NotSent;
                    }
                    Reconciliation::Exited => {
                        if attempt.host != Host::Exited {
                            return Err(Error::InvalidTransition);
                        }
                    }
                }
                self.close(&mut attempt);
            }
            _ => unreachable!("task commands handled above"),
        }
        self.attempts.insert(identity.attempt_id.clone(), attempt);
        Ok(())
    }
}

/// Optional versioned projection and command/event codec. No execution or I/O.
#[cfg(feature = "wire")]
pub mod wire;

/// Independent synthetic roster/dependency domain; never the v1 runtime.
pub mod baseline_v2;
