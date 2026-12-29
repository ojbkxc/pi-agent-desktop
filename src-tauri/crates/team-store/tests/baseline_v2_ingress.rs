use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use team_domain::baseline_v2::{TaskState, Team};
use team_store::baseline_v2_ingress::{
    assess_ingress_json, verify_candidate_json, ExpectedIngress, IngressError, Report,
};
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Fixture {
    input_json: String,
    expected: ExpectedIngress,
    candidate_json: String,
}
const FIXTURE: &str = include_str!("../../../../tests/fixtures/synthetic-v2-plan-ingress.json");
fn fixture() -> Fixture {
    serde_json::from_str(FIXTURE).unwrap()
}
fn hash(s: &str) -> String {
    format!("{:x}", Sha256::digest(s.as_bytes()))
}
fn blocked(raw: &str, expected: &ExpectedIngress, code: IngressError) {
    match assess_ingress_json(raw, expected) {
        Report::Blocked(report) => {
            assert_eq!(report.blockers, vec![code]);
            assert!(!report.import_authorized && !report.execution_authorized);
            assert!(!serde_json::to_value(report)
                .unwrap()
                .as_object()
                .unwrap()
                .contains_key("plan"));
        }
        Report::Draft(_) => panic!("invalid input yielded draft"),
    }
}
// serde_json::Value sorts object keys by default. Reconstruct fixed schema
// ordering for synthetic negative mutations of a canonical input.
fn object(pairs: Vec<(&str, String)>) -> String {
    let members: Vec<String> = pairs
        .into_iter()
        .map(|(key, value)| format!("{}:{value}", json!(key)))
        .collect();
    format!("{{{}}}", members.join(","))
}
fn array(values: Vec<String>) -> String {
    format!("[{}]", values.join(","))
}
fn field(v: &Value, k: &str) -> String {
    v[k].to_string()
}
fn canonical(v: &Value) -> String {
    let scope =
        |v: &Value, keys: &[&str]| object(keys.iter().map(|key| (*key, field(v, key))).collect());
    let members = array(
        v["roster"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| scope(m, &["sourceMemberId", "proposedRole"]))
            .collect(),
    );
    let tasks = array(
        v["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| {
                scope(
                    t,
                    &[
                        "sourceTaskId",
                        "ownerSourceMemberId",
                        "dependencySourceTaskIds",
                        "legacyStatus",
                    ],
                )
            })
            .collect(),
    );
    object(vec![
        ("schemaVersion", field(v, "schemaVersion")),
        ("kind", field(v, "kind")),
        ("fixtureId", field(v, "fixtureId")),
        (
            "source",
            scope(&v["source"], &["teamId", "incarnationId", "revision"]),
        ),
        (
            "target",
            scope(
                &v["target"],
                &[
                    "teamId",
                    "incarnationId",
                    "initialRevision",
                    "maxConcurrentTasks",
                ],
            ),
        ),
        ("roster", members),
        ("tasks", tasks),
    ])
}
fn changed(f: &Fixture, mutate: impl FnOnce(&mut Value)) -> (String, ExpectedIngress) {
    let mut input: Value = serde_json::from_str(&f.input_json).unwrap();
    mutate(&mut input);
    let raw = canonical(&input);
    let mut expected = f.expected.clone();
    expected.input_sha256 = hash(&raw);
    (raw, expected)
}

