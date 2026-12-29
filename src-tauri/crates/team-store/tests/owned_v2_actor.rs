#![cfg(target_os = "linux")]
use rusqlite::{Connection, TransactionBehavior};
use std::{
    fs,
    os::unix::fs::PermissionsExt,
    path::PathBuf,
    sync::{Arc, Barrier},
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use team_domain::baseline_v2::{Envelope, Error as DomainError, Outcome, Plan};
use team_store::{
    actor::{AdmissionKind, MAX_QUEUE_BATCHES},
    baseline_v2_store::{Genesis, StoreErrorV2},
    owned_storage::{OwnedProfile, StorageError, PROFILE_BASENAME, STORAGE_NAMESPACE},
    owned_v2::{AdapterError, OwnedV2Reader},
    owned_v2_actor::{ReceiptError, ShutdownError, StartError, Writer},
    MAX_BATCH_COMMANDS,
};

struct Scratch {
    base: PathBuf,
    root: PathBuf,
}
impl Scratch {
    fn new() -> Self {
        use std::sync::atomic::{AtomicU64, Ordering};
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let base = fs::canonicalize(std::env::temp_dir())
            .unwrap()
            .join(format!(
                "pi-v2-adapter-{}-{}-{}",
                std::process::id(),
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap()
                    .as_nanos(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
        fs::create_dir(&base).unwrap();
        let root = base.join(PROFILE_BASENAME);
        fs::create_dir(&root).unwrap();
        fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).unwrap();
        Self { base, root }
    }
    fn team_dir(&self) -> PathBuf {
        let namespace = self.root.join(STORAGE_NAMESPACE);
        fs::read_dir(namespace)
            .unwrap()
            .map(|e| e.unwrap().path())
            .find(|p| p.is_dir())
            .unwrap()
    }
    fn db(&self) -> PathBuf {
        self.team_dir().join("owned-v2.sqlite3")
    }
    fn profile(&self) -> OwnedProfile {
        OwnedProfile::create(&self.root, "profile", true).unwrap()
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.base);
    }
}
fn fixture() -> serde_json::Value {
    serde_json::from_str(include_str!(
        "../../../../tests/fixtures/synthetic-team-plan-v2.json"
    ))
    .unwrap()
}
fn genesis() -> Genesis {
    const EXPECTED: &str = "e07e8362d4e2f6b1b58d3351c0d03131ad9c6b6a614535a12c9c503e48f3d97e";
    let plan: Plan = serde_json::from_value(fixture()["plan"].clone()).unwrap();
    Genesis::new(plan, EXPECTED).unwrap()
}
fn applied_steps() -> Vec<Envelope> {
    fixture()["steps"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|step| step["status"] == "applied")
        .map(|step| serde_json::from_value(step["envelope"].clone()).unwrap())
        .collect()
}
fn resume(s: &Scratch, g: &Genesis, capacity: usize) -> Writer {
    let p = OwnedProfile::open_for_resume(&s.root, "profile", true).unwrap();
    let receipt = OwnedV2Reader::open(&p, g.clone(), true)
        .unwrap()
        .inspect_receipt()
        .unwrap();
    Writer::resume(
        p,
        g.clone(),
        receipt.revision,
        receipt.head_sha256,
        true,
        capacity,
    )
    .unwrap()
}
fn reader(s: &Scratch, g: &Genesis) -> OwnedV2Reader {
    let p = OwnedProfile::open_read_only(&s.root, "profile", true).unwrap();
    OwnedV2Reader::open(&p, g.clone(), true).unwrap()
}
#[test]
fn explicit_lease_and_reopen_require_exact_checkpoint() {
    let s = Scratch::new();
    let g = genesis();
    drop(s.profile());
    for capacity in [0, MAX_QUEUE_BATCHES + 1] {
        assert!(matches!(
            Writer::create(
                OwnedProfile::open_for_create(&s.root, "profile", true).unwrap(),
                g.clone(),
                true,
                capacity
            ),
            Err(StartError::InvalidQueueCapacity)
        ));
    }
    assert_eq!(
        fs::read_dir(s.root.join(STORAGE_NAMESPACE))
            .unwrap()
            .count(),
        1
    );
    let writer = Writer::create(
        OwnedProfile::open_for_create(&s.root, "profile", true).unwrap(),
        g.clone(),
        true,
        2,
    )
    .unwrap();
    let read = reader(&s, &g);
    let initial = read.inspect_receipt().unwrap();
    let p = || OwnedProfile::open_for_resume(&s.root, "profile", true).unwrap();
    assert!(matches!(
        Writer::resume(
            p(),
            g.clone(),
            initial.revision,
            initial.head_sha256.clone(),
            true,
            1
        ),
        Err(StartError::Store(AdapterError::Storage(
            StorageError::WriterBusy
        )))
    ));
    let client = writer.client();
    let commands = applied_steps();
    let ack = client
        .try_submit(commands[..2].to_vec())
        .unwrap()
        .wait()
        .unwrap();
    assert_eq!(ack.len(), 2);
    assert!(matches!(&ack[0], Outcome::Applied(e) if e.revision == 1));
    assert!(matches!(&ack[1], Outcome::Applied(e) if e.revision == 2));
    writer.shutdown().unwrap();
    assert_eq!(
        client
            .try_submit(vec![commands[0].clone()])
            .unwrap_err()
            .kind,
        AdmissionKind::Closed
    );
    assert!(matches!(
        Writer::resume(
            p(),
            g.clone(),
            initial.revision,
            initial.head_sha256,
            true,
            1
        ),
        Err(StartError::Store(AdapterError::CheckpointMismatch))
    ));
    let writer = resume(&s, &g, 1);
    assert_eq!(
        writer
            .client()
            .try_submit(commands[..2].to_vec())
            .unwrap()
            .wait()
            .unwrap(),
        vec![
            Outcome::Duplicate { revision: 1 },
            Outcome::Duplicate { revision: 2 }
        ]
    );
    writer.shutdown().unwrap();
    assert_eq!(read.inspect().unwrap().revision(), 2);
}

#[test]
fn bounded_admission_timeout_and_drain_never_resubmit() {
    let s = Scratch::new();
    let g = genesis();
    let writer = Writer::create(s.profile(), g.clone(), true, 1).unwrap();
    let client = writer.client();
    let commands = applied_steps();
    assert_eq!(
        client.try_submit(vec![]).unwrap_err().kind,
        AdmissionKind::InvalidBatch
    );
    assert_eq!(
        client
            .try_submit(vec![commands[0].clone(); MAX_BATCH_COMMANDS + 1])
            .unwrap_err()
            .kind,
        AdmissionKind::InvalidBatch
    );
    let mut oversized = commands[0].clone();
    oversized.actor_id.reserve(1024);
    assert_eq!(
        client.try_submit(vec![oversized]).unwrap_err().kind,
        AdmissionKind::InvalidEnvelope
    );
    let mut blocker = Connection::open(s.db()).unwrap();
    let hold = blocker
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .unwrap();
    let first = client.try_submit(vec![commands[0].clone()]).unwrap();
    assert!(matches!(
        first.wait_timeout(Duration::ZERO),
        Err(ReceiptError::Unknown)
    ));
    let mut admitted = vec![];
    let mut denied = false;
    for _ in 0..3 {
        match client.try_submit(vec![commands[0].clone()]) {
            Ok(pending) => admitted.push(pending),
            Err(error) => {
                assert_eq!(error.kind, AdmissionKind::Full);
                assert_eq!(error.batch, vec![commands[0].clone()]);
                denied = true;
                break;
            }
        }
    }
    assert!(denied);
    let joined = thread::spawn(move || writer.shutdown());
    hold.rollback().unwrap();
    for pending in admitted {
        assert_eq!(
            pending.wait().unwrap(),
            vec![Outcome::Duplicate { revision: 1 }]
        );
    }
    joined.join().unwrap().unwrap();
    let read = reader(&s, &g);
    assert_eq!(read.inspect().unwrap().revision(), 1);
    assert_eq!(
        client
            .try_submit(vec![commands[0].clone()])
            .unwrap_err()
            .kind,
        AdmissionKind::Closed
    );
}

#[test]
fn atomic_batch_rejection_and_concurrent_idempotent_cas() {
    let s = Scratch::new();
    let g = genesis();
    let writer = Writer::create(s.profile(), g.clone(), true, 8).unwrap();
    let first = applied_steps()[0].clone();
    let mut stale = applied_steps()[1].clone();
    stale.expected_revision = 0;
    let client = writer.client();
    assert!(matches!(
        client
            .try_submit(vec![first.clone(), stale])
            .unwrap()
            .wait(),
        Err(ReceiptError::Rejected(AdapterError::Journal(
            StoreErrorV2::Domain(DomainError::RevisionConflict)
        )))
    ));
    assert_eq!(reader(&s, &g).inspect().unwrap().revision(), 0);
    let gate = Arc::new(Barrier::new(6));
    let mut handles = vec![];
    for _ in 0..6 {
        let gate = Arc::clone(&gate);
        let client = client.clone();
        let first = first.clone();
        handles.push(thread::spawn(move || {
            gate.wait();
            client.try_submit(vec![first]).unwrap().wait().unwrap()
        }));
    }
    let mut applied = 0;
    let mut duplicates = 0;
    for handle in handles {
        match &handle.join().unwrap()[0] {
            Outcome::Applied(event) if event.revision == 1 => applied += 1,
            Outcome::Duplicate { revision: 1 } => duplicates += 1,
            x => panic!("unexpected {x:?}"),
        }
    }
    assert_eq!((applied, duplicates), (1, 5));
    writer.shutdown().unwrap();
    assert_eq!(reader(&s, &g).inspect().unwrap().revision(), 1);
}

#[test]
fn sqlite_busy_unknown_closes_admission_and_never_attempts_backlog() {
    let s = Scratch::new();
    let g = genesis();
    let writer = Writer::create(s.profile(), g.clone(), true, 2).unwrap();
    let client = writer.client();
    let commands = applied_steps();
    let mut blocker = Connection::open(s.db()).unwrap();
    let hold = blocker
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .unwrap();
    let first = client.try_submit(vec![commands[0].clone()]).unwrap();
    let second = client.try_submit(vec![commands[1].clone()]).unwrap();
    // Actual SQLite BEGIN IMMEDIATE times out after bounded busy timeout.
    // No optimistic "not written" receipt is inferred from SQL failure.
    assert!(matches!(first.wait(), Err(ReceiptError::Unknown)));
    assert!(matches!(second.wait(), Err(ReceiptError::NotAttempted)));
    assert_eq!(
        client
            .try_submit(vec![commands[0].clone()])
            .unwrap_err()
            .kind,
        AdmissionKind::Closed
    );
    assert_eq!(writer.shutdown(), Err(ShutdownError::WriterInvalidated));
    hold.rollback().unwrap();
    let read = reader(&s, &g);
    assert_eq!(read.inspect().unwrap().revision(), 0);
    // Explicit reviewed resume only. No queued batch was auto-resubmitted.
    let writer = resume(&s, &g, 1);
    assert!(matches!(
        writer
            .client()
            .try_submit(vec![commands[0].clone()])
            .unwrap()
            .wait()
            .unwrap()[0],
        Outcome::Applied(_)
    ));
    writer.shutdown().unwrap();
    assert_eq!(read.inspect().unwrap().revision(), 1);
}

#[test]
fn observed_scope_replacement_invalidates_actor_before_mutation() {
    let s = Scratch::new();
    let g = genesis();
    let writer = Writer::create(s.profile(), g.clone(), true, 1).unwrap();
    let client = writer.client();
    let db = s.db();
    let original = s.base.join("original.sqlite3");
    fs::rename(&db, &original).unwrap();
    fs::copy(&original, &db).unwrap();
    let before = fs::read(&original).unwrap();
    assert!(matches!(
        client
            .try_submit(vec![applied_steps()[0].clone()])
            .unwrap()
            .wait(),
        Err(ReceiptError::Rejected(AdapterError::Storage(
            StorageError::PathChanged
        )))
    ));
    assert_eq!(
        client
            .try_submit(vec![applied_steps()[0].clone()])
            .unwrap_err()
            .kind,
        AdmissionKind::Closed
    );
    assert_eq!(writer.shutdown(), Err(ShutdownError::WriterInvalidated));
    assert_eq!(fs::read(db).unwrap(), before);
    assert_eq!(fs::read(original).unwrap(), before);
}

#[test]
fn shutdown_racing_producers_drains_all_admitted_receipts() {
    let s = Scratch::new();
    let g = genesis();
    let writer = Writer::create(s.profile(), g.clone(), true, 8).unwrap();
    let client = writer.client();
    let first = applied_steps()[0].clone();
    let gate = Arc::new(Barrier::new(9));
    let mut producers = vec![];
    for _ in 0..8 {
        let gate = Arc::clone(&gate);
        let first = first.clone();
        let client = client.clone();
        producers.push(thread::spawn(move || {
            gate.wait();
            match client.try_submit(vec![first.clone()]) {
                Ok(pending) => {
                    let result = pending.wait().unwrap();
                    assert!(matches!(
                        &result[0],
                        Outcome::Applied(_) | Outcome::Duplicate { revision: 1 }
                    ));
                    true
                }
                Err(error) => {
                    assert_eq!(error.kind, AdmissionKind::Closed);
                    assert_eq!(error.batch, vec![first]);
                    false
                }
            }
        }));
    }
    gate.wait();
    writer.shutdown().unwrap();
    let admitted = producers
        .into_iter()
        .map(|p| p.join().unwrap())
        .filter(|v| *v)
        .count();
    assert_eq!(
        reader(&s, &g).inspect().unwrap().revision(),
        if admitted > 0 { 1 } else { 0 }
    );
}
