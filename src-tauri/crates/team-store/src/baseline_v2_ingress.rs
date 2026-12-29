//! Pure, synthetic-only V2 plan draft ingress. No filesystem, SQLite, session,
//! accepted event, execution, import or migration authority. Input labels are
//! caller declarations, never independently verified source evidence.
use crate::baseline_v2_store::plan_sha256;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use team_domain::baseline_v2::{
    Error as DomainError, Member, Plan, Role, TaskSpec, TaskState, Team,
};

const VERSION: u16 = 2;
const MAX_INPUT: usize = 2 * 1024 * 1024;
const MAX_CANDIDATE: usize = 4 * 1024 * 1024;
const MAX_MEMBERS: usize = 256;
const MAX_TASKS: usize = 1024;
const MAX_EDGES: usize = 8192;
const MAX_SAFE_REVISION: u64 = 9_007_199_254_740_991;
const KIND: &str = "synthetic-v2-plan-ingress";
const REPORT_KIND: &str = "synthetic-v2-plan-candidate";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SourceScope {
    pub team_id: String,
    pub incarnation_id: String,
    pub revision: u64,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TargetScope {
    pub team_id: String,
    pub incarnation_id: String,
    pub initial_revision: u64,
    pub max_concurrent_tasks: usize,
}
/// Independently supplied expected synthetic identities and exact compact
/// input-byte digest. This is not signature verification or source custody.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExpectedIngress {
    pub fixture_id: String,
    pub source: SourceScope,
    pub target: TargetScope,
    pub input_sha256: String,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LegacyStatus {
    Pending,
    Completed,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RosterInput {
    source_member_id: String,
    proposed_role: Role,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TaskInput {
    source_task_id: String,
    owner_source_member_id: String,
    dependency_source_task_ids: Vec<String>,
    legacy_status: LegacyStatus,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Input {
    schema_version: u16,
    kind: String,
    fixture_id: String,
    source: SourceScope,
    target: TargetScope,
    roster: Vec<RosterInput>,
    tasks: Vec<TaskInput>,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum IngressError {
    InvalidWire,
    ScopeMismatch,
    LimitExceeded,
    InvalidIdentity,
    DuplicateMember,
    DuplicateTask,
    InvalidRoleRoster,
    UnknownOwner,
    UnknownDependency,
    DuplicateDependency,
    DependencyCycle,
    InvalidPlan,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberMapping {
    pub source_member_id: String,
    pub target_member_id: String,
    pub proposed_role: Role,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskMapping {
    pub source_task_id: String,
    pub target_task_id: String,
    pub source_owner_id: String,
    pub target_owner_id: String,
    pub source_dependency_ids: Vec<String>,
    pub legacy_status: LegacyStatus,
    pub draft_state: &'static str,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Difference {
    pub code: &'static str,
    pub source_task_id: String,
    pub target_task_id: String,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Candidate {
    pub schema_version: u16,
    pub kind: &'static str,
    pub status: &'static str,
    pub fixture_id: String,
    pub source: SourceScope,
    pub input_sha256: String,
    pub target: TargetScope,
    pub plan: Plan,
    pub plan_sha256: String,
    pub member_mappings: Vec<MemberMapping>,
    pub task_mappings: Vec<TaskMapping>,
    pub differences: Vec<Difference>,
    pub blockers: Vec<&'static str>,
    pub requires_user_confirmation: bool,
    pub import_authorized: bool,
    pub execution_authorized: bool,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Blocked {
    pub schema_version: u16,
    pub kind: &'static str,
    pub status: &'static str,
    pub blockers: Vec<IngressError>,
    pub requires_user_confirmation: bool,
    pub import_authorized: bool,
    pub execution_authorized: bool,
}
#[derive(Debug, Serialize)]
#[serde(untagged)]
pub enum Report {
    Draft(Candidate),
    Blocked(Blocked),
}

fn token(v: &str) -> bool {
    !v.is_empty()
        && v.len() <= 48
        && v.as_bytes()[0].is_ascii_alphanumeric()
        && v.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
}
fn namespace(v: &str, fixture: &str, kind: &str) -> bool {
    v.strip_prefix(&format!("{fixture}:{kind}:"))
        .is_some_and(token)
}
fn id(v: &str) -> bool {
    !v.is_empty()
        && v.len() <= 256
        && !v.chars().any(char::is_control)
        && !v.starts_with(|c: char| c.is_whitespace() || c == '\u{feff}')
        && !v.ends_with(|c: char| c.is_whitespace() || c == '\u{feff}')
}
fn sha(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
fn domain(e: DomainError) -> IngressError {
    match e {
        DomainError::DuplicateMember => IngressError::DuplicateMember,
        DomainError::DuplicateTask => IngressError::DuplicateTask,
        DomainError::InvalidRoleRoster => IngressError::InvalidRoleRoster,
        DomainError::UnknownOwner => IngressError::UnknownOwner,
        DomainError::UnknownDependency => IngressError::UnknownDependency,
        DomainError::DuplicateDependency => IngressError::DuplicateDependency,
        DomainError::DependencyCycle => IngressError::DependencyCycle,
        DomainError::LimitExceeded => IngressError::LimitExceeded,
        DomainError::InvalidIdentity => IngressError::InvalidIdentity,
        _ => IngressError::InvalidPlan,
    }
}
fn assess(raw: &str, expected: &ExpectedIngress) -> Result<Candidate, IngressError> {
    use IngressError::*;
    if raw.len() > MAX_INPUT {
        return Err(LimitExceeded);
    }
    let input: Input = serde_json::from_str(raw).map_err(|_| InvalidWire)?;
    if serde_json::to_string(&input).map_err(|_| InvalidWire)? != raw
        || input.schema_version != VERSION
        || input.kind != KIND
    {
        return Err(InvalidWire);
    }
    let fixture = &input.fixture_id;
    let input_sha256 = sha(raw.as_bytes());
    if !fixture.strip_prefix("fixture-").is_some_and(token)
        || fixture != &expected.fixture_id
        || input.source != expected.source
        || input.target != expected.target
        || input_sha256 != expected.input_sha256
        || input.source.team_id != format!("{fixture}:legacy-team")
        || !namespace(&input.source.incarnation_id, fixture, "legacy-inc")
        || input.source.revision > MAX_SAFE_REVISION
        || input.target.team_id != format!("{fixture}:v2-team")
        || !namespace(&input.target.incarnation_id, fixture, "v2-inc")
        || input.target.initial_revision != 0
        || !(1..=64).contains(&input.target.max_concurrent_tasks)
    {
        return Err(ScopeMismatch);
    }
    if input.roster.len() > MAX_MEMBERS || input.tasks.len() > MAX_TASKS {
        return Err(LimitExceeded);
    }
    let mut members = BTreeMap::new();
    for member in &input.roster {
        if !id(&member.source_member_id) {
            return Err(InvalidIdentity);
        }
        if members
            .insert(member.source_member_id.as_str(), member.proposed_role)
            .is_some()
        {
            return Err(DuplicateMember);
        }
    }
    // Stable cross-language UTF-16 code unit ordering, not host collation.
    let mut members: Vec<_> = members.into_iter().collect();
    members.sort_by(|a, b| a.0.encode_utf16().cmp(b.0.encode_utf16()));
    let member_mappings: Vec<_> = members
        .iter()
        .enumerate()
        .map(|(n, (source, role))| MemberMapping {
            source_member_id: (*source).into(),
            target_member_id: format!("{fixture}:member:m-{}", n + 1),
            proposed_role: *role,
        })
        .collect();
    let member_by_source: BTreeMap<_, _> = member_mappings
        .iter()
        .map(|m| (m.source_member_id.as_str(), m))
        .collect();
    let mut tasks = BTreeMap::new();
    let mut edge_count = 0usize;
    for task in &input.tasks {
        if !id(&task.source_task_id)
            || !id(&task.owner_source_member_id)
            || task.dependency_source_task_ids.iter().any(|d| !id(d))
        {
            return Err(InvalidIdentity);
        }
        edge_count = edge_count
            .checked_add(task.dependency_source_task_ids.len())
            .filter(|n| *n <= MAX_EDGES)
            .ok_or(LimitExceeded)?;
        if tasks.insert(task.source_task_id.as_str(), task).is_some() {
            return Err(DuplicateTask);
        }
    }
    let mut tasks: Vec<_> = tasks.into_iter().collect();
    tasks.sort_by(|a, b| a.0.encode_utf16().cmp(b.0.encode_utf16()));
    let task_by_source: BTreeMap<_, _> = tasks
        .iter()
        .enumerate()
        .map(|(n, (source, _))| (*source, format!("{fixture}:task:t-{}", n + 1)))
        .collect();
    let mut task_mappings = Vec::with_capacity(tasks.len());
    let mut plan_tasks = Vec::with_capacity(tasks.len());
    let mut differences = Vec::new();
    for (source, task) in tasks {
        let owner = member_by_source
            .get(task.owner_source_member_id.as_str())
            .ok_or(UnknownOwner)?;
        if owner.proposed_role != Role::Worker {
            return Err(UnknownOwner);
        }
        let mut deps = BTreeSet::new();
        for dep in &task.dependency_source_task_ids {
            let target = task_by_source.get(dep.as_str()).ok_or(UnknownDependency)?;
            if !deps.insert(target.clone()) {
                return Err(DuplicateDependency);
            }
        }
        let target = task_by_source.get(source).expect("known task").clone();
        if task.legacy_status == LegacyStatus::Completed {
            differences.push(Difference {
                code: "legacy_completion_not_transferred",
                source_task_id: source.into(),
                target_task_id: target.clone(),
            });
        }
        task_mappings.push(TaskMapping {
            source_task_id: source.into(),
            target_task_id: target.clone(),
            source_owner_id: task.owner_source_member_id.clone(),
            target_owner_id: owner.target_member_id.clone(),
            source_dependency_ids: task.dependency_source_task_ids.clone(),
            legacy_status: task.legacy_status,
            draft_state: "pending",
        });
        plan_tasks.push(TaskSpec {
            task_id: target,
            owner_id: owner.target_member_id.clone(),
            dependency_ids: deps.into_iter().collect(),
        });
    }
    let plan = Plan {
        schema_version: 2,
        kind: "synthetic-team-plan-v2".into(),
        fixture_id: fixture.clone(),
        team_id: input.target.team_id.clone(),
        incarnation_id: input.target.incarnation_id.clone(),
        max_concurrent_tasks: input.target.max_concurrent_tasks,
        members: member_mappings
            .iter()
            .map(|m| Member {
                member_id: m.target_member_id.clone(),
                role: m.proposed_role,
            })
            .collect(),
        tasks: plan_tasks,
    };
    // The unchanged V2 validator is authoritative for roster cardinality and
    // DAG cycles. The aggregate starts entirely pending; no command is applied.
    let team = Team::new(plan.clone()).map_err(domain)?;
    if team.revision() != 0
        || team.occupied_slots() != 0
        || plan
            .tasks
            .iter()
            .any(|task| team.task_state(&task.task_id) != Some(&TaskState::Pending))
    {
        return Err(InvalidPlan);
    }
    let plan_sha256 = plan_sha256(&plan).map_err(|_| InvalidPlan)?;
    Ok(Candidate {
        schema_version: VERSION,
        kind: REPORT_KIND,
        status: "draft-for-review",
        fixture_id: fixture.clone(),
        source: input.source,
        input_sha256,
        target: input.target,
        plan,
        plan_sha256,
        member_mappings,
        task_mappings,
        differences,
        blockers: vec![
            "synthetic-input-only",
            "source-not-authenticated",
            "roles-and-owners-require-review",
            "legacy-execution-history-not-importable",
            "destination-not-created-or-checked",
            "explicit-user-authorization-required",
        ],
        requires_user_confirmation: true,
        import_authorized: false,
        execution_authorized: false,
    })
}

/// No partial plan on invalid input. Hash/identity matching is not attestation.
pub fn assess_ingress_json(raw: &str, expected: &ExpectedIngress) -> Report {
    match assess(raw, expected) {
        Ok(draft) => Report::Draft(draft),
        Err(error) => Report::Blocked(Blocked {
            schema_version: VERSION,
            kind: REPORT_KIND,
            status: "blocked",
            blockers: vec![error],
            requires_user_confirmation: true,
            import_authorized: false,
            execution_authorized: false,
        }),
    }
}

/// Candidate verification is exact re-derivation from independently pinned
/// input bytes. This proves only the synthetic draft contents, never import
/// or execution authorization; blocked reports are not valid candidates.
pub fn verify_candidate_json(raw: &str, expected: &ExpectedIngress, candidate: &str) -> bool {
    if candidate.len() > MAX_CANDIDATE {
        return false;
    }
    match assess_ingress_json(raw, expected) {
        Report::Draft(draft) => serde_json::to_string(&draft).is_ok_and(|json| json == candidate),
        Report::Blocked(_) => false,
    }
}
