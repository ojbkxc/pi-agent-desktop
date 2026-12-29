use rusqlite::Connection;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::PathBuf,
    sync::atomic::{AtomicU64, Ordering},
    time::{SystemTime, UNIX_EPOCH},
};
use team_domain::baseline_v2::{Command, Plan, TaskState};
use team_store::baseline_v2_receipt::{
    verify_receipt_json, ExpectedHeadV2, ReceiptError, ReplayReceiptV2,
};
use team_store::baseline_v2_store::{inspect_receipt, Genesis, TeamStoreV2};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Fixture {
    plan: Plan,
    plan_sha256: String,
    cases: Vec<Case>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Case {
    revision: u64,
    head_sha256: String,
    receipt_json: String,
}
impl Case {
    fn expected(&self) -> ExpectedHeadV2 {
        ExpectedHeadV2 {
            revision: self.revision,
            head_sha256: self.head_sha256.clone(),
        }
    }
}
const FIXTURE: &str = include_str!("../../../../tests/fixtures/synthetic-v2-replay-receipts.json");
fn fixture() -> Fixture {
    serde_json::from_str(FIXTURE).unwrap()
}
struct Scratch(PathBuf);
impl Scratch {
    fn new() -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let p = std::env::temp_dir().join(format!(
            "synthetic-v2-receipt-{}-{now}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&p).unwrap();
        Self(p)
    }
    fn file(&self, name: &str) -> PathBuf {
        self.0.join(name)
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn sqlite_read_transaction_matches_exact_fixed_receipt_bytes_and_independent_head() {
    let f = fixture();
    let g = Genesis::new(f.plan, &f.plan_sha256).unwrap();
    let scratch = Scratch::new();
    let path = scratch.file("v2.sqlite");
    let final_expected: ReplayReceiptV2 = serde_json::from_str(&f.cases[2].receipt_json).unwrap();
    let mut writer = TeamStoreV2::create(&path, g.clone()).unwrap();
    let mut revision = 0usize;
    for case in &f.cases {
        while revision < case.revision as usize {
            writer
                .apply(final_expected.events[revision].envelope.clone())
                .unwrap();
            revision += 1;
        }
        drop(writer);
        let before = fs::read(&path).unwrap();
        let receipt = inspect_receipt(&path, &g).unwrap();
        let raw = serde_json::to_string(&receipt).unwrap();
        assert_eq!(raw, case.receipt_json);
        assert_eq!(
            verify_receipt_json(&raw, &g, &case.expected()).unwrap(),
            receipt
        );
        assert!(!receipt.import_authorized && !receipt.execution_authorized);
        assert_eq!(fs::read(&path).unwrap(), before);
        assert_eq!(fs::read_dir(&scratch.0).unwrap().count(), 1);
        if case.revision == 3 {
            assert!(matches!(
                receipt.task_states[0].state,
                TaskState::Reported { .. }
            ));
            assert_eq!(receipt.task_states[1].state, TaskState::Pending);
            assert_eq!(receipt.occupied_slots, 2);
        }
        writer = TeamStoreV2::open(&path, g.clone()).unwrap();
    }
    drop(writer);
    let conn = Connection::open(&path).unwrap();
    conn.execute("UPDATE v2_genesis SET head_sha256=printf('%064d',0)", [])
        .unwrap();
    drop(conn);
    let before = fs::read(&path).unwrap();
    assert!(inspect_receipt(&path, &g).is_err());
    assert_eq!(fs::read(&path).unwrap(), before);
}
#[test]
fn native_receipt_rejects_wrong_scope_schema_head_derived_state_and_ambiguous_bytes() {
    let f = fixture();
    let g = Genesis::new(f.plan, &f.plan_sha256).unwrap();
    let c = &f.cases[1];
    let receipt: ReplayReceiptV2 = serde_json::from_str(&c.receipt_json).unwrap();
    let mut bad = receipt.clone();
    bad.schema_version = 3;
    assert_eq!(
        verify_receipt_json(&serde_json::to_string(&bad).unwrap(), &g, &c.expected()),
        Err(ReceiptError::InvalidWire)
    );
    let mut bad = receipt.clone();
    bad.scope.incarnation_id = "fixture-v2-dag:v2-inc:other".into();
    assert_eq!(
        verify_receipt_json(&serde_json::to_string(&bad).unwrap(), &g, &c.expected()),
        Err(ReceiptError::ScopeMismatch)
    );
    let mut bad = receipt.clone();
    bad.plan.tasks[1].dependency_ids.clear();
    assert_eq!(
        verify_receipt_json(&serde_json::to_string(&bad).unwrap(), &g, &c.expected()),
        Err(ReceiptError::ScopeMismatch)
    );
    let mut bad = receipt.clone();
    bad.task_states[0].state = TaskState::Accepted {
        result_id: "fixture-v2-dag:result:a".into(),
        reviewer_id: "fixture-v2-dag:member:reviewer".into(),
    };
    assert_eq!(
        verify_receipt_json(&serde_json::to_string(&bad).unwrap(), &g, &c.expected()),
        Err(ReceiptError::DerivedStateMismatch)
    );
    let mut bad = receipt.clone();
    bad.occupied_slots = 0;
    assert_eq!(
        verify_receipt_json(&serde_json::to_string(&bad).unwrap(), &g, &c.expected()),
        Err(ReceiptError::DerivedStateMismatch)
    );
    let mut bad = receipt.clone();
    bad.events.pop();
    assert_eq!(
        verify_receipt_json(&serde_json::to_string(&bad).unwrap(), &g, &c.expected()),
        Err(ReceiptError::InvalidReplay)
    );
    let mut bad = receipt.clone();
    bad.execution_authorized = true;
    assert_eq!(
        verify_receipt_json(&serde_json::to_string(&bad).unwrap(), &g, &c.expected()),
        Err(ReceiptError::InvalidWire)
    );
    let duplicate = c.receipt_json.replacen(
        "\"schemaVersion\":2",
        "\"schemaVersion\":2,\"schemaVersion\":2",
        1,
    );
    assert_eq!(
        verify_receipt_json(&duplicate, &g, &c.expected()),
        Err(ReceiptError::InvalidWire)
    );
    assert_eq!(
        verify_receipt_json(&c.receipt_json, &g, &f.cases[0].expected()),
        Err(ReceiptError::HeadMismatch)
    );
}
#[test]
fn rehashed_invalid_dependency_event_still_denied() {
    let f = fixture();
    let g = Genesis::new(f.plan, &f.plan_sha256).unwrap();
    let c = &f.cases[1];
    let mut receipt: ReplayReceiptV2 = serde_json::from_str(&c.receipt_json).unwrap();
    receipt.events[0].envelope.command = Command::AdmitTask {
        task_id: "fixture-v2-dag:task:b".into(),
    };
    let mut head = f.plan_sha256;
    for event in &receipt.events {
        let mut h = Sha256::new();
        h.update(b"pi-team-v2-event-chain\0");
        h.update(head.as_bytes());
        h.update(serde_json::to_vec(&event).unwrap());
        head = format!("{:x}", h.finalize());
    }
    receipt.head_sha256 = head.clone();
    let expected = ExpectedHeadV2 {
        revision: c.revision,
        head_sha256: head,
    };
    assert_eq!(
        verify_receipt_json(&serde_json::to_string(&receipt).unwrap(), &g, &expected),
        Err(ReceiptError::InvalidReplay)
    );
}