#[test]
fn exact_shared_candidate_unicode_mapping_and_native_pending_domain() {
    let f = fixture();
    assert_eq!(hash(&f.input_json), f.expected.input_sha256);
    let Report::Draft(draft) = assess_ingress_json(&f.input_json, &f.expected) else {
        panic!("expected draft")
    };
    assert_eq!(serde_json::to_string(&draft).unwrap(), f.candidate_json);
    assert_eq!(
        team_store::baseline_v2_store::plan_sha256(&draft.plan).unwrap(),
        draft.plan_sha256
    );
    assert!(verify_candidate_json(
        &f.input_json,
        &f.expected,
        &f.candidate_json
    ));
    let team = Team::new(draft.plan.clone()).unwrap();
    assert_eq!(team.revision(), 0);
    assert_eq!(team.occupied_slots(), 0);
    assert!(draft
        .plan
        .tasks
        .iter()
        .all(|task| team.task_state(&task.task_id) == Some(&TaskState::Pending)));
    assert!(draft
        .task_mappings
        .iter()
        .all(|task| task.draft_state == "pending"));
    assert_eq!(draft.differences.len(), 1);
    assert!(!draft.import_authorized && !draft.execution_authorized);
    for candidate in [
        f.candidate_json.replacen(
            "\"draftState\":\"pending\"",
            "\"draftState\":\"accepted\"",
            1,
        ),
        f.candidate_json
            .replacen("\"importAuthorized\":false", "\"importAuthorized\":true", 1),
        f.candidate_json.replacen(
            "\"executionAuthorized\":false",
            "\"executionAuthorized\":true",
            1,
        ),
        f.candidate_json
            .replacen(&draft.plan_sha256, &"0".repeat(64), 1),
    ] {
        assert!(!verify_candidate_json(
            &f.input_json,
            &f.expected,
            &candidate
        ));
    }
}
#[test]
fn scope_and_input_digest_are_independent_and_mapping_is_order_stable() {
    let f = fixture();
    let (raw, expected) = changed(&f, |v| {
        v["roster"].as_array_mut().unwrap().reverse();
        v["tasks"].as_array_mut().unwrap().reverse();
        for t in v["tasks"].as_array_mut().unwrap() {
            t["dependencySourceTaskIds"]
                .as_array_mut()
                .unwrap()
                .reverse();
        }
    });
    let Report::Draft(original) = assess_ingress_json(&f.input_json, &f.expected) else {
        panic!()
    };
    let Report::Draft(reordered) = assess_ingress_json(&raw, &expected) else {
        panic!()
    };
    assert_eq!(original.plan, reordered.plan);
    assert_eq!(original.plan_sha256, reordered.plan_sha256);
    assert_ne!(original.input_sha256, reordered.input_sha256);
    blocked(&raw, &f.expected, IngressError::ScopeMismatch);
    let (raw, expected) = changed(&f, |v| {
        v["source"]["incarnationId"] = json!("fixture-ingress-dag:legacy-inc:other")
    });
    blocked(&raw, &expected, IngressError::ScopeMismatch);
    let (raw, expected) = changed(&f, |v| {
        v["target"]["incarnationId"] = json!("fixture-ingress-dag:v2-inc:other")
    });
    blocked(&raw, &expected, IngressError::ScopeMismatch);
    let (raw, mut expected) = changed(&f, |v| {
        v["target"]["incarnationId"] = json!("real-team-incarnation")
    });
    expected.target.incarnation_id = "real-team-incarnation".into();
    blocked(&raw, &expected, IngressError::ScopeMismatch);
}
#[test]
fn malformed_roster_dag_runtime_and_wire_cannot_return_candidate() {
    let f = fixture();
    let (raw, expected) = changed(&f, |v| {
        let m = v["roster"][0].clone();
        v["roster"].as_array_mut().unwrap().push(m);
    });
    blocked(&raw, &expected, IngressError::DuplicateMember);
    let (raw, expected) = changed(&f, |v| {
        let t = v["tasks"][0].clone();
        v["tasks"].as_array_mut().unwrap().push(t);
    });
    blocked(&raw, &expected, IngressError::DuplicateTask);
    let (raw, expected) = changed(&f, |v| {
        v["tasks"][0]["ownerSourceMemberId"] = json!("missing")
    });
    blocked(&raw, &expected, IngressError::UnknownOwner);
    let (raw, expected) = changed(&f, |v| {
        v["tasks"][0]["ownerSourceMemberId"] = json!("lead legacy")
    });
    blocked(&raw, &expected, IngressError::UnknownOwner);
    let (raw, expected) = changed(&f, |v| {
        v["tasks"][0]["dependencySourceTaskIds"]
            .as_array_mut()
            .unwrap()
            .push(json!("missing"))
    });
    blocked(&raw, &expected, IngressError::UnknownDependency);
    let (raw, expected) = changed(&f, |v| {
        let dep = v["tasks"][0]["dependencySourceTaskIds"][0].clone();
        v["tasks"][0]["dependencySourceTaskIds"]
            .as_array_mut()
            .unwrap()
            .push(dep);
    });
    blocked(&raw, &expected, IngressError::DuplicateDependency);
    let (raw, expected) = changed(&f, |v| {
        v["tasks"][2]["dependencySourceTaskIds"] = json!(["ticket:C"])
    });
    blocked(&raw, &expected, IngressError::DependencyCycle);
    let (raw, expected) = changed(&f, |v| v["roster"][1]["proposedRole"] = json!("worker"));
    blocked(&raw, &expected, IngressError::InvalidRoleRoster);
    let (raw, expected) = changed(&f, |v| v["tasks"][0]["legacyStatus"] = json!("running"));
    blocked(&raw, &expected, IngressError::InvalidWire);
    let (raw, expected) = changed(&f, |v| v["tasks"][0]["sourceTaskId"] = json!(" bad"));
    blocked(&raw, &expected, IngressError::InvalidIdentity);
    let (raw, expected) = changed(&f, |v| {
        v["roster"] = json!((0..257)
            .map(|n| json!({"sourceMemberId":format!("member-{n}"),"proposedRole":"worker"}))
            .collect::<Vec<_>>())
    });
    blocked(&raw, &expected, IngressError::LimitExceeded);
    let (raw, expected) = changed(&f, |v| {
        v["tasks"]=json!((0..1025).map(|n|json!({"sourceTaskId":format!("task-{n}"),"ownerSourceMemberId":"legacy member 🧪","dependencySourceTaskIds":[],"legacyStatus":"pending"})).collect::<Vec<_>>())
    });
    blocked(&raw, &expected, IngressError::LimitExceeded);
    let (raw, expected) = changed(&f, |v| {
        v["tasks"][0]["dependencySourceTaskIds"] = json!(vec!["task:A"; 8193])
    });
    blocked(&raw, &expected, IngressError::LimitExceeded);
    for raw in [
        f.input_json.replacen(
            r#""sourceTaskId":"ticket:C""#,
            r#""sourceTaskId":"\ud800""#,
            1,
        ),
        f.input_json.replacen(
            "\"schemaVersion\":2",
            "\"schemaVersion\":2,\"schemaVersion\":2",
            1,
        ),
        f.input_json.replacen(
            "\"legacyStatus\":\"pending\"",
            "\"legacyStatus\":\"pending\",\"acceptance\":\"accepted\"",
            1,
        ),
        f.input_json.replacen(
            "\"kind\":",
            "\"runtime\":{\"status\":\"idle\"},\"kind\":",
            1,
        ),
    ] {
        let mut expected = f.expected.clone();
        expected.input_sha256 = hash(&raw);
        blocked(&raw, &expected, IngressError::InvalidWire);
    }
    blocked(
        &"x".repeat(2 * 1024 * 1024 + 1),
        &f.expected,
        IngressError::LimitExceeded,
    );
    assert!(!verify_candidate_json(
        &f.input_json,
        &f.expected,
        &"x".repeat(4 * 1024 * 1024 + 1)
    ));
}
