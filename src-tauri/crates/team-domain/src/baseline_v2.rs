//! Independent synthetic v2 plan aggregate. Does not consume v1 events,
//! invoke workers, authenticate callers, reserve a live slot, or persist.
//! The immutable plan explicitly declares roster roles, owners and DAG edges.
use std::collections::{BTreeMap, BTreeSet, VecDeque};

pub const VERSION: u16 = 2;
const MAX_MEMBERS: usize = 256;
const MAX_TASKS: usize = 1024;
const MAX_EDGES: usize = 8192;
const MAX_EVENTS: u64 = 8192;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "wire", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "wire", serde(rename_all = "snake_case"))]
pub enum Role {
    Lead,
    Worker,
    Reviewer,
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "wire", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "wire", serde(rename_all = "camelCase", deny_unknown_fields))]
pub struct Member {
    pub member_id: String,
    pub role: Role,
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "wire", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "wire", serde(rename_all = "camelCase", deny_unknown_fields))]
pub struct TaskSpec {
    pub task_id: String,
    pub owner_id: String,
    pub dependency_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "wire", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "wire", serde(rename_all = "camelCase", deny_unknown_fields))]
pub struct Plan {
    pub schema_version: u16,
    pub kind: String,
    pub fixture_id: String,
    pub team_id: String,
    pub incarnation_id: String,
    pub max_concurrent_tasks: usize,
    pub members: Vec<Member>,
    pub tasks: Vec<TaskSpec>,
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
    AdmitTask { task_id: String },
    ReportResult { task_id: String, result_id: String },
    AcceptResult { task_id: String, result_id: String },
    RejectResult { task_id: String, result_id: String },
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "wire", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "wire", serde(rename_all = "camelCase", deny_unknown_fields))]
pub struct Envelope {
    pub schema_version: u16,
    pub team_id: String,
    pub incarnation_id: String,
    pub expected_revision: u64,
    pub command_id: String,
    pub actor_id: String,
    pub command: Command,
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "wire", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "wire", serde(rename_all = "camelCase", deny_unknown_fields))]
pub struct Event {
    pub revision: u64,
    pub envelope: Envelope,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    Applied(Event),
    Duplicate { revision: u64 },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "wire", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "wire", serde(rename_all = "snake_case"))]
pub enum Error {
    InvalidPlan,
    LimitExceeded,
    InvalidIdentity,
    DuplicateMember,
    InvalidRoleRoster,
    DuplicateTask,
    UnknownOwner,
    UnknownDependency,
    DuplicateDependency,
    DependencyCycle,
    WrongVersion,
    WrongIncarnation,
    UnknownActor,
    WrongRole,
    UnknownTask,
    WrongOwner,
    RevisionConflict,
    CommandConflict,
    InvalidTransition,
    DependencyUnaccepted,
    WorkerBusy,
    CapacityExceeded,
    ResultConflict,
    InvalidReplay,
    PlanMismatch,
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "wire", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(
    feature = "wire",
    serde(
        tag = "state",
        rename_all = "snake_case",
        rename_all_fields = "camelCase",
        deny_unknown_fields
    )
)]
pub enum TaskState {
    Pending,
    Admitted,
    Reported {
        result_id: String,
    },
    Accepted {
        result_id: String,
        reviewer_id: String,
    },
    Rejected {
        result_id: String,
        reviewer_id: String,
    },
}
impl TaskState {
    fn occupies(&self) -> bool {
        matches!(self, Self::Admitted | Self::Reported { .. })
    }
}

fn token(value: &str, max: usize) -> bool {
    !value.is_empty()
        && value.len() <= max
        && value.as_bytes()[0].is_ascii_alphanumeric()
        && value
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
}
fn namespaced(value: &str, fixture: &str, kind: &str) -> bool {
    value
        .strip_prefix(&format!("{fixture}:{kind}:"))
        .is_some_and(|s| token(s, 48))
}

pub struct Team {
    plan: Plan,
    roles: BTreeMap<String, Role>,
    specs: BTreeMap<String, TaskSpec>,
    states: BTreeMap<String, TaskState>,
    accepted_commands: BTreeMap<String, Event>,
    result_ids: BTreeSet<String>,
    busy_workers: BTreeSet<String>,
    revision: u64,
}

