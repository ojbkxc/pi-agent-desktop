//! Versioned, bounded synthetic replay evidence. Not authentication,
//! authorization, anti-rollback, a live query endpoint, or dispatch authority.
use crate::{
    baseline_v2_store::{event_hash, Genesis},
    MAX_EVENTS, MAX_EVENT_BYTES, MAX_LOG_BYTES,
};
use serde::{Deserialize, Serialize};
use team_domain::baseline_v2::{Event, Plan, TaskState, Team};

pub const MAX_RECEIPT_BYTES: usize = 20 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ScopeV2 {
    pub fixture_id: String,
    pub team_id: String,
    pub incarnation_id: String,
    pub plan_sha256: String,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TaskReceiptV2 {
    pub task_id: String,
    pub owner_id: String,
    pub state: TaskState,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReplayReceiptV2 {
    pub schema_version: u16,
    pub kind: String,
    pub scope: ScopeV2,
    pub plan: Plan,
    pub revision: u64,
    pub head_sha256: String,
    pub events: Vec<Event>,
    pub task_states: Vec<TaskReceiptV2>,
    pub occupied_slots: usize,
    pub import_authorized: bool,
    pub execution_authorized: bool,
}
/// Independently supplied expected committed head; never derive this pin
/// from the untrusted receipt itself. It does not authenticate an actor.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExpectedHeadV2 {
    pub revision: u64,
    pub head_sha256: String,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReceiptError {
    InvalidWire,
    LimitExceeded,
    ScopeMismatch,
    HeadMismatch,
    InvalidReplay,
    DerivedStateMismatch,
}

fn scope(genesis: &Genesis) -> ScopeV2 {
    let plan = genesis.plan();
    ScopeV2 {
        fixture_id: plan.fixture_id.clone(),
        team_id: plan.team_id.clone(),
        incarnation_id: plan.incarnation_id.clone(),
        plan_sha256: genesis.plan_sha256().into(),
    }
}

pub(crate) fn from_replay(
    genesis: &Genesis,
    team: &Team,
    head_sha256: String,
    events: Vec<Event>,
) -> Result<ReplayReceiptV2, ReceiptError> {
    if team.plan() != genesis.plan() || team.revision() != events.len() as u64 {
        return Err(ReceiptError::InvalidReplay);
    }
    let task_states = team
        .plan()
        .tasks
        .iter()
        .map(|task| {
            let state = team
                .task_state(&task.task_id)
                .ok_or(ReceiptError::InvalidReplay)?
                .clone();
            Ok(TaskReceiptV2 {
                task_id: task.task_id.clone(),
                owner_id: task.owner_id.clone(),
                state,
            })
        })
        .collect::<Result<_, ReceiptError>>()?;
    Ok(ReplayReceiptV2 {
        schema_version: 2,
        kind: "synthetic-v2-replay-receipt".into(),
        scope: scope(genesis),
        plan: team.plan().clone(),
        revision: team.revision(),
        head_sha256,
        events,
        task_states,
        occupied_slots: team.occupied_slots(),
        import_authorized: false,
        execution_authorized: false,
    })
}

/// Verify exact compact canonical text, independently pinned scope and head,
/// full V2 replay and derived state. Never calls an external host or writes.
pub fn verify_receipt_json(
    raw: &str,
    genesis: &Genesis,
    expected: &ExpectedHeadV2,
) -> Result<ReplayReceiptV2, ReceiptError> {
    if raw.len() > MAX_RECEIPT_BYTES {
        return Err(ReceiptError::LimitExceeded);
    }
    let receipt: ReplayReceiptV2 =
        serde_json::from_str(raw).map_err(|_| ReceiptError::InvalidWire)?;
    if serde_json::to_string(&receipt).map_err(|_| ReceiptError::InvalidWire)? != raw
        || receipt.schema_version != 2
        || receipt.kind != "synthetic-v2-replay-receipt"
        || receipt.import_authorized
        || receipt.execution_authorized
    {
        return Err(ReceiptError::InvalidWire);
    }
    if receipt.scope != scope(genesis) || &receipt.plan != genesis.plan() {
        return Err(ReceiptError::ScopeMismatch);
    }
    if receipt.events.len() > MAX_EVENTS {
        return Err(ReceiptError::LimitExceeded);
    }
    if receipt.revision != expected.revision || receipt.head_sha256 != expected.head_sha256 {
        return Err(ReceiptError::HeadMismatch);
    }
    if receipt.revision != receipt.events.len() as u64 {
        return Err(ReceiptError::InvalidReplay);
    }
    let mut bytes = 0usize;
    let mut head = genesis.plan_sha256().to_owned();
    for event in &receipt.events {
        let payload = serde_json::to_string(event).map_err(|_| ReceiptError::InvalidWire)?;
        if payload.len() > MAX_EVENT_BYTES {
            return Err(ReceiptError::LimitExceeded);
        }
        bytes = bytes
            .checked_add(payload.len())
            .filter(|sum| *sum <= MAX_LOG_BYTES)
            .ok_or(ReceiptError::LimitExceeded)?;
        head = event_hash(&head, &payload);
    }
    if head != receipt.head_sha256 {
        return Err(ReceiptError::HeadMismatch);
    }
    let team = Team::replay(
        genesis.plan(),
        receipt.plan.clone(),
        receipt.events.iter().cloned(),
    )
    .map_err(|_| ReceiptError::InvalidReplay)?;
    let derived = from_replay(genesis, &team, head, receipt.events.clone())?;
    if derived != receipt {
        return Err(ReceiptError::DerivedStateMismatch);
    }
    Ok(receipt)
}
