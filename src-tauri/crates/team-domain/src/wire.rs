//! Strict v1 projection and native command/event wire codec.
//! Legacy/null identities are preserved and never authorize a domain mutation.
use crate::{
    valid_id, Acceptance, Activity, AttemptRef, Command, Delivery, Envelope, Event, Host, Team,
    SCHEMA_VERSION,
};
use serde::{de, Deserialize, Deserializer, Serialize};
use std::collections::BTreeSet;
use std::fmt;

/// JavaScript Number.MAX_SAFE_INTEGER.
pub const MAX_SAFE_REVISION: u64 = 9_007_199_254_740_991;

#[derive(Debug)]
pub enum WireError {
    Json(serde_json::Error),
    Contract(String),
}

impl fmt::Display for WireError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Json(e) => write!(f, "invalid team wire JSON: {e}"),
            Self::Contract(e) => write!(f, "invalid team wire contract: {e}"),
        }
    }
}

impl std::error::Error for WireError {}

impl From<serde_json::Error> for WireError {
    fn from(value: serde_json::Error) -> Self {
        Self::Json(value)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryState {
    Unknown,
    Pending,
    Sent,
    NotSent,
    Uncertain,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HostState {
    Unknown,
    Alive,
    Unreachable,
    Exited,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ActivityState {
    Unknown,
    Idle,
    Working,
    Blocked,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AcceptanceState {
    Unknown,
    Pending,
    Accepted,
    Rejected,
}

// deserialize_with deliberately makes Option fields required, while preserving
// explicit null. Bare Option fields would accept absent keys, unlike the TS decoder.
fn nullable<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer)
}

// JSON numbers are decoded as JS Numbers by the TS boundary. Accept numerical
// integer spellings such as 1.0 and 1e0, but never out-of-range revisions.
fn safe_integer<E: de::Error>(number: serde_json::Number) -> Result<u64, E> {
    let number = number
        .as_f64()
        .ok_or_else(|| E::custom("expected a safe integer"))?;
    if number.is_finite()
        && number >= 0.0
        && number <= MAX_SAFE_REVISION as f64
        && number.fract() == 0.0
    {
        Ok(number as u64)
    } else {
        Err(E::custom("expected a nonnegative JavaScript safe integer"))
    }
}

pub(crate) fn required_version<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<u16, D::Error> {
    let number = serde_json::Number::deserialize(deserializer)?;
    let version = safe_integer::<D::Error>(number)?;
    if version == SCHEMA_VERSION as u64 {
        Ok(SCHEMA_VERSION)
    } else {
        Err(de::Error::custom("unsupported team schema version"))
    }
}

pub(crate) fn required_revision<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<u64, D::Error> {
    safe_integer::<D::Error>(serde_json::Number::deserialize(deserializer)?)
}

fn nullable_revision<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<u64>, D::Error> {
    let number = Option::<serde_json::Number>::deserialize(deserializer)?;
    number.map(safe_integer::<D::Error>).transpose()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkerProjectionV1 {
    pub worker_id: String,
    #[serde(deserialize_with = "nullable")]
    pub task_id: Option<String>,
    #[serde(deserialize_with = "nullable")]
    pub assignment_id: Option<String>,
    #[serde(deserialize_with = "nullable")]
    pub attempt_id: Option<String>,
    pub delivery: DeliveryState,
    pub host: HostState,
    pub activity: ActivityState,
    #[serde(deserialize_with = "nullable")]
    pub result_id: Option<String>,
    pub acceptance: AcceptanceState,
    #[serde(deserialize_with = "nullable")]
    pub reviewer_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TeamExecutionSnapshotV1 {
    #[serde(deserialize_with = "required_version")]
    pub schema_version: u16,
    pub team_id: String,
    #[serde(deserialize_with = "nullable")]
    pub incarnation_id: Option<String>,
    #[serde(deserialize_with = "nullable_revision")]
    pub revision: Option<u64>,
    pub workers: Vec<WorkerProjectionV1>,
}

// ECMAScript String.prototype.trim's whitespace and line terminators. Rust's
// str::trim differs for BOM/next-line; use the contract's actual definition.
fn js_whitespace(c: char) -> bool {
    matches!(c,
        '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}'
        | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}'
        | '\u{205f}' | '\u{3000}' | '\u{feff}'
    )
}

fn nonempty(value: &str) -> bool {
    !value.trim_matches(js_whitespace).is_empty()
}

fn invalid(field: impl Into<String>) -> WireError {
    WireError::Contract(field.into())
}

impl TeamExecutionSnapshotV1 {
    /// Semantic checks mirror decodeTeamExecutionSnapshot; use before encoding
    /// any public-struct value and after serde parsing. No fact is synthesized.
    pub fn validate(&self) -> Result<(), WireError> {
        if self.schema_version != SCHEMA_VERSION {
            return Err(invalid("snapshot.schemaVersion: unsupported version"));
        }
        if !nonempty(&self.team_id)
            || self
                .incarnation_id
                .as_deref()
                .is_some_and(|id| !nonempty(id))
        {
            return Err(invalid("snapshot: empty identity"));
        }
        if self
            .revision
            .is_some_and(|revision| revision > MAX_SAFE_REVISION || self.incarnation_id.is_none())
        {
            return Err(invalid(
                "snapshot.revision: invalid revision or missing incarnation",
            ));
        }

        let mut attempts = BTreeSet::new();
        let mut rows = BTreeSet::new();
        for (i, row) in self.workers.iter().enumerate() {
            let field = |message| invalid(format!("workers[{i}]: {message}"));
            if !nonempty(&row.worker_id)
                || [
                    &row.task_id,
                    &row.assignment_id,
                    &row.attempt_id,
                    &row.result_id,
                    &row.reviewer_id,
                ]
                .into_iter()
                .any(|id| id.as_deref().is_some_and(|id| !nonempty(id)))
            {
                return Err(field("empty identity"));
            }
            if row.task_id.is_none() != row.assignment_id.is_none()
                || row.attempt_id.is_some() && row.assignment_id.is_none()
                || self.revision.is_some() && row.attempt_id.is_none()
            {
                return Err(field("inconsistent task/assignment/attempt identity"));
            }
            if matches!(
                row.acceptance,
                AcceptanceState::Accepted | AcceptanceState::Rejected
            ) && (row.attempt_id.is_none()
                || row.result_id.is_none()
                || row.reviewer_id.is_none()
                || row.reviewer_id.as_deref() == Some(row.worker_id.as_str()))
            {
                return Err(field(
                    "independent decision requires identified result and distinct reviewer",
                ));
            }
            if row.acceptance == AcceptanceState::Pending
                && (row.attempt_id.is_none() || row.result_id.is_none())
            {
                return Err(field("pending review requires an identified result"));
            }
            if matches!(
                row.acceptance,
                AcceptanceState::Unknown | AcceptanceState::Pending
            ) && row.reviewer_id.is_some()
            {
                return Err(field("no completed decision from the reviewer"));
            }
            if !rows.insert((
                &row.worker_id,
                &row.task_id,
                &row.assignment_id,
                &row.attempt_id,
            )) || row
                .attempt_id
                .as_ref()
                .is_some_and(|id| !attempts.insert(id))
            {
                return Err(field("duplicate row or attempt identity"));
            }
        }
        Ok(())
    }
}

/// Strict decoder for untrusted JSON projections. Duplicate keys and extra
/// fields are rejected at deserialization, and explicit null is not omitted.
pub fn validate_projection_json(input: &str) -> Result<TeamExecutionSnapshotV1, WireError> {
    let snapshot: TeamExecutionSnapshotV1 = serde_json::from_str(input)?;
    snapshot.validate()?;
    Ok(snapshot)
}

pub fn encode_projection_json(snapshot: &TeamExecutionSnapshotV1) -> Result<String, WireError> {
    snapshot.validate()?;
    Ok(serde_json::to_string(snapshot)?)
}

/// Read-only projection of a native aggregate. This preserves each independent
/// fact and deterministic attempt ordering; absence never becomes acceptance.
pub fn project_team(team: &Team) -> Result<TeamExecutionSnapshotV1, WireError> {
    let workers = team
        .attempts()
        .map(|attempt| WorkerProjectionV1 {
            worker_id: attempt.identity.worker_id.clone(),
            task_id: Some(attempt.identity.task_id.clone()),
            assignment_id: Some(attempt.identity.assignment_id.clone()),
            attempt_id: Some(attempt.identity.attempt_id.clone()),
            delivery: match attempt.delivery {
                Delivery::Pending => DeliveryState::Pending,
                Delivery::Sent => DeliveryState::Sent,
                Delivery::NotSent => DeliveryState::NotSent,
                Delivery::Uncertain => DeliveryState::Uncertain,
            },
            host: match attempt.host {
                Host::Unknown => HostState::Unknown,
                Host::Alive => HostState::Alive,
                Host::Unreachable => HostState::Unreachable,
                Host::Exited => HostState::Exited,
            },
            activity: match attempt.activity {
                Activity::Unknown => ActivityState::Unknown,
                Activity::Idle => ActivityState::Idle,
                Activity::Working => ActivityState::Working,
                Activity::Blocked => ActivityState::Blocked,
            },
            result_id: attempt.result_id.clone(),
            acceptance: match attempt.acceptance {
                Acceptance::Unknown => AcceptanceState::Unknown,
                Acceptance::Pending => AcceptanceState::Pending,
                Acceptance::Accepted => AcceptanceState::Accepted,
                Acceptance::Rejected => AcceptanceState::Rejected,
            },
            reviewer_id: attempt.reviewer_id.clone(),
        })
        .collect();
    let snapshot = TeamExecutionSnapshotV1 {
        schema_version: SCHEMA_VERSION,
        team_id: team.team_id().to_owned(),
        incarnation_id: Some(team.incarnation_id().to_owned()),
        revision: Some(team.revision()),
        workers,
    };
    snapshot.validate()?;
    Ok(snapshot)
}

// Native command/event boundary. Unlike the projection, legacy null IDs are
// forbidden and native identities obey the exact domain ID rules. Shape and
// static consistency do not authenticate the caller or prove an accepted event.
fn checked_id(field: &str, id: &str) -> Result<(), WireError> {
    if valid_id(id) {
        Ok(())
    } else {
        Err(invalid(format!("{field}: invalid native identity")))
    }
}

fn checked_attempt(identity: &AttemptRef) -> Result<(), WireError> {
    checked_id("identity.taskId", &identity.task_id)?;
    checked_id("identity.assignmentId", &identity.assignment_id)?;
    checked_id("identity.attemptId", &identity.attempt_id)?;
    checked_id("identity.workerId", &identity.worker_id)
}

fn validate_envelope(envelope: &Envelope) -> Result<(), WireError> {
    if envelope.schema_version != SCHEMA_VERSION {
        return Err(invalid("envelope.schemaVersion: unsupported version"));
    }
    checked_id("envelope.teamId", &envelope.team_id)?;
    checked_id("envelope.incarnationId", &envelope.incarnation_id)?;
    checked_id("envelope.commandId", &envelope.command_id)?;
    // An accepted event must still fit the JS safe integer domain.
    if envelope.expected_revision >= MAX_SAFE_REVISION {
        return Err(invalid(
            "envelope.expectedRevision: cannot advance within safe revision range",
        ));
    }
    match &envelope.command {
        Command::RegisterTask { task_id } => checked_id("command.taskId", task_id),
        Command::AdmitAttempt { identity }
        | Command::RecordDelivery { identity, .. }
        | Command::ObserveHost { identity, .. }
        | Command::ObserveActivity { identity, .. }
        | Command::RequestCancel { identity }
        | Command::ReconcileAttempt { identity, .. } => checked_attempt(identity),
        Command::ReportResult {
            identity,
            result_id,
        } => {
            checked_attempt(identity)?;
            checked_id("command.resultId", result_id)
        }
        Command::AcceptResult {
            identity,
            result_id,
            reviewer_id,
        }
        | Command::RejectResult {
            identity,
            result_id,
            reviewer_id,
        } => {
            checked_attempt(identity)?;
            checked_id("command.resultId", result_id)?;
            checked_id("command.reviewerId", reviewer_id)
        }
    }
}

fn validate_event(event: &Event) -> Result<(), WireError> {
    validate_envelope(&event.envelope)?;
    if event.revision != event.envelope.expected_revision + 1 {
        return Err(invalid(
            "event.revision: must equal expectedRevision plus one",
        ));
    }
    Ok(())
}

/// Decode a native command envelope without executing or granting authority.
/// The caller must apply it through Team::apply to enforce transition semantics.
pub fn decode_envelope_json(input: &str) -> Result<Envelope, WireError> {
    let envelope: Envelope = serde_json::from_str(input)?;
    validate_envelope(&envelope)?;
    Ok(envelope)
}

pub fn encode_envelope_json(envelope: &Envelope) -> Result<String, WireError> {
    validate_envelope(envelope)?;
    Ok(serde_json::to_string(envelope)?)
}

/// Decode a typed event, not evidence it was accepted. Check a persisted log
/// with Team::replay in authoritative genesis context before trusting it.
pub fn decode_event_json(input: &str) -> Result<Event, WireError> {
    let event: Event = serde_json::from_str(input)?;
    validate_event(&event)?;
    Ok(event)
}

pub fn encode_event_json(event: &Event) -> Result<String, WireError> {
    validate_event(event)?;
    Ok(serde_json::to_string(event)?)
}