impl Team {
    /// Plan defines future intent only, all task states start pending.
    /// Identity namespace discourages accidental use with actual v1 teams.
    pub fn new(plan: Plan) -> Result<Self, Error> {
        let fixture = &plan.fixture_id;
        if plan.schema_version != VERSION
            || plan.kind != "synthetic-team-plan-v2"
            || !fixture
                .strip_prefix("fixture-")
                .is_some_and(|s| token(s, 48))
            || plan.team_id != format!("{fixture}:v2-team")
            || !namespaced(&plan.incarnation_id, fixture, "v2-inc")
            || plan.max_concurrent_tasks == 0
            || plan.max_concurrent_tasks > 64
        {
            return Err(Error::InvalidPlan);
        }
        if plan.members.len() > MAX_MEMBERS || plan.tasks.len() > MAX_TASKS {
            return Err(Error::LimitExceeded);
        }
        let mut roles = BTreeMap::new();
        for member in &plan.members {
            if !namespaced(&member.member_id, fixture, "member") {
                return Err(Error::InvalidIdentity);
            }
            if roles
                .insert(member.member_id.clone(), member.role)
                .is_some()
            {
                return Err(Error::DuplicateMember);
            }
        }
        if roles.values().filter(|r| **r == Role::Lead).count() != 1
            || !roles.values().any(|r| *r == Role::Reviewer)
            || !roles.values().any(|r| *r == Role::Worker)
        {
            return Err(Error::InvalidRoleRoster);
        }
        let mut specs = BTreeMap::new();
        let mut edge_count = 0usize;
        for task in &plan.tasks {
            if !namespaced(&task.task_id, fixture, "task") {
                return Err(Error::InvalidIdentity);
            }
            if roles.get(&task.owner_id) != Some(&Role::Worker) {
                return Err(Error::UnknownOwner);
            }
            edge_count = edge_count
                .checked_add(task.dependency_ids.len())
                .ok_or(Error::LimitExceeded)?;
            if edge_count > MAX_EDGES {
                return Err(Error::LimitExceeded);
            }
            if specs.insert(task.task_id.clone(), task.clone()).is_some() {
                return Err(Error::DuplicateTask);
            }
        }
        // Kahn's algorithm: bounded, nonrecursive, exact edges, no silent
        // skipping of unknown dependencies or cycle nodes.
        let mut indegrees = BTreeMap::new();
        let mut dependents: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
        for task in specs.values() {
            let mut seen = BTreeSet::new();
            for dep in &task.dependency_ids {
                if !specs.contains_key(dep) {
                    return Err(Error::UnknownDependency);
                }
                if !seen.insert(dep.as_str()) {
                    return Err(Error::DuplicateDependency);
                }
                dependents.entry(dep).or_default().push(&task.task_id);
            }
            indegrees.insert(task.task_id.as_str(), task.dependency_ids.len());
        }
        let mut ready: VecDeque<_> = indegrees
            .iter()
            .filter_map(|(id, n)| (*n == 0).then_some(*id))
            .collect();
        let mut visited = 0;
        while let Some(id) = ready.pop_front() {
            visited += 1;
            for child in dependents.get(id).into_iter().flatten() {
                let degree = indegrees.get_mut(child).expect("validated dependency");
                *degree -= 1;
                if *degree == 0 {
                    ready.push_back(child);
                }
            }
        }
        if visited != specs.len() {
            return Err(Error::DependencyCycle);
        }
        let states = specs
            .keys()
            .map(|id| (id.clone(), TaskState::Pending))
            .collect();
        Ok(Self {
            plan,
            roles,
            specs,
            states,
            accepted_commands: BTreeMap::new(),
            result_ids: BTreeSet::new(),
            busy_workers: BTreeSet::new(),
            revision: 0,
        })
    }
    pub fn plan(&self) -> &Plan {
        &self.plan
    }
    pub fn revision(&self) -> u64 {
        self.revision
    }
    pub fn occupied_slots(&self) -> usize {
        self.busy_workers.len()
    }
    pub fn task_state(&self, task_id: &str) -> Option<&TaskState> {
        self.states.get(task_id)
    }

