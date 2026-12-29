use rusqlite::{params, Connection, OpenFlags};
use serde::Deserialize;
use std::{
    collections::BTreeMap,
    fs,
    path::PathBuf,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Barrier,
    },
    time::{SystemTime, UNIX_EPOCH},
};
use team_domain::baseline_v2::{Envelope, Error as DomainError, Event, Outcome, Plan, TaskState};
use team_store::baseline_v2_store::{inspect, plan_sha256, Genesis, StoreErrorV2, TeamStoreV2};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Fixture {
    plan: Plan,
    steps: Vec<Step>,
    final_revision: u64,
    final_states: BTreeMap<String, TaskState>,
}
#[derive(Deserialize)]
struct Step {
    envelope: Envelope,
    status: String,
    error: Option<DomainError>,
}
const FIXTURE: &str = include_str!("../../../../tests/fixtures/synthetic-team-plan-v2.json");
const PIN: &str = "e07e8362d4e2f6b1b58d3351c0d03131ad9c6b6a614535a12c9c503e48f3d97e";
fn fixture() -> Fixture {
    serde_json::from_str(FIXTURE).unwrap()
}
fn genesis() -> Genesis {
    let plan = fixture().plan;
    assert_eq!(plan_sha256(&plan).unwrap(), PIN);
    Genesis::new(plan, PIN).unwrap()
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
            "synthetic-v2-journal-{}-{now}-{}",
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
fn accepted(f: &Fixture, name: &str) -> Envelope {
    f.steps
        .iter()
        .find(|s| s.envelope.command_id.ends_with(&format!(":{name}")))
        .unwrap()
        .envelope
        .clone()
}

#[test]
fn committed_v2_fixture_reopens_and_only_acceptance_unblocks_dependencies() {
    let f = fixture();
    let g = genesis();
    let scratch = Scratch::new();
    let path = scratch.file("v2.sqlite");
    let mut store = TeamStoreV2::create(&path, g.clone()).unwrap();
    assert_eq!(g.plan(), &f.plan);
    assert_eq!(g.plan_sha256(), PIN);
    let mut receipts = vec![];
    for (idx, step) in f.steps.iter().enumerate() {
        let prior = store.load().unwrap().revision();
        let before = fs::read(&path).unwrap();
        match (step.status.as_str(), store.apply(step.envelope.clone())) {
            ("applied", Ok(Outcome::Applied(event))) => {
                assert_eq!(event.revision, prior + 1);
                receipts.push(event);
            }
            ("duplicate", Ok(Outcome::Duplicate { revision })) => {
                assert!(revision <= prior);
                assert_eq!(store.load().unwrap().revision(), prior);
                assert_eq!(fs::read(&path).unwrap(), before);
            }
            ("rejected", Err(StoreErrorV2::Domain(error))) => {
                assert_eq!(Some(error), step.error);
                assert_eq!(store.load().unwrap().revision(), prior);
                assert_eq!(fs::read(&path).unwrap(), before);
            }
            (status, got) => panic!("unexpected {status}: {got:?}"),
        }
        // Close and reopen repeatedly while work is pending and after review.
        if idx == 5 || idx == 9 || idx == 14 {
            drop(store);
            store = TeamStoreV2::open(&path, g.clone()).unwrap();
        }
    }
    assert_eq!(receipts.len() as u64, f.final_revision);
    let state = store.load().unwrap();
    assert_eq!(state.revision(), f.final_revision);
    for (task, expected) in &f.final_states {
        assert_eq!(state.task_state(task), Some(expected));
    }
    assert_eq!(state.occupied_slots(), 0);
    drop(store);
    let before = fs::read(&path).unwrap();
    let snapshot = inspect(&path, &g).unwrap();
    assert_eq!(snapshot.revision(), f.final_revision);
    assert_eq!(snapshot.plan(), &f.plan);
    for (task, state) in &f.final_states {
        assert_eq!(snapshot.task_state(task), Some(state));
    }
    let conn = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    let mut stmt = conn
        .prepare("SELECT payload FROM v2_accepted_events ORDER BY revision")
        .unwrap();
    let rows = stmt.query_map([], |r| r.get::<_, String>(0)).unwrap();
    let events: Vec<Event> = rows
        .map(|r| serde_json::from_str(&r.unwrap()).unwrap())
        .collect();
    assert_eq!(events, receipts);
    drop(stmt);
    drop(conn);
    assert_eq!(fs::read(&path).unwrap(), before);
    assert_eq!(fs::read_dir(&scratch.0).unwrap().count(), 1);
}

#[test]
fn invalid_later_batch_rolls_back_prior_insert_and_restart_preserves_exact_retry() {
    let f = fixture();
    let g = genesis();
    let scratch = Scratch::new();
    let path = scratch.file("batch.sqlite");
    let mut store = TeamStoreV2::create(&path, g.clone()).unwrap();
    let before = fs::read(&path).unwrap();
    let first = accepted(&f, "admit-a");
    let mut invalid = accepted(&f, "dep-first");
    invalid.expected_revision = 1;
    assert!(matches!(
        store.apply_batch(vec![first.clone(), invalid]),
        Err(StoreErrorV2::Domain(DomainError::DependencyUnaccepted))
    ));
    assert_eq!(store.load().unwrap().revision(), 0);
    assert_eq!(fs::read(&path).unwrap(), before);
    let second = accepted(&f, "admit-d");
    assert_eq!(
        store
            .apply_batch(vec![first.clone(), second.clone()])
            .unwrap()
            .len(),
        2
    );
    drop(store);
    let mut store = TeamStoreV2::open(&path, g.clone()).unwrap();
    let before = fs::read(&path).unwrap();
    assert_eq!(
        store.apply_batch(vec![first.clone(), second]).unwrap(),
        vec![
            Outcome::Duplicate { revision: 1 },
            Outcome::Duplicate { revision: 2 }
        ]
    );
    let mut conflict = first;
    conflict.expected_revision = 2;
    assert!(matches!(
        store.apply(conflict),
        Err(StoreErrorV2::Domain(DomainError::CommandConflict))
    ));
    assert!(matches!(
        store.apply_batch(vec![]),
        Err(StoreErrorV2::InvalidBatchSize)
    ));
    assert_eq!(store.load().unwrap().revision(), 2);
    assert_eq!(fs::read(&path).unwrap(), before);
}

#[test]
fn concurrent_connections_serialize_revision_and_exact_duplicate() {
    let f = fixture();
    let g = genesis();
    let scratch = Scratch::new();
    let path = scratch.file("concurrent.sqlite");
    drop(TeamStoreV2::create(&path, g.clone()).unwrap());
    let first = accepted(&f, "admit-a");
    let mut other = accepted(&f, "admit-d");
    other.expected_revision = 0;
    let run = |envelopes: Vec<Envelope>| {
        let barrier = Arc::new(Barrier::new(envelopes.len()));
        let handles: Vec<_> = envelopes
            .into_iter()
            .map(|e| {
                let path = path.clone();
                let g = g.clone();
                let barrier = barrier.clone();
                std::thread::spawn(move || {
                    let mut store = TeamStoreV2::open(&path, g).unwrap();
                    barrier.wait();
                    store.apply(e)
                })
            })
            .collect();
        handles
            .into_iter()
            .map(|h| h.join().unwrap())
            .collect::<Vec<_>>()
    };
    let outcomes = run(vec![first.clone(), other.clone()]);
    assert_eq!(
        outcomes
            .iter()
            .filter(|r| matches!(r, Ok(Outcome::Applied(_))))
            .count(),
        1
    );
    assert_eq!(
        outcomes
            .iter()
            .filter(|r| matches!(r, Err(StoreErrorV2::Domain(DomainError::RevisionConflict))))
            .count(),
        1
    );
    let committed = outcomes
        .into_iter()
        .find_map(|r| match r {
            Ok(Outcome::Applied(event)) => Some(event.envelope),
            _ => None,
        })
        .unwrap();
    let duplicate = run(vec![committed.clone(), committed]);
    assert!(duplicate
        .into_iter()
        .all(|r| matches!(r, Ok(Outcome::Duplicate { revision: 1 }))));
    assert_eq!(inspect(&path, &g).unwrap().revision(), 1);
}

#[test]
fn exact_plan_pin_cross_generation_and_v1_file_isolation() {
    let f = fixture();
    let g = genesis();
    let scratch = Scratch::new();
    let path = scratch.file("v2.sqlite");
    let mut different = f.plan.clone();
    different.tasks[1].dependency_ids.clear();
    assert!(matches!(
        Genesis::new(different.clone(), PIN),
        Err(StoreErrorV2::IdentityMismatch)
    ));
    let wrong = Genesis::new(different.clone(), &plan_sha256(&different).unwrap()).unwrap();
    let mut reset = f.plan.clone();
    reset.incarnation_id = "fixture-v2-dag:v2-inc:reset".into();
    let reset_genesis = Genesis::new(reset.clone(), &plan_sha256(&reset).unwrap()).unwrap();
    drop(TeamStoreV2::create(&path, g.clone()).unwrap());
    let original = fs::read(&path).unwrap();
    assert!(matches!(
        TeamStoreV2::open(&path, wrong.clone()),
        Err(StoreErrorV2::IdentityMismatch)
    ));
    assert!(matches!(
        inspect(&path, &wrong),
        Err(StoreErrorV2::IdentityMismatch)
    ));
    assert!(matches!(
        inspect(&path, &reset_genesis),
        Err(StoreErrorV2::IdentityMismatch)
    ));
    assert!(TeamStoreV2::create(&path, g.clone()).is_err());
    let missing = scratch.file("missing.sqlite");
    assert!(inspect(&missing, &g).is_err());
    assert!(!missing.exists());
    assert_eq!(fs::read(&path).unwrap(), original);

    let v1 = scratch.file("v1.sqlite");
    drop(
        team_store::TeamStore::create(
            &v1,
            team_store::Genesis {
                team_id: "old".into(),
                incarnation_id: "old-inc".into(),
                capacity: 1,
            },
        )
        .unwrap(),
    );
    let old = fs::read(&v1).unwrap();
    assert!(matches!(
        TeamStoreV2::open(&v1, g.clone()),
        Err(StoreErrorV2::UnsupportedStore)
    ));
    assert!(matches!(
        inspect(&v1, &g),
        Err(StoreErrorV2::UnsupportedStore)
    ));
    assert_eq!(fs::read(&v1).unwrap(), old);
    assert!(team_store::TeamStore::open(
        &path,
        team_store::Genesis {
            team_id: "old".into(),
            incarnation_id: "old-inc".into(),
            capacity: 1
        }
    )
    .is_err());
    assert_eq!(fs::read(&path).unwrap(), original);
}

#[test]
fn corrupt_plan_head_chain_rows_or_schema_fail_closed() {
    let f = fixture();
    let g = genesis();
    let scratch = Scratch::new();
    for (idx, sql) in [
        "UPDATE v2_genesis SET plan_sha256=printf('%064d',0)",
        "UPDATE v2_genesis SET plan_json=plan_json||' '",
        "UPDATE v2_genesis SET revision=2",
        "UPDATE v2_genesis SET head_sha256=printf('%064d',0)",
        "DELETE FROM v2_accepted_events",
        "UPDATE v2_accepted_events SET payload=replace(payload,'task:a','task:d')",
        "UPDATE v2_accepted_events SET command_id='other-command'",
        "UPDATE v2_accepted_events SET chain_sha256=printf('%064d',0)",
        "UPDATE v2_accepted_events SET payload=printf('%070000d',0)",
        "CREATE TABLE extra(unexpected TEXT)",
        "CREATE TRIGGER surprise AFTER UPDATE ON v2_genesis BEGIN SELECT 1; END",
    ]
    .into_iter()
    .enumerate()
    {
        let path = scratch.file(&format!("bad-{idx}.sqlite"));
        let mut store = TeamStoreV2::create(&path, g.clone()).unwrap();
        store.apply(accepted(&f, "admit-a")).unwrap();
        drop(store);
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(sql).unwrap();
        drop(conn);
        let before = fs::read(&path).unwrap();
        assert!(inspect(&path, &g).is_err(), "corruption accepted: {idx}");
        assert!(
            TeamStoreV2::open(&path, g.clone()).is_err(),
            "corrupt writer opened: {idx}"
        );
        assert_eq!(fs::read(&path).unwrap(), before);
    }
}

#[test]
fn rehashed_invalid_domain_event_is_not_accepted_by_replay() {
    use sha2::{Digest, Sha256};
    let f = fixture();
    let g = genesis();
    let scratch = Scratch::new();
    let path = scratch.file("rehash.sqlite");
    let mut store = TeamStoreV2::create(&path, g.clone()).unwrap();
    store.apply(accepted(&f, "admit-a")).unwrap();
    drop(store);
    // A well-formed event with recalculated chain hash is still invalid: b
    // cannot be admitted before a has any independent accepted result.
    let envelope = accepted(&f, "dep-first");
    let event = Event {
        revision: 1,
        envelope,
    };
    let payload = serde_json::to_string(&event).unwrap();
    let chain = {
        let mut hash = Sha256::new();
        hash.update(b"pi-team-v2-event-chain\0");
        hash.update(PIN.as_bytes());
        hash.update(payload.as_bytes());
        format!("{:x}", hash.finalize())
    };
    let conn = Connection::open(&path).unwrap();
    conn.execute(
        "UPDATE v2_accepted_events SET command_id=?1,payload=?2,chain_sha256=?3",
        params![event.envelope.command_id, payload, chain],
    )
    .unwrap();
    conn.execute("UPDATE v2_genesis SET head_sha256=?1", [chain])
        .unwrap();
    drop(conn);
    assert!(matches!(inspect(&path, &g), Err(StoreErrorV2::CorruptLog)));
}

#[test]
fn readonly_refuses_wal_and_unowned_aliases_without_creating_sidecars() {
    let g = genesis();
    let scratch = Scratch::new();
    let path = scratch.file("wal.sqlite");
    drop(TeamStoreV2::create(&path, g.clone()).unwrap());
    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        let symlink_path = scratch.file("symlink");
        symlink(&path, &symlink_path).unwrap();
        assert!(matches!(
            inspect(&symlink_path, &g),
            Err(StoreErrorV2::InvalidPath)
        ));
        fs::remove_file(symlink_path).unwrap();
        let hardlink = scratch.file("hardlink");
        fs::hard_link(&path, &hardlink).unwrap();
        assert!(matches!(
            inspect(&hardlink, &g),
            Err(StoreErrorV2::InvalidPath)
        ));
        fs::remove_file(hardlink).unwrap();
    }
    let conn = Connection::open(&path).unwrap();
    let mode: String = conn
        .query_row("PRAGMA journal_mode=WAL", [], |r| r.get(0))
        .unwrap();
    assert_eq!(mode, "wal");
    drop(conn);
    let before = fs::read(&path).unwrap();
    let inventory = fs::read_dir(&scratch.0).unwrap().count();
    assert!(matches!(
        inspect(&path, &g),
        Err(StoreErrorV2::UnsupportedStore)
    ));
    assert!(matches!(
        TeamStoreV2::open(&path, g.clone()),
        Err(StoreErrorV2::UnsupportedStore)
    ));
    assert_eq!(fs::read_dir(&scratch.0).unwrap().count(), inventory);
    assert_eq!(fs::read(&path).unwrap(), before);
}
