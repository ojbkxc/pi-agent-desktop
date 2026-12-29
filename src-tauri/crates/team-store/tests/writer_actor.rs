use rusqlite::{Connection, TransactionBehavior};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Barrier},
    thread,
    time::{SystemTime, UNIX_EPOCH},
};
use team_domain::{ApplyOutcome, Command, Envelope, Error as DomainError, SCHEMA_VERSION};
use team_store::{
    actor::{AdmissionKind, ReceiptError, StartError, Writer, MAX_QUEUE_BATCHES},
    Genesis, StoreError, TeamStore, MAX_BATCH_COMMANDS,
};

struct Fixture(PathBuf);
impl Fixture {
    fn new() -> Self {
        use std::sync::atomic::{AtomicU64, Ordering};
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "pi-writer-actor-{}-{now}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir(&dir).unwrap();
        Self(dir)
    }
    fn path(&self) -> PathBuf {
        self.0.join("team.sqlite3")
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn genesis() -> Genesis {
    Genesis {
        team_id: "actor-team".into(),
        incarnation_id: "actor-incarnation".into(),
        capacity: 1,
    }
}
fn command(id: &str, expected_revision: u64) -> Envelope {
    Envelope {
        schema_version: SCHEMA_VERSION,
        team_id: "actor-team".into(),
        incarnation_id: "actor-incarnation".into(),
        expected_revision,
        command_id: id.into(),
        command: Command::RegisterTask {
            task_id: format!("task-{id}"),
        },
    }
}
fn reopen_revision(path: &Path) -> u64 {
    TeamStore::open(path, genesis())
        .unwrap()
        .load()
        .unwrap()
        .revision()
}
fn assert_applied(outcome: &ApplyOutcome, revision: u64) {
    assert!(
        matches!(outcome, ApplyOutcome::Applied(event) if event.revision == revision),
        "{outcome:?}"
    );
}

#[test]
fn owner_start_is_explicit_and_validates_genesis_before_returning_handle() {
    let fixture = Fixture::new();
    let path = fixture.path();
    for capacity in [0, MAX_QUEUE_BATCHES + 1] {
        assert!(matches!(
            Writer::create(path.clone(), genesis(), capacity),
            Err(StartError::InvalidQueueCapacity)
        ));
        assert!(!path.exists());
    }
    assert!(matches!(
        Writer::open(path.clone(), genesis(), 1),
        Err(StartError::Store(_))
    ));
    assert!(!path.exists());
    let writer = Writer::create(path.clone(), genesis(), 1).unwrap();
    writer.shutdown().unwrap();
    assert!(matches!(
        Writer::create(path.clone(), genesis(), 1),
        Err(StartError::Store(_))
    ));
    let mut incorrect = genesis();
    incorrect.incarnation_id = "other".into();
    assert!(matches!(
        Writer::open(path.clone(), incorrect, 1),
        Err(StartError::Store(StoreError::IdentityMismatch))
    ));
    assert_eq!(reopen_revision(&path), 0);
}

#[test]
fn bounded_queue_rejects_before_admission_and_explicit_retry_is_possible() {
    let fixture = Fixture::new();
    let path = fixture.path();
    let writer = Writer::create(path.clone(), genesis(), 1).unwrap();
    let client = writer.client();

    // Actual SQLite writer reservation keeps actor requests from committing;
    // capacity=1 permits at most one in service plus one queued request.
    let mut blocker = Connection::open(&path).unwrap();
    let hold = blocker
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .unwrap();
    let mut admitted = vec![client.try_submit(vec![command("1", 0)]).unwrap()];
    let mut rejected = None;
    for index in 1..=2 {
        let input = vec![command(&(index + 1).to_string(), index as u64)];
        match client.try_submit(input.clone()) {
            Ok(pending) => admitted.push(pending),
            Err(error) => {
                assert_eq!(error.kind, AdmissionKind::Full);
                assert_eq!(
                    error.batch, input,
                    "backpressure returns exact unadmitted batch"
                );
                rejected = Some(error.batch);
                break;
            }
        }
    }
    let rejected = rejected.expect("one in service plus one queued must hit capacity");
    assert!(admitted.len() <= 2);
    hold.rollback().unwrap();
    let accepted_count = admitted.len() as u64;
    for (index, receipt) in admitted.into_iter().enumerate() {
        let outcome = receipt.wait().unwrap();
        assert_applied(&outcome[0], index as u64 + 1);
    }
    assert_eq!(
        reopen_revision(&path),
        accepted_count,
        "rejected batch did not execute"
    );
    let retried = client.try_submit(rejected).unwrap().wait().unwrap();
    assert_applied(&retried[0], accepted_count + 1);
    writer.shutdown().unwrap();
    assert_eq!(reopen_revision(&path), accepted_count + 1);
}

#[test]
fn malformed_or_unbounded_inputs_never_enter_queue() {
    let fixture = Fixture::new();
    let path = fixture.path();
    let writer = Writer::create(path.clone(), genesis(), 1).unwrap();
    let client = writer.client();
    let empty = client.try_submit(vec![]).unwrap_err();
    assert_eq!(empty.kind, AdmissionKind::InvalidBatch);
    let oversized = vec![command("repeat", 0); MAX_BATCH_COMMANDS + 1];
    let too_many = client.try_submit(oversized.clone()).unwrap_err();
    assert_eq!(too_many.kind, AdmissionKind::InvalidBatch);
    assert_eq!(too_many.batch, oversized);
    let mut bad = command("bad", 0);
    bad.command_id = "x".repeat(257);
    let malformed = client.try_submit(vec![bad.clone()]).unwrap_err();
    assert_eq!(malformed.kind, AdmissionKind::InvalidEnvelope);
    assert_eq!(malformed.batch, vec![bad]);
    writer.shutdown().unwrap();
    assert_eq!(reopen_revision(&path), 0);
}

#[test]
fn shutdown_drains_admitted_batches_and_rejects_every_later_submit() {
    let fixture = Fixture::new();
    let path = fixture.path();
    let writer = Writer::create(path.clone(), genesis(), 8).unwrap();
    let client = writer.client();
    let first = client
        .try_submit(vec![command("a", 0), command("b", 1)])
        .unwrap();
    let second = client.try_submit(vec![command("c", 2)]).unwrap();
    let third = client.try_submit(vec![command("d", 3)]).unwrap();
    // Keep both receipt channels alive; shutdown must not wait for clients
    // to consume the acknowledgements, only for the underlying transactions.
    writer.shutdown().unwrap();
    let closed = client.try_submit(vec![command("e", 4)]).unwrap_err();
    assert_eq!(closed.kind, AdmissionKind::Closed);
    assert_applied(&first.wait().unwrap()[1], 2);
    assert_applied(&second.wait().unwrap()[0], 3);
    assert_applied(&third.wait().unwrap()[0], 4);
    assert_eq!(reopen_revision(&path), 4);
}

#[test]
fn abandoning_receipt_does_not_cancel_queued_work_and_restart_retries_are_exact() {
    let fixture = Fixture::new();
    let path = fixture.path();
    let writer = Writer::create(path.clone(), genesis(), 2).unwrap();
    let client = writer.client();
    let batch = vec![command("a", 0), command("b", 1)];
    let pending = client.try_submit(batch.clone()).unwrap();
    drop(pending); // Caller disconnected; commit must still be recoverable.
    drop(writer); // normal Drop drains, no detached writer.
    assert_eq!(reopen_revision(&path), 2);
    assert_eq!(
        client.try_submit(batch.clone()).unwrap_err().kind,
        AdmissionKind::Closed
    );
    let reopened = Writer::open(path.clone(), genesis(), 1).unwrap();
    let duplicate = reopened.client().try_submit(batch).unwrap().wait().unwrap();
    assert_eq!(
        duplicate,
        vec![
            ApplyOutcome::Duplicate { revision: 1 },
            ApplyOutcome::Duplicate { revision: 2 }
        ]
    );
    reopened.shutdown().unwrap();
    assert_eq!(reopen_revision(&path), 2);
}

#[test]
fn cloned_clients_contend_on_authoritative_cas_not_speculative_state() {
    let fixture = Fixture::new();
    let path = fixture.path();
    let writer = Writer::create(path.clone(), genesis(), 4).unwrap();
    let barrier = Arc::new(Barrier::new(2));
    let threads: Vec<_> = ["a", "b"]
        .into_iter()
        .map(|name| {
            let client = writer.client();
            let barrier = barrier.clone();
            thread::spawn(move || {
                barrier.wait();
                client
                    .try_submit(vec![
                        command(&format!("{name}-1"), 0),
                        command(&format!("{name}-2"), 1),
                    ])
                    .unwrap()
                    .wait()
            })
        })
        .collect();
    let outcomes: Vec<_> = threads
        .into_iter()
        .map(|thread| thread.join().unwrap())
        .collect();
    assert_eq!(
        outcomes
            .iter()
            .filter(|result| matches!(result, Ok(rows) if rows.len() == 2))
            .count(),
        1
    );
    assert_eq!(
        outcomes
            .iter()
            .filter(|result| matches!(
                result,
                Err(ReceiptError::Store(StoreError::Domain(
                    DomainError::RevisionConflict { current: 2 }
                )))
            ))
            .count(),
        1
    );
    writer.shutdown().unwrap();
    assert_eq!(reopen_revision(&path), 2);
}

#[test]
fn actual_sql_head_fault_rolls_back_whole_batch_and_actor_stays_usable() {
    let fixture = Fixture::new();
    let path = fixture.path();
    let writer = Writer::create(path.clone(), genesis(), 2).unwrap();
    let client = writer.client();
    let sql = Connection::open(&path).unwrap();
    sql.execute_batch("CREATE TRIGGER actor_fault BEFORE UPDATE OF revision ON genesis BEGIN SELECT RAISE(ABORT,'injected head fault'); END;").unwrap();
    let batch = vec![command("a", 0), command("b", 1)];
    let failed = client.try_submit(batch.clone()).unwrap().wait();
    assert!(matches!(
        failed,
        Err(ReceiptError::Store(StoreError::Sql(_)))
    ));
    assert_eq!(reopen_revision(&path), 0);
    sql.execute_batch("DROP TRIGGER actor_fault;").unwrap();
    let retry = client.try_submit(batch).unwrap().wait().unwrap();
    assert_applied(&retry[1], 2);
    writer.shutdown().unwrap();
    assert_eq!(reopen_revision(&path), 2);
}

#[test]
fn shutdown_racing_producer_never_drops_an_admitted_transaction() {
    let fixture = Fixture::new();
    let path = fixture.path();
    let writer = Writer::create(path.clone(), genesis(), 2).unwrap();
    let client = writer.client();
    let first = client.try_submit(vec![command("first", 0)]).unwrap();
    let barrier = Arc::new(Barrier::new(2));
    let worker = {
        let barrier = barrier.clone();
        thread::spawn(move || {
            barrier.wait();
            client.try_submit(vec![command("racing", 1)])
        })
    };
    barrier.wait();
    writer.shutdown().unwrap();
    assert_applied(&first.wait().unwrap()[0], 1);
    match worker.join().unwrap() {
        Ok(receipt) => {
            assert_applied(&receipt.wait().unwrap()[0], 2);
            assert_eq!(reopen_revision(&path), 2);
        }
        Err(error) => {
            assert_eq!(error.kind, AdmissionKind::Closed);
            assert_eq!(reopen_revision(&path), 1);
        }
    }
}