    /// A role in the immutable synthetic roster is not caller authentication.
    /// Future adapter MUST authenticate and persist decisions; this experimental
    /// aggregate only checks explicit evidence transitions internal to v2.
    pub fn apply(&mut self, e: Envelope) -> Result<Outcome, Error> {
        if e.schema_version != VERSION {
            return Err(Error::WrongVersion);
        }
        if e.team_id != self.plan.team_id || e.incarnation_id != self.plan.incarnation_id {
            return Err(Error::WrongIncarnation);
        }
        if !namespaced(&e.command_id, &self.plan.fixture_id, "command") {
            return Err(Error::InvalidIdentity);
        }
        let role = *self.roles.get(&e.actor_id).ok_or(Error::UnknownActor)?;
        if let Some(prior) = self.accepted_commands.get(&e.command_id) {
            return if prior.envelope == e {
                Ok(Outcome::Duplicate {
                    revision: prior.revision,
                })
            } else {
                Err(Error::CommandConflict)
            };
        }
        if e.expected_revision != self.revision {
            return Err(Error::RevisionConflict);
        }
        if self.revision >= MAX_EVENTS {
            return Err(Error::LimitExceeded);
        }
        let task_id = match &e.command {
            Command::AdmitTask { task_id }
            | Command::ReportResult { task_id, .. }
            | Command::AcceptResult { task_id, .. }
            | Command::RejectResult { task_id, .. } => task_id,
        };
        let spec = self.specs.get(task_id).ok_or(Error::UnknownTask)?;
        let current = self.states.get(task_id).expect("validated task");
        let state = match &e.command {
            Command::AdmitTask { .. } => {
                if role != Role::Lead {
                    return Err(Error::WrongRole);
                }
                if !matches!(current, TaskState::Pending) {
                    return Err(Error::InvalidTransition);
                }
                if spec
                    .dependency_ids
                    .iter()
                    .any(|id| !matches!(self.states.get(id), Some(TaskState::Accepted { .. })))
                {
                    return Err(Error::DependencyUnaccepted);
                }
                if self.busy_workers.contains(&spec.owner_id) {
                    return Err(Error::WorkerBusy);
                }
                if self.occupied_slots() >= self.plan.max_concurrent_tasks {
                    return Err(Error::CapacityExceeded);
                }
                TaskState::Admitted
            }
            Command::ReportResult { result_id, .. } => {
                if role != Role::Worker {
                    return Err(Error::WrongRole);
                }
                if e.actor_id != spec.owner_id {
                    return Err(Error::WrongOwner);
                }
                if !matches!(current, TaskState::Admitted) {
                    return Err(Error::InvalidTransition);
                }
                if !namespaced(result_id, &self.plan.fixture_id, "result") {
                    return Err(Error::InvalidIdentity);
                }
                if self.result_ids.contains(result_id) {
                    return Err(Error::ResultConflict);
                }
                TaskState::Reported {
                    result_id: result_id.clone(),
                }
            }
            Command::AcceptResult { result_id, .. } | Command::RejectResult { result_id, .. } => {
                if role != Role::Reviewer {
                    return Err(Error::WrongRole);
                }
                match current {
                    TaskState::Reported {
                        result_id: reported,
                    } if reported == result_id => {}
                    TaskState::Reported { .. } => return Err(Error::ResultConflict),
                    _ => return Err(Error::InvalidTransition),
                }
                if matches!(&e.command, Command::AcceptResult { .. }) {
                    TaskState::Accepted {
                        result_id: result_id.clone(),
                        reviewer_id: e.actor_id.clone(),
                    }
                } else {
                    TaskState::Rejected {
                        result_id: result_id.clone(),
                        reviewer_id: e.actor_id.clone(),
                    }
                }
            }
        };
        if !current.occupies() && state.occupies() {
            self.busy_workers.insert(spec.owner_id.clone());
        }
        if current.occupies() && !state.occupies() {
            self.busy_workers.remove(&spec.owner_id);
        }
        if let TaskState::Reported { result_id } = &state {
            self.result_ids.insert(result_id.clone());
        }
        self.states.insert(task_id.clone(), state);
        self.revision += 1;
        let event = Event {
            revision: self.revision,
            envelope: e,
        };
        self.accepted_commands
            .insert(event.envelope.command_id.clone(), event.clone());
        Ok(Outcome::Applied(event))
    }
    /// A future store must retain the complete immutable genesis plan and
    /// independently pin the expected plan. Never replay against editable UI
    /// metadata or infer a plan from the history.
    pub fn replay(
        expected_plan: &Plan,
        recorded_plan: Plan,
        events: impl IntoIterator<Item = Event>,
    ) -> Result<Self, Error> {
        if expected_plan != &recorded_plan {
            return Err(Error::PlanMismatch);
        }
        let mut team = Self::new(recorded_plan)?;
        for event in events {
            match team.apply(event.envelope.clone())? {
                Outcome::Applied(actual) if actual == event => {}
                _ => return Err(Error::InvalidReplay),
            }
        }
        Ok(team)
    }
}
