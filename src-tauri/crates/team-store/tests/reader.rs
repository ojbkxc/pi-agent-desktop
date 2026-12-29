use rusqlite::{params, Connection};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Barrier},
    thread,
    time::{SystemTime, UNIX_EPOCH},
};
use team_domain::{
    wire::{encode_event_json, project_team},
    AttemptRef, Command, Envelope, Event, SCHEMA_VERSION,
};
use team_store::{
    reader::{inspect, InspectError, MAX_DATABASE_BYTES},
    Genesis, TeamStore, MAX_EVENT_BYTES,
};

struct Fixture(PathBuf);
impl Fixture {
    fn new() -> Self {
        use std::sync::atomic::{AtomicU64, Ordering};
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let dir = std::env::temp_dir().join(format!(
            "pi-team-reader-{}-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&dir).unwrap();
        Self(dir)
    }
    fn path(&self) -> PathBuf {
        self.0.join("team.sqlite3")
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn genesis() -> Genesis {
    Genesis {
        team_id: "team".into(),
        incarnation_id: "incarnation".into(),
        capacity: 64,
    }
}
fn cmd(revision: u64, command: Command) -> Envelope {
    Envelope {
        schema_version: SCHEMA_VERSION,
        team_id: "team".into(),
        incarnation_id: "incarnation".into(),
        expected_revision: revision,
        command_id: format!("command-{revision}"),
        command,
    }
}
fn register(revision: u64) -> Envelope {
    cmd(
        revision,
        Command::RegisterTask {
            task_id: format!("task-{revision}"),
        },
    )
}
fn files(dir: &Path) -> Vec<PathBuf> {
    let mut files: Vec<_> = fs::read_dir(dir)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .collect();
    files.sort();
    files
}

#[test]
fn exact_projection_does_not_change_bytes_mtime_or_create_sidecars() {
    let f = Fixture::new();
    let path = f.path();
    let mut writer = TeamStore::create(&path, genesis()).unwrap();
    writer.apply(register(0)).unwrap();
    writer
        .apply(cmd(
            1,
            Command::AdmitAttempt {
                identity: AttemptRef {
                    task_id: "task-0".into(),
                    assignment_id: "assignment".into(),
                    attempt_id: "attempt".into(),
                    worker_id: "worker".into(),
                },
            },
        ))
        .unwrap();
    let expected = project_team(&writer.load().unwrap()).unwrap();
    drop(writer);
    let before = fs::read(&path).unwrap();
    let modified = fs::metadata(&path).unwrap().modified().unwrap();
    assert_eq!(inspect(&path, &genesis()).unwrap(), expected);
    assert_eq!(fs::read(&path).unwrap(), before);
    assert_eq!(fs::metadata(&path).unwrap().modified().unwrap(), modified);
    assert_eq!(files(&f.0), vec![path]);
}

#[test]
fn missing_wrong_identity_invalid_schema_and_wal_fail_without_writes() {
    let f = Fixture::new();
    let path = f.path();
    assert_eq!(inspect(&path, &genesis()), Err(InspectError::Missing));
    assert!(files(&f.0).is_empty());
    assert_eq!(inspect(&f.0, &genesis()), Err(InspectError::InvalidPath));
    fs::write(&path, b"not a valid SQLite database").unwrap();
    assert_eq!(
        inspect(&path, &genesis()),
        Err(InspectError::UnsupportedStore)
    );
    assert_eq!(fs::read(&path).unwrap(), b"not a valid SQLite database");
    fs::remove_file(&path).unwrap();
    drop(TeamStore::create(&path, genesis()).unwrap());
    let mut wrong = genesis();
    wrong.incarnation_id = "different".into();
    let before = fs::read(&path).unwrap();
    assert_eq!(inspect(&path, &wrong), Err(InspectError::IdentityMismatch));
    assert_eq!(fs::read(&path).unwrap(), before);

    let connection = Connection::open(&path).unwrap();
    connection
        .execute_batch("CREATE TABLE unexpected (value TEXT);")
        .unwrap();
    assert_eq!(
        inspect(&path, &genesis()),
        Err(InspectError::UnsupportedStore)
    );
    connection.execute_batch("DROP TABLE unexpected;").unwrap();
    connection
        .pragma_update(None, "journal_mode", "WAL")
        .unwrap();
    drop(connection);
    let before = fs::read(&path).unwrap();
    let entries = files(&f.0);
    assert_eq!(
        inspect(&path, &genesis()),
        Err(InspectError::UnsupportedStore)
    );
    assert_eq!(fs::read(&path).unwrap(), before);
    assert_eq!(files(&f.0), entries);
}

#[test]
fn rejects_corrupt_revision_duplicate_semantics_and_log_limits() {
    let f = Fixture::new();
    let path = f.path();
    let mut writer = TeamStore::create(&path, genesis()).unwrap();
    writer.apply(register(0)).unwrap();
    drop(writer);
    let connection = Connection::open(&path).unwrap();
    connection
        .execute_batch("UPDATE genesis SET revision=2;")
        .unwrap();
    assert_eq!(inspect(&path, &genesis()), Err(InspectError::CorruptLog));

    // Exact SQL UNIQUE constraint protects the index; a distinct row key with
    // duplicated semantic command ID is still rejected by full replay.
    let mut duplicated = register(1);
    duplicated.command_id = "command-0".into();
    let event = Event {
        revision: 2,
        envelope: duplicated,
    };
    let payload = encode_event_json(&event).unwrap();
    connection
        .execute(
            "INSERT INTO accepted_events VALUES (2,'different-db-id',?1)",
            params![payload],
        )
        .unwrap();
    assert_eq!(inspect(&path, &genesis()), Err(InspectError::CorruptLog));
    connection
        .execute(
            "UPDATE accepted_events SET payload=?1 WHERE revision=2",
            params!["x".repeat(MAX_EVENT_BYTES + 1)],
        )
        .unwrap();
    assert_eq!(inspect(&path, &genesis()), Err(InspectError::LimitExceeded));
    drop(connection);
    let sparse = f.0.join("oversize.sqlite3");
    fs::File::create(&sparse)
        .unwrap()
        .set_len(MAX_DATABASE_BYTES + 1)
        .unwrap();
    assert_eq!(
        inspect(&sparse, &genesis()),
        Err(InspectError::LimitExceeded)
    );
}

#[test]
fn concurrent_batch_commits_never_return_partial_revision_or_workers() {
    let f = Fixture::new();
    let path = f.path();
    let writer = TeamStore::create(&path, genesis()).unwrap();
    drop(writer);
    let gate = Arc::new(Barrier::new(2));
    let writer_gate = gate.clone();
    let writer_path = path.clone();
    let handle = thread::spawn(move || {
        let mut writer = TeamStore::open(&writer_path, genesis()).unwrap();
        writer_gate.wait();
        for i in 0..24 {
            let revision = i * 2;
            let assignment = cmd(
                revision + 1,
                Command::AdmitAttempt {
                    identity: AttemptRef {
                        task_id: format!("task-{revision}"),
                        assignment_id: format!("assignment-{i}"),
                        attempt_id: format!("attempt-{i}"),
                        worker_id: format!("worker-{i}"),
                    },
                },
            );
            writer
                .apply_batch(vec![register(revision), assignment])
                .unwrap();
        }
    });
    gate.wait();
    for _ in 0..40 {
        match inspect(&path, &genesis()) {
            Ok(snapshot) => {
                let revision = snapshot.revision.unwrap();
                assert_eq!(revision % 2, 0);
                assert_eq!(snapshot.workers.len() as u64, revision / 2);
            }
            Err(InspectError::Busy) => {}
            other => panic!("unexpected result: {other:?}"),
        }
    }
    handle.join().unwrap();
    let final_snapshot = inspect(&path, &genesis()).unwrap();
    assert_eq!(final_snapshot.revision, Some(48));
    assert_eq!(final_snapshot.workers.len(), 24);
}

#[cfg(unix)]
#[test]
fn symlink_path_is_rejected() {
    let f = Fixture::new();
    let path = f.path();
    drop(TeamStore::create(&path, genesis()).unwrap());
    let link = f.0.join("link.sqlite3");
    std::os::unix::fs::symlink(&path, &link).unwrap();
    assert_eq!(inspect(&link, &genesis()), Err(InspectError::InvalidPath));
}
