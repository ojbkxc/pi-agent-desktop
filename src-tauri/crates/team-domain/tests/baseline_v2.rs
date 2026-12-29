#![cfg(feature = "wire")]
use serde::Deserialize;
use std::collections::BTreeMap;
use team_domain::baseline_v2::{Envelope, Error, Event, Outcome, Plan, TaskState, Team};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Fixture {
    plan: Plan,
    steps: Vec<Step>,
    final_revision: u64,
    final_states: BTreeMap<String, TaskState>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Step {
    envelope: Envelope,
    status: String,
    error: Option<Error>,
}
const FIXTURE: &str = include_str!("../../../../tests/fixtures/synthetic-team-plan-v2.json");
fn fixture() -> Fixture {
    serde_json::from_str(FIXTURE).unwrap()
}

#[test]
fn shared_synthetic_plan_runs_explicit_dependencies_and_independent_reviews() {
    let f = fixture();
    let mut t = Team::new(f.plan.clone()).unwrap();
    let mut events = vec![];
    for step in f.steps {
        let prior = t.revision();
        let occupied = t.occupied_slots();
        match (step.status.as_str(), t.apply(step.envelope)) {
            ("applied", Ok(Outcome::Applied(event))) => events.push(event),
            ("duplicate", Ok(Outcome::Duplicate { revision })) => {
                assert!(revision <= prior);
                assert_eq!(t.revision(), prior);
                assert_eq!(t.occupied_slots(), occupied);
            }
            ("rejected", Err(error)) => {
                assert_eq!(Some(error), step.error);
                assert_eq!(t.revision(), prior);
                assert_eq!(t.occupied_slots(), occupied);
            }
            (status, got) => panic!("unexpected outcome for {status}: {got:?}"),
        }
    }
    assert_eq!(t.revision(), f.final_revision);
    assert_eq!(t.occupied_slots(), 0);
    for (task, state) in &f.final_states {
        assert_eq!(t.task_state(task), Some(state));
    }
    // Wire roundtrip and actual v2 replay derive the same decision evidence.
    let events: Vec<Event> =
        serde_json::from_str(&serde_json::to_string(&events).unwrap()).unwrap();
    let reopened = Team::replay(&f.plan, f.plan.clone(), events.clone()).unwrap();
    assert_eq!(reopened.revision(), f.final_revision);
    assert_eq!(reopened.plan(), &f.plan);
    for (task, state) in &f.final_states {
        assert_eq!(reopened.task_state(task), Some(state));
    }
    let mut dup = events.clone();
    dup.push(events[0].clone());
    assert!(matches!(
        Team::replay(&f.plan, f.plan.clone(), dup),
        Err(Error::InvalidReplay)
    ));
    let mut bad = events.clone();
    bad[0].revision += 1;
    assert!(matches!(
        Team::replay(&f.plan, f.plan.clone(), bad),
        Err(Error::InvalidReplay)
    ));
    let mut tamper = f.plan.clone();
    tamper.tasks[1].dependency_ids.clear();
    assert!(matches!(
        Team::replay(&f.plan, tamper, events.clone()),
        Err(Error::PlanMismatch)
    ));
    let mut reset = f.plan;
    reset.incarnation_id = "fixture-v2-dag:v2-inc:reset".into();
    assert!(matches!(
        Team::replay(&reset, reset.clone(), events),
        Err(Error::WrongIncarnation)
    ));
}
#[test]
fn rejects_bad_roster_graph_and_identity() {
    let p = fixture().plan;
    let mut bad = p.clone();
    bad.members.push(p.members[0].clone());
    assert!(matches!(Team::new(bad), Err(Error::DuplicateMember)));
    let mut bad = p.clone();
    bad.tasks[0].owner_id = p.members[0].member_id.clone();
    assert!(matches!(Team::new(bad), Err(Error::UnknownOwner)));
    let mut bad = p.clone();
    bad.tasks[0].dependency_ids = vec!["fixture-other:task:a".into()];
    assert!(matches!(Team::new(bad), Err(Error::UnknownDependency)));
    let mut bad = p.clone();
    bad.tasks[1].dependency_ids.push(p.tasks[0].task_id.clone());
    assert!(matches!(Team::new(bad), Err(Error::DuplicateDependency)));
    let mut bad = p.clone();
    bad.tasks[0].dependency_ids = vec![p.tasks[1].task_id.clone()];
    assert!(matches!(Team::new(bad), Err(Error::DependencyCycle)));
    let mut bad = p.clone();
    bad.tasks.push(p.tasks[0].clone());
    assert!(matches!(Team::new(bad), Err(Error::DuplicateTask)));
    let mut bad = p.clone();
    bad.incarnation_id = "legacy-inc".into();
    assert!(matches!(Team::new(bad), Err(Error::InvalidPlan)));
    let mut bad = p.clone();
    bad.members[0].role = team_domain::baseline_v2::Role::Worker;
    assert!(matches!(Team::new(bad), Err(Error::InvalidRoleRoster)));
    let mut bad = p;
    bad.schema_version = 1;
    assert!(matches!(Team::new(bad), Err(Error::InvalidPlan)));
}
#[test]
fn enforces_revision_roles_and_capacity_without_changing_v1_wire() {
    let f = fixture();
    let mut p = f.plan;
    p.max_concurrent_tasks = 1;
    let mut t = Team::new(p).unwrap();
    let first = f.steps[1].envelope.clone();
    let second = f.steps[2].envelope.clone();
    assert!(matches!(t.apply(first.clone()), Ok(Outcome::Applied(_))));
    assert_eq!(t.apply(second), Err(Error::CapacityExceeded));
    assert_eq!(t.revision(), 1);
    let mut conflict = first.clone();
    conflict.expected_revision = 1;
    assert_eq!(t.apply(conflict), Err(Error::CommandConflict));
    let mut wrong = first.clone();
    wrong.command_id = "fixture-v2-dag:command:new".into();
    assert_eq!(t.apply(wrong.clone()), Err(Error::RevisionConflict));
    wrong.expected_revision = 1;
    wrong.actor_id = "fixture-v2-dag:member:unknown".into();
    assert_eq!(t.apply(wrong), Err(Error::UnknownActor));
    let raw = serde_json::to_string(&first).unwrap();
    assert!(team_domain::wire::decode_envelope_json(&raw).is_err());
    let with_extra = raw.replacen(
        "\"schemaVersion\":2",
        "\"schemaVersion\":2,\"unexpected\":false",
        1,
    );
    assert!(serde_json::from_str::<Envelope>(&with_extra).is_err());
    let duplicate = raw.replacen(
        "\"schemaVersion\":2",
        "\"schemaVersion\":2,\"schemaVersion\":2",
        1,
    );
    assert!(serde_json::from_str::<Envelope>(&duplicate).is_err());
}
