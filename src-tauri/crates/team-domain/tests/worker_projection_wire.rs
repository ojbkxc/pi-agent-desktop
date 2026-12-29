#![cfg(feature = "wire")]

use serde_json::{json, Value};
use team_domain::wire::{
    encode_projection_json, project_team, validate_projection_json, AcceptanceState, ActivityState,
    DeliveryState, HostState, MAX_SAFE_REVISION,
};
use team_domain::{AttemptRef, Command, Envelope, Team, SCHEMA_VERSION};

const FIXTURE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../tests/fixtures/team-execution-v1.json"
));

fn fixture() -> Value {
    serde_json::from_str(FIXTURE).unwrap()
}

fn reject(mutator: impl FnOnce(&mut Value)) {
    let mut input = fixture();
    mutator(&mut input);
    assert!(
        validate_projection_json(&input.to_string()).is_err(),
        "invalid projection accepted: {input}"
    );
}

#[test]
fn shared_ts_fixture_decodes_and_round_trips_semantically() {
    let projection = validate_projection_json(FIXTURE).unwrap();
    assert_eq!(projection.revision, Some(9));
    assert_eq!(projection.workers[0].activity, ActivityState::Idle);
    assert_eq!(projection.workers[0].acceptance, AcceptanceState::Unknown);
    assert_eq!(projection.workers[1].delivery, DeliveryState::Uncertain);
    assert_eq!(projection.workers[1].host, HostState::Unreachable);
    assert_eq!(projection.workers[2].acceptance, AcceptanceState::Pending);
    assert_eq!(projection.workers[3].acceptance, AcceptanceState::Accepted);
    assert_eq!(projection.workers[3].reviewer_id.as_deref(), Some("lead"));
    let encoded = encode_projection_json(&projection).unwrap();
    assert_eq!(serde_json::from_str::<Value>(&encoded).unwrap(), fixture());
    assert_eq!(validate_projection_json(&encoded).unwrap(), projection);
}

#[test]
fn cannot_drop_nullable_keys_or_accept_extra_duplicate_unknown_fields() {
    for key in [
        "incarnationId",
        "revision",
        "workers",
        "teamId",
        "schemaVersion",
    ] {
        reject(|input| {
            input.as_object_mut().unwrap().remove(key);
        });
    }
    for key in [
        "workerId",
        "taskId",
        "assignmentId",
        "attemptId",
        "delivery",
        "host",
        "activity",
        "resultId",
        "acceptance",
        "reviewerId",
    ] {
        reject(|input| {
            input["workers"][0].as_object_mut().unwrap().remove(key);
        });
    }
    reject(|input| {
        input["unexpected"] = json!(true);
    });
    reject(|input| {
        input["workers"][0]["extra"] = json!(false);
    });
    reject(|input| {
        input["workers"][0]["delivery"] = json!("completed");
    });
    reject(|input| {
        input["workers"][0]["host"] = json!("stopped");
    });
    reject(|input| {
        input["workers"][0]["activity"] = json!("finished");
    });
    reject(|input| {
        input["workers"][0]["acceptance"] = json!("maybe");
    });
    let duplicated = FIXTURE.replace(
        "\"schemaVersion\": 1",
        "\"schemaVersion\": 1, \"schemaVersion\": 1",
    );
    assert!(validate_projection_json(&duplicated).is_err());
}

#[test]
fn safe_numeric_revision_matches_js_number_domain() {
    for number in [
        json!(-1),
        json!(0.25),
        json!(MAX_SAFE_REVISION + 1),
        json!("9"),
        json!(true),
    ] {
        reject(|input| {
            input["revision"] = number;
        });
    }
    reject(|input| {
        input["schemaVersion"] = json!(2);
    });
    reject(|input| {
        input["schemaVersion"] = json!("1");
    });
    reject(|input| {
        input["incarnationId"] = Value::Null;
    });
    let maximum = FIXTURE.replace(
        "\"revision\": 9",
        &format!("\"revision\": {MAX_SAFE_REVISION}"),
    );
    assert_eq!(
        validate_projection_json(&maximum).unwrap().revision,
        Some(MAX_SAFE_REVISION)
    );
    let integral_float = FIXTURE
        .replace("\"revision\": 9", "\"revision\": 9.0")
        .replace("\"schemaVersion\": 1", "\"schemaVersion\": 1e0");
    assert_eq!(
        validate_projection_json(&integral_float).unwrap().revision,
        Some(9)
    );
    let mut projection = validate_projection_json(FIXTURE).unwrap();
    projection.revision = Some(MAX_SAFE_REVISION + 1);
    assert!(encode_projection_json(&projection).is_err());
}

