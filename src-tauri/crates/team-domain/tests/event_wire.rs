#![cfg(feature = "wire")]

use serde_json::{json, Value};
use team_domain::wire::{
    decode_envelope_json, decode_event_json, encode_envelope_json, encode_event_json,
    MAX_SAFE_REVISION,
};
use team_domain::{Acceptance, Delivery, Error, Event, Host, Team};

const FIXTURE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../tests/fixtures/team-events-v1.json"
));

fn fixture() -> Value {
    serde_json::from_str(FIXTURE).unwrap()
}

fn event(index: usize) -> Value {
    fixture()["events"][index].clone()
}

fn reject(mutator: impl FnOnce(&mut Value)) {
    let mut row = event(2); // AdmitAttempt, including full nested identity.
    mutator(&mut row);
    assert!(
        decode_event_json(&row.to_string()).is_err(),
        "invalid event accepted: {row}"
    );
}

#[test]
fn shared_fixture_all_command_kinds_round_trip_and_actual_domain_replay() {
    let fixture = fixture();
    let events: Vec<Event> = fixture["events"]
        .as_array()
        .unwrap()
        .iter()
        .map(|value| {
            let decoded = decode_event_json(&value.to_string()).unwrap();
            let output = encode_event_json(&decoded).unwrap();
            assert_eq!(serde_json::from_str::<Value>(&output).unwrap(), *value);
            let encoded_envelope = encode_envelope_json(&decoded.envelope).unwrap();
            assert_eq!(
                serde_json::from_str::<Value>(&encoded_envelope).unwrap(),
                value["envelope"]
            );
            assert_eq!(
                decode_envelope_json(&encoded_envelope).unwrap(),
                decoded.envelope
            );
            decoded
        })
        .collect();
    let team = Team::replay(
        fixture["teamId"].as_str().unwrap().to_owned(),
        fixture["incarnationId"].as_str().unwrap().to_owned(),
        fixture["capacity"].as_u64().unwrap() as usize,
        events,
    )
    .unwrap();
    assert_eq!(
        team.revision(),
        fixture["events"].as_array().unwrap().len() as u64
    );
    assert_eq!(team.accepted_result("task-a"), Some("result-a"));
    assert_eq!(team.accepted_result("task-b"), None);
    assert_eq!(team.attempt("attempt-a").unwrap().host, Host::Exited);
    assert_eq!(
        team.attempt("attempt-b").unwrap().acceptance,
        Acceptance::Rejected
    );
    assert_eq!(
        team.attempt("attempt-c").unwrap().delivery,
        Delivery::NotSent
    );
    assert_eq!(team.occupied_slots(), 0);
}

#[test]
fn keys_must_be_exact_at_all_levels_and_variants() {
    for key in ["revision", "envelope"] {
        reject(|row| {
            row.as_object_mut().unwrap().remove(key);
        });
    }
    for key in [
        "schemaVersion",
        "teamId",
        "incarnationId",
        "expectedRevision",
        "commandId",
        "command",
    ] {
        reject(|row| {
            row["envelope"].as_object_mut().unwrap().remove(key);
        });
    }
    for key in ["type", "identity"] {
        reject(|row| {
            row["envelope"]["command"]
                .as_object_mut()
                .unwrap()
                .remove(key);
        });
    }
    for key in ["taskId", "assignmentId", "attemptId", "workerId"] {
        reject(|row| {
            row["envelope"]["command"]["identity"]
                .as_object_mut()
                .unwrap()
                .remove(key);
        });
    }
    reject(|row| {
        row["extra"] = json!(true);
    });
    reject(|row| {
        row["envelope"]["extra"] = json!(true);
    });
    reject(|row| {
        row["envelope"]["command"]["extra"] = json!(true);
    });
    reject(|row| {
        row["envelope"]["command"]["identity"]["extra"] = json!(true);
    });
    reject(|row| {
        row["envelope"]["command"]["type"] = json!("mystery");
    });
    reject(|row| {
        row["envelope"]["command"] = json!({"type":"register_task","taskId":"a","identity":{}});
    });
    for raw in fixture()["events"].as_array().unwrap() {
        let command = raw["envelope"]["command"].as_object().unwrap();
        for key in command.keys().filter(|key| *key != "type") {
            let mut invalid = raw.clone();
            invalid["envelope"]["command"]
                .as_object_mut()
                .unwrap()
                .remove(key);
            assert!(decode_event_json(&invalid.to_string()).is_err());
        }
    }
}

#[test]
fn repeated_keys_and_invalid_json_rejected_at_each_level() {
    let raw = event(2).to_string();
    for key in [
        "\"revision\":3",
        "\"schemaVersion\":1",
        "\"type\":\"admit_attempt\"",
        "\"workerId\":\"worker-a\"",
    ] {
        assert!(raw.contains(key), "fixture JSON field missing: {key}");
        let duplicated = raw.replace(key, &format!("{key},{key}"));
        assert!(
            decode_event_json(&duplicated).is_err(),
            "duplicate accepted: {key}"
        );
    }
    for raw in [
        "",
        "{",
        "null",
        "[]",
        "{}",
        "{\"revision\":3}",
        "{\"revision\":3} {}",
    ] {
        assert!(decode_event_json(raw).is_err());
    }
}

