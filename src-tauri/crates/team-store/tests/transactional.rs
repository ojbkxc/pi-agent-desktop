use rusqlite::{params, Connection};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Barrier},
    thread,
    time::{SystemTime, UNIX_EPOCH},
};
use team_domain::{
    Acceptance, Activity, ApplyOutcome, AttemptRef, Command, Delivery, Envelope,
    Error as DomainError, Host, SCHEMA_VERSION,
};
use team_store::{Genesis, StoreError, TeamStore, MAX_EVENT_BYTES};

struct Fixture {
    dir: PathBuf,
}
impl Fixture {
    fn new() -> Self {
        use std::sync::atomic::{AtomicU64, Ordering};
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let instant = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "pi-team-store-{}-{instant}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir(&dir).unwrap();
        Self { dir }
    }
    fn path(&self) -> PathBuf {
        self.dir.join("team.sqlite3")
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}
fn genesis() -> Genesis {
    Genesis {
        team_id: "team".into(),
        incarnation_id: "incarnation".into(),
        capacity: 1,
    }
}
fn cmd(id: &str, expected_revision: u64, command: Command) -> Envelope {
    Envelope {
        schema_version: SCHEMA_VERSION,
        team_id: "team".into(),
        incarnation_id: "incarnation".into(),
        expected_revision,
        command_id: id.into(),
        command,
    }
}
fn register(id: &str, rev: u64, task_id: &str) -> Envelope {
    cmd(
        id,
        rev,
        Command::RegisterTask {
            task_id: task_id.into(),
        },
    )
}
fn identity() -> AttemptRef {
    AttemptRef {
        task_id: "task".into(),
        assignment_id: "assignment".into(),
        attempt_id: "attempt".into(),
        worker_id: "worker".into(),
    }
}
fn count(path: &Path) -> i64 {
    let connection = Connection::open(path).unwrap();
    connection
        .query_row("SELECT count(*) FROM accepted_events", [], |row| row.get(0))
        .unwrap()
}
fn assert_applied(result: ApplyOutcome, revision: u64) {
    match result {
        ApplyOutcome::Applied(event) => assert_eq!(event.revision, revision),
        other => panic!("expected newly applied, got {other:?}"),
    }
}

#[test]
fn create_never_overwrites_and_open_never_creates() {
    let fixture = Fixture::new();
    let path = fixture.path();
    assert!(TeamStore::open(&path, genesis()).is_err());
    assert!(!path.exists());
    std::fs::write(&path, b"not our database").unwrap();
    assert!(TeamStore::create(&path, genesis()).is_err());
    assert_eq!(std::fs::read(&path).unwrap(), b"not our database");
    // Opening an unrelated SQLite store must not initialize or mutate it.
    let foreign_path = fixture.dir.join("foreign.sqlite3");
    let foreign = Connection::open(&foreign_path).unwrap();
    foreign
        .execute_batch("CREATE TABLE unrelated(id INTEGER); INSERT INTO unrelated VALUES(5);")
        .unwrap();
    drop(foreign);
    let before = std::fs::read(&foreign_path).unwrap();
    assert!(matches!(
        TeamStore::open(&foreign_path, genesis()),
        Err(StoreError::UnsupportedStore)
    ));
    assert_eq!(std::fs::read(&foreign_path).unwrap(), before);
}

#[test]
fn restart_replays_real_domain_and_retains_idempotency() {
    let fixture = Fixture::new();
    let path = fixture.path();
    let mut store = TeamStore::create(&path, genesis()).unwrap();
    let reg = register("register", 0, "task");
    assert_applied(store.apply(reg.clone()).unwrap(), 1);
    let attempt = identity();
    assert_applied(
        store
            .apply(cmd(
                "admit",
                1,
                Command::AdmitAttempt {
                    identity: attempt.clone(),
                },
            ))
            .unwrap(),
        2,
    );
    assert_applied(
        store
            .apply(cmd(
                "delivery",
                2,
                Command::RecordDelivery {
                    identity: attempt.clone(),
                    delivery: Delivery::Uncertain,
                },
            ))
            .unwrap(),
        3,
    );
    assert_applied(
        store
            .apply(cmd(
                "host",
                3,
                Command::ObserveHost {
                    identity: attempt.clone(),
                    host: Host::Unreachable,
                },
            ))
            .unwrap(),
        4,
    );
    assert_applied(
        store
            .apply(cmd(
                "activity",
                4,
                Command::ObserveActivity {
                    identity: attempt.clone(),
                    activity: Activity::Idle,
                },
            ))
            .unwrap(),
        5,
    );
    drop(store);

    let mut store = TeamStore::open(&path, genesis()).unwrap();
    let team = store.load().unwrap();
    assert_eq!(team.revision(), 5);
    assert_eq!(
        team.occupied_slots(),
        1,
        "uncertain/lost contact/idle never free the slot"
    );
    let stored = team.attempt(&attempt.attempt_id).unwrap();
    assert_eq!(stored.delivery, Delivery::Uncertain);
    assert_eq!(stored.host, Host::Unreachable);
    assert_eq!(stored.activity, Activity::Idle);
    assert_eq!(stored.acceptance, Acceptance::Unknown);
    assert_eq!(
        store.apply(reg).unwrap(),
        ApplyOutcome::Duplicate { revision: 1 }
    );
    assert!(matches!(
        store.apply(register("register", 0, "different")),
        Err(StoreError::Domain(DomainError::DuplicateCommandConflict))
    ));
    assert!(matches!(
        store.apply(register("stale", 2, "second")),
        Err(StoreError::Domain(DomainError::RevisionConflict {
            current: 5
        }))
    ));
    assert_eq!(count(&path), 5);
    assert_eq!(store.load().unwrap().revision(), 5);
}

#[test]
fn identity_mismatch_does_not_create_another_incarnation() {
    let fixture = Fixture::new();
    let path = fixture.path();
    drop(TeamStore::create(&path, genesis()).unwrap());
    for wrong in [genesis(), genesis(), genesis()]
        .into_iter()
        .enumerate()
        .map(|(i, mut value)| {
            match i {
                0 => value.team_id = "other".into(),
                1 => value.incarnation_id = "other".into(),
                _ => value.capacity = 2,
            };
            value
        })
    {
        assert!(matches!(
            TeamStore::open(&path, wrong),
            Err(StoreError::IdentityMismatch)
        ));
    }
    assert_eq!(count(&path), 0);
}

#[test]
fn immediate_write_transaction_serializes_concurrent_conflicts() {
    let fixture = Fixture::new();
    let path = fixture.path();
    drop(TeamStore::create(&path, genesis()).unwrap());
    let barrier = Arc::new(Barrier::new(2));
    let workers: Vec<_> = ["a", "b"]
        .into_iter()
        .map(|name| {
            let path = path.clone();
            let barrier = barrier.clone();
            thread::spawn(move || {
                let mut store = TeamStore::open(&path, genesis()).unwrap();
                barrier.wait();
                store.apply(register(name, 0, name))
            })
        })
        .collect();
    let outcomes: Vec<_> = workers
        .into_iter()
        .map(|worker| worker.join().unwrap())
        .collect();
    assert_eq!(
        outcomes
            .iter()
            .filter(|o| matches!(o, Ok(ApplyOutcome::Applied(_))))
            .count(),
        1
    );
    assert_eq!(
        outcomes
            .iter()
            .filter(|o| matches!(
                o,
                Err(StoreError::Domain(DomainError::RevisionConflict {
                    current: 1
                }))
            ))
            .count(),
        1
    );
    assert_eq!(count(&path), 1);
    assert_eq!(
        TeamStore::open(&path, genesis())
            .unwrap()
            .load()
            .unwrap()
            .revision(),
        1
    );
}

#[test]
fn concurrent_identical_idempotent_requests_append_once() {
    let fixture = Fixture::new();
    let path = fixture.path();
    drop(TeamStore::create(&path, genesis()).unwrap());
    let barrier = Arc::new(Barrier::new(2));
    let workers: Vec<_> = (0..2)
        .map(|_| {
            let path = path.clone();
            let barrier = barrier.clone();
            thread::spawn(move || {
                let mut store = TeamStore::open(&path, genesis()).unwrap();
                barrier.wait();
                store.apply(register("same", 0, "task")).unwrap()
            })
        })
        .collect();
    let outcomes: Vec<_> = workers
        .into_iter()
        .map(|worker| worker.join().unwrap())
        .collect();
    assert_eq!(
        outcomes
            .iter()
            .filter(|o| matches!(o, ApplyOutcome::Applied(_)))
            .count(),
        1
    );
    assert_eq!(
        outcomes
            .iter()
            .filter(|o| matches!(o, ApplyOutcome::Duplicate { revision: 1 }))
            .count(),
        1
    );
    assert_eq!(count(&path), 1);
}

#[test]
fn injected_failure_between_event_and_head_rolls_back_atomically() {
    let fixture = Fixture::new();
    let path = fixture.path();
    let mut store = TeamStore::create(&path, genesis()).unwrap();
    assert_applied(store.apply(register("first", 0, "task")).unwrap(), 1);
    let fault = Connection::open(&path).unwrap();
    fault.execute_batch("CREATE TRIGGER fail_head BEFORE UPDATE OF revision ON genesis BEGIN SELECT RAISE(ABORT,'injected fault'); END;").unwrap();
    let pending = register("second", 1, "other");
    assert!(matches!(
        store.apply(pending.clone()),
        Err(StoreError::Sql(_))
    ));
    assert_eq!(count(&path), 1);
    assert_eq!(store.load().unwrap().revision(), 1);
    fault.execute_batch("DROP TRIGGER fail_head;").unwrap();
    drop(store);
    let mut store = TeamStore::open(&path, genesis()).unwrap();
    assert_applied(store.apply(pending).unwrap(), 2);
    assert_eq!(count(&path), 2);
}

#[test]
fn malformed_payload_wrong_column_and_missing_tail_fail_closed() {
    for mutation in [
        "UPDATE accepted_events SET payload='not json' WHERE revision=1",
        "UPDATE accepted_events SET command_id='wrong' WHERE revision=1",
        "DELETE FROM accepted_events WHERE revision=1",
        "UPDATE genesis SET revision=0 WHERE singleton=1",
    ] {
        let fixture = Fixture::new();
        let path = fixture.path();
        let mut store = TeamStore::create(&path, genesis()).unwrap();
        assert_applied(store.apply(register("first", 0, "task")).unwrap(), 1);
        Connection::open(&path)
            .unwrap()
            .execute_batch(mutation)
            .unwrap();
        assert!(matches!(
            store.apply(register("next", 1, "other")),
            Err(StoreError::CorruptLog)
        ));
        assert!(matches!(
            TeamStore::open(&path, genesis()),
            Err(StoreError::CorruptLog)
        ));
    }
}

#[test]
fn payload_cap_rejects_damaged_oversized_event_before_decode() {
    let fixture = Fixture::new();
    let path = fixture.path();
    let mut store = TeamStore::create(&path, genesis()).unwrap();
    assert_applied(store.apply(register("first", 0, "task")).unwrap(), 1);
    let connection = Connection::open(&path).unwrap();
    connection
        .execute(
            "UPDATE accepted_events SET payload=?1 WHERE revision=1",
            params!["x".repeat(MAX_EVENT_BYTES + 1)],
        )
        .unwrap();
    assert!(matches!(store.load(), Err(StoreError::LimitExceeded)));
}

#[test]
fn statically_valid_event_with_invalid_transition_is_rejected_on_replay() {
    use team_domain::wire::encode_event_json;
    use team_domain::Event;
    let fixture = Fixture::new();
    let path = fixture.path();
    let mut store = TeamStore::create(&path, genesis()).unwrap();
    assert_applied(store.apply(register("first", 0, "task")).unwrap(), 1);
    let bogus = Event {
        revision: 1,
        envelope: cmd(
            "first",
            0,
            Command::AdmitAttempt {
                identity: identity(),
            },
        ),
    };
    let connection = Connection::open(&path).unwrap();
    connection
        .execute(
            "UPDATE accepted_events SET payload=?1 WHERE revision=1",
            params![encode_event_json(&bogus).unwrap()],
        )
        .unwrap();
    assert!(matches!(store.load(), Err(StoreError::CorruptLog)));
}

#[test]
fn report_and_independent_acceptance_survive_restart_without_releasing_capacity() {
    let fixture = Fixture::new();
    let path = fixture.path();
    let mut store = TeamStore::create(&path, genesis()).unwrap();
    let attempt = identity();
    assert_applied(store.apply(register("task", 0, "task")).unwrap(), 1);
    assert_applied(
        store
            .apply(cmd(
                "admit",
                1,
                Command::AdmitAttempt {
                    identity: attempt.clone(),
                },
            ))
            .unwrap(),
        2,
    );
    assert_applied(
        store
            .apply(cmd(
                "result",
                2,
                Command::ReportResult {
                    identity: attempt.clone(),
                    result_id: "result".into(),
                },
            ))
            .unwrap(),
        3,
    );
    assert!(matches!(
        store.apply(cmd(
            "self-review",
            3,
            Command::AcceptResult {
                identity: attempt.clone(),
                result_id: "result".into(),
                reviewer_id: "worker".into()
            }
        )),
        Err(StoreError::Domain(DomainError::SelfAcceptance))
    ));
    drop(store);
    let mut store = TeamStore::open(&path, genesis()).unwrap();
    assert_eq!(
        store.load().unwrap().attempt("attempt").unwrap().acceptance,
        Acceptance::Pending
    );
    assert_applied(
        store
            .apply(cmd(
                "independent-review",
                3,
                Command::AcceptResult {
                    identity: attempt.clone(),
                    result_id: "result".into(),
                    reviewer_id: "lead".into(),
                },
            ))
            .unwrap(),
        4,
    );
    drop(store);
    let team = TeamStore::open(&path, genesis()).unwrap().load().unwrap();
    assert_eq!(team.accepted_result("task"), Some("result"));
    assert_eq!(
        team.attempt("attempt").unwrap().acceptance,
        Acceptance::Accepted
    );
    assert_eq!(team.occupied_slots(), 1, "acceptance is not a host stop");
    assert_eq!(
        count(&path),
        4,
        "rejected self-review never appears in the accepted log"
    );
}

#[test]
fn batch_ordered_duplicate_and_new_results_survive_restart() {
    let fixture = Fixture::new();
    let path = fixture.path();
    let mut store = TeamStore::create(&path, genesis()).unwrap();
    let first = register("first", 0, "task1");
    let second = register("second", 1, "task2");
    let third = register("third", 2, "task3");
    assert_applied(store.apply(first.clone()).unwrap(), 1);
    let outcomes = store
        .apply_batch(vec![
            first.clone(),
            second.clone(),
            second.clone(),
            third.clone(),
        ])
        .unwrap();
    assert_eq!(outcomes.len(), 4);
    assert_eq!(outcomes[0], ApplyOutcome::Duplicate { revision: 1 });
    assert_applied(outcomes[1].clone(), 2);
    assert_eq!(outcomes[2], ApplyOutcome::Duplicate { revision: 2 });
    assert_applied(outcomes[3].clone(), 3);
    assert_eq!(count(&path), 3);
    drop(store);
    let mut store = TeamStore::open(&path, genesis()).unwrap();
    assert_eq!(store.load().unwrap().revision(), 3);
    let retries = store.apply_batch(vec![first, second, third]).unwrap();
    assert_eq!(
        retries,
        vec![
            ApplyOutcome::Duplicate { revision: 1 },
            ApplyOutcome::Duplicate { revision: 2 },
            ApplyOutcome::Duplicate { revision: 3 },
        ]
    );
    assert_eq!(store.load().unwrap().revision(), 3);
}

#[test]
fn batch_cas_or_fingerprint_failure_rolls_back_preceding_inserts() {
    let fixture = Fixture::new();
    let path = fixture.path();
    let mut store = TeamStore::create(&path, genesis()).unwrap();
    let first = register("first", 0, "task1");
    let second = register("second", 1, "task2");
    let stale = register("stale", 0, "task3");
    assert!(matches!(
        store.apply_batch(vec![first.clone(), second.clone(), stale]),
        Err(StoreError::Domain(DomainError::RevisionConflict {
            current: 2
        }))
    ));
    assert_eq!(count(&path), 0);
    assert_eq!(store.load().unwrap().revision(), 0);

    let conflict = register("second", 2, "other");
    assert!(matches!(
        store.apply_batch(vec![first.clone(), second.clone(), conflict]),
        Err(StoreError::Domain(DomainError::DuplicateCommandConflict))
    ));
    assert_eq!(count(&path), 0);
    assert_eq!(store.load().unwrap().revision(), 0);

    let result = store.apply_batch(vec![first, second]).unwrap();
    assert_applied(result[0].clone(), 1);
    assert_applied(result[1].clone(), 2);
}

#[test]
fn batch_sql_failure_rolls_back_all_events_and_head() {
    let fixture = Fixture::new();
    let path = fixture.path();
    let mut store = TeamStore::create(&path, genesis()).unwrap();
    let sql = Connection::open(&path).unwrap();
    let commands = vec![
        register("first", 0, "task1"),
        register("second", 1, "task2"),
    ];
    for (trigger, drop_trigger) in [
        ("CREATE TRIGGER batch_fault BEFORE INSERT ON accepted_events WHEN new.revision=2 BEGIN SELECT RAISE(ABORT,'injected fault'); END;",
         "DROP TRIGGER batch_fault;"),
        ("CREATE TRIGGER batch_fault BEFORE UPDATE OF revision ON genesis BEGIN SELECT RAISE(ABORT,'injected head fault'); END;",
         "DROP TRIGGER batch_fault;"),
    ] {
        sql.execute_batch(trigger).unwrap();
        assert!(matches!(store.apply_batch(commands.clone()), Err(StoreError::Sql(_))));
        assert_eq!(count(&path), 0);
        assert_eq!(store.load().unwrap().revision(), 0);
        sql.execute_batch(drop_trigger).unwrap();
    }
    let outcomes = store.apply_batch(commands).unwrap();
    assert_eq!(outcomes.len(), 2);
    assert_eq!(store.load().unwrap().revision(), 2);
}

#[test]
fn batch_bound_and_historical_corruption_are_rejected_without_write() {
    use team_store::MAX_BATCH_COMMANDS;
    let fixture = Fixture::new();
    let path = fixture.path();
    let mut store = TeamStore::create(&path, genesis()).unwrap();
    assert!(matches!(
        store.apply_batch(vec![]),
        Err(StoreError::InvalidBatchSize)
    ));
    let too_many = (0..=MAX_BATCH_COMMANDS)
        .map(|i| register(&format!("command-{i}"), i as u64, &format!("task-{i}")))
        .collect();
    assert!(matches!(
        store.apply_batch(too_many),
        Err(StoreError::InvalidBatchSize)
    ));
    assert_eq!(count(&path), 0);
    assert_applied(store.apply(register("first", 0, "task1")).unwrap(), 1);
    Connection::open(&path)
        .unwrap()
        .execute_batch("UPDATE accepted_events SET payload='damaged' WHERE revision=1")
        .unwrap();
    assert!(matches!(
        store.apply_batch(vec![
            register("second", 1, "task2"),
            register("third", 2, "task3")
        ]),
        Err(StoreError::CorruptLog)
    ));
    assert_eq!(count(&path), 1);
}

#[test]
fn concurrent_batches_are_atomic_and_never_mutually_interleaved() {
    let fixture = Fixture::new();
    let path = fixture.path();
    drop(TeamStore::create(&path, genesis()).unwrap());
    let barrier = Arc::new(Barrier::new(2));
    let workers: Vec<_> = ["a", "b"]
        .into_iter()
        .map(|name| {
            let path = path.clone();
            let barrier = barrier.clone();
            thread::spawn(move || {
                let mut store = TeamStore::open(&path, genesis()).unwrap();
                barrier.wait();
                store.apply_batch(vec![
                    register(&format!("{name}-1"), 0, &format!("{name}-task1")),
                    register(&format!("{name}-2"), 1, &format!("{name}-task2")),
                    register(&format!("{name}-3"), 2, &format!("{name}-task3")),
                ])
            })
        })
        .collect();
    let outcomes: Vec<_> = workers
        .into_iter()
        .map(|worker| worker.join().unwrap())
        .collect();
    assert_eq!(
        outcomes
            .iter()
            .filter(|r| matches!(r, Ok(values) if values.len()==3))
            .count(),
        1
    );
    assert_eq!(
        outcomes
            .iter()
            .filter(|r| matches!(
                r,
                Err(StoreError::Domain(DomainError::RevisionConflict {
                    current: 3
                }))
            ))
            .count(),
        1
    );
    let connection = Connection::open(&path).unwrap();
    let command_ids: Vec<String> = connection
        .prepare("SELECT command_id FROM accepted_events ORDER BY revision")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert_eq!(command_ids.len(), 3);
    assert!(command_ids == vec!["a-1", "a-2", "a-3"] || command_ids == vec!["b-1", "b-2", "b-3"]);
    assert_eq!(
        TeamStore::open(&path, genesis())
            .unwrap()
            .load()
            .unwrap()
            .revision(),
        3
    );
}

#[test]
fn batch_crossing_history_limit_rolls_back_earlier_admission() {
    use team_domain::{wire::encode_event_json, Event};
    use team_store::MAX_EVENTS;
    let fixture = Fixture::new();
    let path = fixture.path();
    let mut store = TeamStore::create(&path, genesis()).unwrap();
    // Seed a fully valid accepted history in one fixture transaction, avoiding
    // quadratic setup through 8191 separate single-command fsync/replay cycles.
    let mut connection = Connection::open(&path).unwrap();
    let tx = connection.transaction().unwrap();
    {
        let mut insert = tx
            .prepare("INSERT INTO accepted_events(revision,command_id,payload) VALUES(?1,?2,?3)")
            .unwrap();
        for i in 0..MAX_EVENTS - 1 {
            let envelope = register(&format!("seed-{i}"), i as u64, &format!("task-{i}"));
            let event = Event {
                revision: i as u64 + 1,
                envelope,
            };
            let payload = encode_event_json(&event).unwrap();
            insert
                .execute(params![
                    event.revision as i64,
                    event.envelope.command_id,
                    payload
                ])
                .unwrap();
        }
    }
    tx.execute(
        "UPDATE genesis SET revision=?1 WHERE singleton=1",
        params![(MAX_EVENTS - 1) as i64],
    )
    .unwrap();
    tx.commit().unwrap();
    let last = register("last", (MAX_EVENTS - 1) as u64, "last-task");
    let over = register("over", MAX_EVENTS as u64, "over-task");
    assert!(matches!(
        store.apply_batch(vec![last.clone(), over]),
        Err(StoreError::LimitExceeded)
    ));
    assert_eq!(count(&path), (MAX_EVENTS - 1) as i64);
    assert_eq!(store.load().unwrap().revision(), (MAX_EVENTS - 1) as u64);
    assert_applied(store.apply(last).unwrap(), MAX_EVENTS as u64);
}

#[test]
fn concurrent_identical_batch_retries_return_exact_same_revisions() {
    let fixture = Fixture::new();
    let path = fixture.path();
    drop(TeamStore::create(&path, genesis()).unwrap());
    let barrier = Arc::new(Barrier::new(2));
    let workers: Vec<_> = (0..2)
        .map(|_| {
            let path = path.clone();
            let barrier = barrier.clone();
            thread::spawn(move || {
                let mut store = TeamStore::open(&path, genesis()).unwrap();
                barrier.wait();
                store
                    .apply_batch(vec![
                        register("first", 0, "task1"),
                        register("second", 1, "task2"),
                    ])
                    .unwrap()
            })
        })
        .collect();
    let results: Vec<_> = workers
        .into_iter()
        .map(|worker| worker.join().unwrap())
        .collect();
    assert!(results.iter().any(|result| matches!(&result[..], [ApplyOutcome::Applied(a), ApplyOutcome::Applied(b)] if a.revision == 1 && b.revision == 2)));
    assert!(results.iter().any(|result| result
        == &vec![
            ApplyOutcome::Duplicate { revision: 1 },
            ApplyOutcome::Duplicate { revision: 2 },
        ]));
    assert_eq!(count(&path), 2);
}