#[test]
fn identities_decisions_and_duplicate_rows_require_evidence() {
    reject(|input| {
        input["workers"][0]["assignmentId"] = Value::Null;
    });
    reject(|input| {
        input["workers"][0]["attemptId"] = Value::Null;
    });
    reject(|input| {
        input["workers"][2]["resultId"] = Value::Null;
    });
    reject(|input| {
        input["workers"][3]["reviewerId"] = json!("worker-d");
    });
    reject(|input| {
        input["workers"][3]["reviewerId"] = Value::Null;
    });
    reject(|input| {
        input["workers"][3]["resultId"] = Value::Null;
    });
    reject(|input| {
        input["workers"][2]["reviewerId"] = json!("lead");
    });
    reject(|input| {
        input["workers"][1]["reviewerId"] = json!("lead");
    });
    reject(|input| {
        input["workers"][1]["attemptId"] = json!("attempt-1");
    });
    reject(|input| {
        input["workers"][0]["workerId"] = json!("\u{feff}\u{00a0}");
    });
    reject(|input| {
        input["teamId"] = json!(" ");
    });
    reject(|input| {
        let duplicate = input["workers"][0].clone();
        input["workers"].as_array_mut().unwrap().push(duplicate);
    });
}

#[test]
fn legacy_nulls_remain_unproven_not_native_authority() {
    let legacy = json!({
        "schemaVersion": 1, "teamId": "legacy", "incarnationId": null, "revision": null,
        "workers": [{
            "workerId": "worker", "taskId": null, "assignmentId": null, "attemptId": null,
            "delivery": "unknown", "host": "unknown", "activity": "idle", "resultId": null,
            "acceptance": "unknown", "reviewerId": null
        }]
    });
    let projection = validate_projection_json(&legacy.to_string()).unwrap();
    assert_eq!(projection.revision, None);
    assert_eq!(projection.workers[0].attempt_id, None);
    assert_eq!(projection.workers[0].delivery, DeliveryState::Unknown);
    assert_eq!(projection.workers[0].acceptance, AcceptanceState::Unknown);
    assert_eq!(
        serde_json::from_str::<Value>(&encode_projection_json(&projection).unwrap()).unwrap(),
        legacy
    );
}

#[test]
fn actual_domain_admission_projects_without_fabricating_evidence() {
    let mut team = Team::new("team".into(), "inc".into(), 1).unwrap();
    let commands = [
        Command::RegisterTask {
            task_id: "task".into(),
        },
        Command::AdmitAttempt {
            identity: AttemptRef {
                worker_id: "worker".into(),
                task_id: "task".into(),
                assignment_id: "assignment".into(),
                attempt_id: "attempt".into(),
            },
        },
    ];
    for (index, command) in commands.into_iter().enumerate() {
        team.apply(Envelope {
            schema_version: SCHEMA_VERSION,
            team_id: "team".into(),
            incarnation_id: "inc".into(),
            command_id: format!("cmd-{index}"),
            expected_revision: team.revision(),
            command,
        })
        .unwrap();
    }
    let projection = project_team(&team).unwrap();
    assert_eq!(projection.revision, Some(2));
    let row = &projection.workers[0];
    assert_eq!(row.delivery, DeliveryState::Pending);
    assert_eq!(row.host, HostState::Unknown);
    assert_eq!(row.activity, ActivityState::Unknown);
    assert_eq!(row.acceptance, AcceptanceState::Unknown);
    assert_eq!(row.result_id, None);
    assert_eq!(row.reviewer_id, None);
    assert_eq!(
        validate_projection_json(&encode_projection_json(&projection).unwrap()).unwrap(),
        projection
    );
}