#[test]
fn native_ids_versions_and_safe_revisions_rejected_before_replay() {
    for value in [
        json!(null),
        json!(""),
        json!(" "),
        json!(" leading"),
        json!("\u{feff}"),
        json!("\u{feff}valid"),
        json!("a\nb"),
        json!("x".repeat(257)),
        json!(7),
    ] {
        reject(|row| {
            row["envelope"]["teamId"] = value.clone();
        });
        reject(|row| {
            row["envelope"]["incarnationId"] = value.clone();
        });
        reject(|row| {
            row["envelope"]["commandId"] = value.clone();
        });
        reject(|row| {
            row["envelope"]["command"]["identity"]["workerId"] = value.clone();
        });
    }
    for value in [json!(null), json!(2), json!("1"), json!(true), json!(1.1)] {
        reject(|row| {
            row["envelope"]["schemaVersion"] = value;
        });
    }
    for value in [
        json!(null),
        json!(-1),
        json!(0.5),
        json!(MAX_SAFE_REVISION + 1),
        json!("3"),
    ] {
        reject(|row| {
            row["revision"] = value.clone();
        });
        reject(|row| {
            row["envelope"]["expectedRevision"] = value.clone();
        });
    }
    reject(|row| {
        row["revision"] = json!(4);
    });
    reject(|row| {
        row["revision"] = json!(MAX_SAFE_REVISION + 1);
        row["envelope"]["expectedRevision"] = json!(MAX_SAFE_REVISION);
    });
    let mut boundary = event(2);
    boundary["revision"] = json!(MAX_SAFE_REVISION);
    boundary["envelope"]["expectedRevision"] = json!(MAX_SAFE_REVISION - 1);
    assert_eq!(
        decode_event_json(&boundary.to_string()).unwrap().revision,
        MAX_SAFE_REVISION
    );
    let mut encoded = decode_event_json(&event(2).to_string()).unwrap();
    encoded.envelope.expected_revision = MAX_SAFE_REVISION;
    assert!(encode_event_json(&encoded).is_err());
    assert!(encode_envelope_json(&encoded.envelope).is_err());
}

#[test]
fn enum_and_static_payload_validation_is_not_acceptance_authority() {
    for (index, key) in [
        (3, "delivery"),
        (4, "host"),
        (5, "activity"),
        (13, "disposition"),
    ] {
        let mut row = event(index);
        row["envelope"]["command"][key] = json!("fiction");
        assert!(decode_event_json(&row.to_string()).is_err());
    }
    let mut row = event(9);
    row["envelope"]["command"]["resultId"] = json!(" ");
    assert!(decode_event_json(&row.to_string()).is_err());
    let mut row = event(10);
    row["envelope"]["command"]["reviewerId"] = json!(null);
    assert!(decode_event_json(&row.to_string()).is_err());

    // A syntactically valid but forged self-review cannot survive actual replay.
    let events = fixture()["events"].as_array().unwrap()[..=10].to_vec();
    let mut forged = events.clone();
    forged[10]["envelope"]["command"]["reviewerId"] = json!("worker-a");
    let replay = |rows: Vec<Value>| {
        Team::replay(
            "team-fixture".into(),
            "inc-fixture".into(),
            2,
            rows.iter()
                .map(|row| decode_event_json(&row.to_string()).unwrap()),
        )
    };
    assert_eq!(replay(forged), Err(Error::SelfAcceptance));
    assert!(replay(events.clone()).is_ok());

    // Valid JSON with a wrong team, skipped revision, or repeated command also
    // needs domain replay; parsing alone cannot classify it as accepted.
    let mut wrong_team = events.clone();
    wrong_team[2]["envelope"]["teamId"] = json!("other-team");
    assert_eq!(replay(wrong_team), Err(Error::InvalidIdentity));
    let mut duplicate = events.clone();
    duplicate[2]["envelope"]["commandId"] = duplicate[0]["envelope"]["commandId"].clone();
    assert_eq!(replay(duplicate), Err(Error::DuplicateCommandConflict));
    let mut gap = events;
    gap.remove(2);
    assert_eq!(replay(gap), Err(Error::ReplayConflict));
}

#[test]
fn shared_raw_cases_match_typescript_static_validity() {
    let cases: Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../tests/fixtures/team-event-wire-cases-v1.json"
    )))
    .unwrap();
    let cases = cases.as_array().unwrap();
    assert!(cases.len() >= 72);
    for row in cases {
        let raw = row["json"].as_str().unwrap();
        let expected = row["valid"].as_bool().unwrap();
        let actual = match row["kind"].as_str().unwrap() {
            "event" => decode_event_json(raw).is_ok(),
            "envelope" => decode_envelope_json(raw).is_ok(),
            _ => panic!("unrecognized fixture kind"),
        };
        assert_eq!(actual, expected, "{}", row["name"]);
    }
}
