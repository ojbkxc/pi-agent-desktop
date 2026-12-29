//! Conservative synthetic-only assessment of a *proposed* baseline.
//! No store writer, no event replay/import, no IPC, and no staging attestation.
//! Caller must supply a known isolated synthetic database, never a user path.
use crate::{reader, Genesis, MAX_BATCH_COMMANDS};
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
};
use team_domain::{wire::decode_envelope_json, Command};

const MAX_INPUT: usize = 4 * 1024 * 1024;
const MAX_ROSTER: usize = 8192;

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RosterMetadata {
    pub source_worker_id: String,
    pub synthetic_worker_id: String,
}
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TaskMetadata {
    pub source_task_id: String,
    pub synthetic_task_id: String,
    pub origin: String,
    pub dependency_ids: Vec<String>,
}
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SourceMetadata {
    pub team_id: String,
    pub incarnation_id: String,
    pub plan_revision: u64,
    pub ticket_revision: u64,
    pub ticket_generation: u64,
    pub manifest_sha256: String,
    pub verifier_id: String,
    pub freeze_evidence_id: String,
    pub provenance: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Target {
    team_id: String,
    incarnation_id: String,
    initial_revision: u64,
    capacity: usize,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Input {
    schema_version: u16,
    kind: String,
    fixture_id: String,
    source: SourceMetadata,
    target: Target,
    roster_metadata: Vec<RosterMetadata>,
    task_metadata: Vec<TaskMetadata>,
    registration_drafts: Vec<Box<RawValue>>,
    import_authorized: bool,
    execution_authorized: bool,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AdmissionError {
    InvalidInput,
    LimitExceeded,
    TargetMismatch,
    TargetUnavailable,
    TargetNotFresh,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AdmissionReport {
    pub schema_version: u16,
    pub kind: &'static str,
    pub status: &'static str,
    pub fixture_id: String,
    pub source: SourceMetadata,
    pub source_evidence: &'static str,
    pub observed_target_team_id: String,
    pub observed_target_incarnation_id: String,
    pub observed_target_revision: u64,
    pub roster_metadata: Vec<RosterMetadata>,
    pub task_metadata: Vec<TaskMetadata>,
    pub proposed_registration_count: usize,
    pub registration_subset_supported: bool,
    pub blockers: Vec<&'static str>,
    pub import_authorized: bool,
    pub execution_authorized: bool,
}

fn token(value: &str, max: usize) -> bool {
    !value.is_empty()
        && value.len() <= max
        && value.as_bytes()[0].is_ascii_alphanumeric()
        && value
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
}
fn id(value: &str) -> bool {
    // Match the stricter baseline planner (Unicode White_Space + BOM).
    !value.is_empty()
        && value.len() <= 256
        && !value.chars().any(char::is_control)
        && !value.starts_with(|c: char| c.is_whitespace() || c == '\u{feff}')
        && !value.ends_with(|c: char| c.is_whitespace() || c == '\u{feff}')
}

/// Inspect the exact isolated synthetic target through the existing read-only
/// SQLite verifier. Even a structurally valid registration-only proposal is
/// blocked: the source pin is not a native verification and the read snapshot
/// is not a lock/reservation. No call to TeamStore::apply or create.
pub fn assess(
    raw: &str,
    trusted_fixture_id: &str,
    expected_manifest_sha256: &str,
    expected_source_incarnation_id: &str,
    database: &Path,
    expected: &Genesis,
) -> Result<AdmissionReport, AdmissionError> {
    use AdmissionError::*;
    if raw.len() > MAX_INPUT {
        return Err(LimitExceeded);
    }
    let input: Input = serde_json::from_str(raw).map_err(|_| InvalidInput)?;
    let fixture = &input.fixture_id;
    let prefix = format!("{fixture}:rehearsal-inc:");
    let target = &input.target;
    let source = &input.source;
    let source_prefix = format!("{fixture}-source-inc-");
    if input.schema_version != 2
        || input.kind != "synthetic-baseline-admission"
        || fixture != trusted_fixture_id
        || !fixture
            .strip_prefix("fixture-")
            .is_some_and(|s| token(s, 48))
        || source.team_id != format!("{fixture}-source-team")
        || source.incarnation_id != expected_source_incarnation_id
        || !source
            .incarnation_id
            .strip_prefix(&source_prefix)
            .is_some_and(|s| token(s, 40))
        || source.plan_revision > team_domain::wire::MAX_SAFE_REVISION
        || source.ticket_revision > team_domain::wire::MAX_SAFE_REVISION
        || source.ticket_generation > team_domain::wire::MAX_SAFE_REVISION
        || !id(&source.verifier_id)
        || !id(&source.freeze_evidence_id)
        || source.provenance != "in-process-verified-staging-report"
        || source.manifest_sha256 != expected_manifest_sha256
        || expected_manifest_sha256.len() != 64
        || !expected_manifest_sha256
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        || input.import_authorized
        || input.execution_authorized
    {
        return Err(InvalidInput);
    }
    if target.team_id != format!("{fixture}:rehearsal-team")
        || !target
            .incarnation_id
            .strip_prefix(&prefix)
            .is_some_and(|s| token(s, 40))
        || target.initial_revision != 0
        || target.capacity != 1
        || expected.team_id != target.team_id
        || expected.incarnation_id != target.incarnation_id
        || expected.capacity != target.capacity
    {
        return Err(TargetMismatch);
    }
    if input.roster_metadata.len() > MAX_ROSTER
        || input.task_metadata.len() > MAX_BATCH_COMMANDS
        || input.registration_drafts.len() > MAX_BATCH_COMMANDS
    {
        return Err(LimitExceeded);
    }
    if input.task_metadata.len() != input.registration_drafts.len() {
        return Err(InvalidInput);
    }
    // Ordinals are derived deterministically from sorted source IDs; reject
    // duplicates and stale/mutated mappings. Worker identities never enter v1.
    let mut roster_sources = BTreeSet::new();
    for (index, worker) in input.roster_metadata.iter().enumerate() {
        if !id(&worker.source_worker_id)
            || !roster_sources.insert(worker.source_worker_id.as_str())
            || worker.synthetic_worker_id != format!("{fixture}:rehearsal-worker:{}", index + 1)
        {
            return Err(InvalidInput);
        }
    }
    // JS compares UTF-16 code units, unlike Rust's default UTF-8 ordering.
    let mut roster_order: Vec<_> = roster_sources.into_iter().collect();
    roster_order.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    if !roster_order.into_iter().eq(input
        .roster_metadata
        .iter()
        .map(|w| w.source_worker_id.as_str()))
    {
        return Err(InvalidInput);
    }
    let mut source_tasks = BTreeMap::new();
    for task in &input.task_metadata {
        if !id(&task.source_task_id)
            || !matches!(task.origin.as_str(), "plan" | "ticket")
            || source_tasks
                .insert(
                    task.source_task_id.as_str(),
                    task.synthetic_task_id.as_str(),
                )
                .is_some()
        {
            return Err(InvalidInput);
        }
    }
    let mut ordered: Vec<_> = source_tasks.into_iter().collect();
    ordered.sort_by(|a, b| a.0.encode_utf16().cmp(b.0.encode_utf16()));
    for (index, (_, mapped)) in ordered.iter().enumerate() {
        if *mapped != format!("{fixture}:rehearsal-task:{}", index + 1) {
            return Err(InvalidInput);
        }
    }
    let mut seen = BTreeMap::new();
    let mut has_dependencies = false;
    for (index, (task, draft)) in input
        .task_metadata
        .iter()
        .zip(&input.registration_drafts)
        .enumerate()
    {
        let envelope = decode_envelope_json(draft.get()).map_err(|_| InvalidInput)?;
        if envelope.team_id != target.team_id
            || envelope.incarnation_id != target.incarnation_id
            || envelope.expected_revision != index as u64
            || envelope.command_id != format!("{}:register:{}", target.incarnation_id, index + 1)
            || !matches!(envelope.command,Command::RegisterTask{ref task_id} if *task_id==task.synthetic_task_id)
        {
            return Err(InvalidInput);
        }
        let mut deps = BTreeSet::new();
        for dep in &task.dependency_ids {
            if !deps.insert(dep.as_str()) || seen.get(dep.as_str()) != Some(&task.origin.as_str()) {
                return Err(InvalidInput);
            }
        }
        has_dependencies |= !deps.is_empty();
        if seen
            .insert(task.synthetic_task_id.as_str(), task.origin.as_str())
            .is_some()
        {
            return Err(InvalidInput);
        }
    }
    let projection = reader::inspect(database, expected).map_err(|e| match e {
        reader::InspectError::IdentityMismatch => TargetMismatch,
        _ => TargetUnavailable,
    })?;
    if projection.revision != Some(0) || !projection.workers.is_empty() {
        return Err(TargetNotFresh);
    }
    let mut blockers = vec![
        "synthetic-only",
        "native-source-evidence-unverified",
        "target-snapshot-not-reservation",
    ];
    if !input.roster_metadata.is_empty() {
        blockers.push("worker-roster-unsupported");
    }
    if has_dependencies {
        blockers.push("task-dependencies-unsupported");
    }
    Ok(AdmissionReport {
        schema_version: 2,
        kind: "synthetic-baseline-admission-report",
        status: "blocked",
        fixture_id: input.fixture_id,
        source: input.source,
        source_evidence: "not-verified-by-native",
        observed_target_team_id: projection.team_id,
        observed_target_incarnation_id: target.incarnation_id.clone(),
        observed_target_revision: 0,
        proposed_registration_count: input.registration_drafts.len(),
        registration_subset_supported: input.roster_metadata.is_empty()
            && !has_dependencies
            && !input.registration_drafts.is_empty(),
        roster_metadata: input.roster_metadata,
        task_metadata: input.task_metadata,
        blockers,
        import_authorized: false,
        execution_authorized: false,
    })
}
