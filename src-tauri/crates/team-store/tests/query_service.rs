use rusqlite::{Connection, TransactionBehavior};
use serde_json::{json, Value};
use std::{
    fs,
    path::PathBuf,
    sync::{Arc, Barrier},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use team_domain::{wire::validate_projection_json, AttemptRef, Command, Envelope, SCHEMA_VERSION};
use team_store::{
    actor::Writer,
    query::{
        PendingQuery, QueryAdmissionError, QueryClient, QueryService, QueryStartError,
        MAX_QUERY_BYTES,
    },
    reader::InspectError,
    Genesis, TeamStore,
};

struct Fixture(PathBuf);
impl Fixture {
    fn new() -> Self {
        use std::sync::atomic::{AtomicU64, Ordering};
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let dir = std::env::temp_dir().join(format!(
            "pi-team-query-{}-{}-{}",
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
        self.0.join("owned.sqlite3")
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn genesis() -> Genesis {
    Genesis {
        team_id: "fixture".into(),
        incarnation_id: "synthetic-inc".into(),
        capacity: 32,
    }
}
fn frame(id: &str, minimum: Option<u64>) -> Vec<u8> {
    serde_json::to_vec(&json!({
        "schemaVersion":1, "kind":"projection", "requestId":id,
        "teamId":"fixture", "incarnationId":"synthetic-inc", "minimumRevision":minimum
    }))
    .unwrap()
}
fn envelope(revision: u64, command: Command) -> Envelope {
    Envelope {
        schema_version: SCHEMA_VERSION,
        team_id: "fixture".into(),
        incarnation_id: "synthetic-inc".into(),
        expected_revision: revision,
        command_id: format!("c-{revision}"),
        command,
    }
}
fn outcome(pending: PendingQuery) -> Value {
    serde_json::from_slice(&pending.wait().unwrap()).unwrap()
}
fn query(client: &QueryClient, id: &str, minimum: Option<u64>) -> Value {
    outcome(client.try_query(&frame(id, minimum)).unwrap())
}

#[test]
fn scoped_actual_reply_tracks_committed_writer_and_never_modifies_file() {
    let f = Fixture::new();
    let path = f.path();
    let writer = Writer::create(path.clone(), genesis(), 2).unwrap();
    let reader = QueryService::bind(path.clone(), genesis(), 2).unwrap();
    let client = reader.client();
    let zero = query(&client, "q-zero", None);
    assert_eq!(zero["status"], "ok");
    assert_eq!(zero["requestId"], "q-zero");
    assert_eq!(zero["projection"]["revision"], 0);
    let not_ready = query(&client, "q-min", Some(2));
    assert_eq!(
        not_ready,
        json!({"schemaVersion":1,"requestId":"q-min","status":"error","error":"minimum_revision_not_reached"})
    );
    writer
        .client()
        .try_submit(vec![
            envelope(
                0,
                Command::RegisterTask {
                    task_id: "task".into(),
                },
            ),
            envelope(
                1,
                Command::AdmitAttempt {
                    identity: AttemptRef {
                        task_id: "task".into(),
                        assignment_id: "assignment".into(),
                        attempt_id: "attempt".into(),
                        worker_id: "worker".into(),
                    },
                },
            ),
        ])
        .unwrap()
        .wait()
        .unwrap();
    let two = query(&client, "q-two", Some(2));
    assert_eq!(two["status"], "ok");
    assert_eq!(two["projection"]["revision"], 2);
    let snapshot = validate_projection_json(&two["projection"].to_string()).unwrap();
    assert_eq!(snapshot.workers.len(), 1);
    writer.shutdown().unwrap();
    let bytes = fs::read(&path).unwrap();
    let modified = fs::metadata(&path).unwrap().modified().unwrap();
    assert_eq!(
        query(&client, "q-after", None)["projection"],
        two["projection"]
    );
    reader.shutdown().unwrap();
    assert_eq!(
        client.try_query(&frame("q-closed", None)).unwrap_err(),
        QueryAdmissionError::Closed
    );
    assert_eq!(fs::read(&path).unwrap(), bytes);
    assert_eq!(fs::metadata(&path).unwrap().modified().unwrap(), modified);
    assert_eq!(fs::read_dir(&f.0).unwrap().count(), 1);
}

#[test]
fn rejects_invalid_frames_and_scope_without_echoing_or_opening_arbitrary_paths() {
    let f = Fixture::new();
    let path = f.path();
    assert!(matches!(
        QueryService::bind(path.clone(), genesis(), 1),
        Err(QueryStartError::Read(InspectError::Missing))
    ));
    assert!(!path.exists());
    drop(TeamStore::create(&path, genesis()).unwrap());
    let mut wrong = genesis();
    wrong.incarnation_id = "another".into();
    assert!(matches!(
        QueryService::bind(path.clone(), wrong, 1),
        Err(QueryStartError::Read(InspectError::IdentityMismatch))
    ));
    assert!(matches!(
        QueryService::bind(path.clone(), genesis(), 0),
        Err(QueryStartError::InvalidCapacity)
    ));
    let reader = QueryService::bind(path.clone(), genesis(), 1).unwrap();
    let client = reader.client();
    let valid = String::from_utf8(frame("q", None)).unwrap();
    let oversized = vec![b' '; MAX_QUERY_BYTES + 1];
    assert_eq!(
        client.try_query(&oversized).unwrap_err(),
        QueryAdmissionError::FrameTooLarge
    );
    for bad in [
        valid.replace("\"schemaVersion\":1", "\"schemaVersion\":2"),
        valid.replace("\"minimumRevision\":null,", ""),
        valid.replace("\"minimumRevision\":null", "\"minimumRevision\":-1"),
        valid.replace("\"minimumRevision\":null", "\"minimumRevision\":1.5"),
        valid.replace(
            "\"minimumRevision\":null",
            "\"minimumRevision\":9007199254740992",
        ),
        valid.replace("\"kind\":\"projection\"", "\"kind\":\"apply\""),
        valid.replace(
            "\"requestId\":\"q\"",
            "\"requestId\":\"q\",\"requestId\":\"other\"",
        ),
        valid.replace(
            "\"requestId\":\"q\"",
            "\"requestId\":\"q\",\"request\\u0049d\":\"other\"",
        ),
        valid.replace("\"requestId\":\"q\"", "\"requestId\":\"secret / path\""),
        format!("{{\"path\":\"/must-not-open\",{}", &valid[1..]),
        format!("{valid}{{}}"),
        "{".into(),
    ] {
        assert_eq!(
            client.try_query(bad.as_bytes()).unwrap_err(),
            QueryAdmissionError::InvalidFrame,
            "{bad}"
        );
    }
    assert_eq!(
        client
            .try_query(valid.replace("synthetic-inc", "other-inc").as_bytes())
            .unwrap_err(),
        QueryAdmissionError::ScopeMismatch
    );
    assert_eq!(
        client
            .try_query(valid.replace("fixture", "other-team").as_bytes())
            .unwrap_err(),
        QueryAdmissionError::ScopeMismatch
    );
    assert_eq!(query(&client, "q-good", None)["status"], "ok");
    reader.shutdown().unwrap();
}

#[test]
fn busy_queue_is_bounded_and_shutdown_drains_pending_queries() {
    let f = Fixture::new();
    let path = f.path();
    drop(TeamStore::create(&path, genesis()).unwrap());
    let reader = QueryService::bind(path.clone(), genesis(), 1).unwrap();
    let client = reader.client();
    let mut lock = Connection::open(&path).unwrap();
    let exclusive = lock
        .transaction_with_behavior(TransactionBehavior::Exclusive)
        .unwrap();
    let first = client.try_query(&frame("first", None)).unwrap();
    let deadline = Instant::now() + Duration::from_secs(1);
    let second = loop {
        match client.try_query(&frame("second", None)) {
            Ok(pending) => break pending,
            Err(QueryAdmissionError::Full) if Instant::now() < deadline => thread::yield_now(),
            other => panic!("could not admit queued read: {other:?}"),
        }
    };
    assert_eq!(
        client.try_query(&frame("third", None)).unwrap_err(),
        QueryAdmissionError::Full
    );
    // Normal shutdown must not throw away already admitted replies. The owner
    // will wait on the actual SQLite read lock until the fixture releases it.
    let shutdown = thread::spawn(move || reader.shutdown().unwrap());
    exclusive.commit().unwrap();
    let a = outcome(first);
    let b = outcome(second);
    assert_eq!(a["requestId"], "first");
    assert_eq!(b["requestId"], "second");
    assert_eq!(a["status"], "ok");
    assert_eq!(b["status"], "ok");
    shutdown.join().unwrap();
    assert_eq!(
        client.try_query(&frame("post", None)).unwrap_err(),
        QueryAdmissionError::Closed
    );
}

#[test]
fn concurrent_writer_batches_produce_consistent_query_snapshots() {
    let f = Fixture::new();
    let path = f.path();
    let writer = Writer::create(path.clone(), genesis(), 4).unwrap();
    let reader = QueryService::bind(path, genesis(), 4).unwrap();
    let client = reader.client();
    let barrier = Arc::new(Barrier::new(2));
    let writer_barrier = barrier.clone();
    let handle = thread::spawn(move || {
        writer_barrier.wait();
        for i in 0..20 {
            let revision = i * 2;
            writer
                .client()
                .try_submit(vec![
                    envelope(
                        revision,
                        Command::RegisterTask {
                            task_id: format!("task-{i}"),
                        },
                    ),
                    envelope(
                        revision + 1,
                        Command::AdmitAttempt {
                            identity: AttemptRef {
                                task_id: format!("task-{i}"),
                                assignment_id: format!("a-{i}"),
                                attempt_id: format!("attempt-{i}"),
                                worker_id: format!("worker-{i}"),
                            },
                        },
                    ),
                ])
                .unwrap()
                .wait()
                .unwrap();
        }
        writer.shutdown().unwrap();
    });
    barrier.wait();
    let mut last = 0;
    for i in 0..32 {
        let response = query(&client, &format!("q-{i}"), Some(last));
        if response["status"] == "error" {
            assert_eq!(response["error"], "busy");
        } else {
            let revision = response["projection"]["revision"].as_u64().unwrap();
            assert!(revision >= last);
            assert_eq!(revision % 2, 0);
            assert_eq!(
                response["projection"]["workers"].as_array().unwrap().len() as u64,
                revision / 2
            );
            last = revision;
        }
    }
    handle.join().unwrap();
    assert_eq!(
        query(&client, "final", Some(40))["projection"]["revision"],
        40
    );
    reader.shutdown().unwrap();
}

#[test]
fn abandoned_reply_and_changed_genesis_are_never_false_success() {
    let f = Fixture::new();
    let path = f.path();
    drop(TeamStore::create(&path, genesis()).unwrap());
    let reader = QueryService::bind(path.clone(), genesis(), 2).unwrap();
    let client = reader.client();
    drop(client.try_query(&frame("abandoned", None)).unwrap());
    assert_eq!(query(&client, "next", None)["status"], "ok");
    let conn = Connection::open(&path).unwrap();
    conn.execute("UPDATE genesis SET incarnation_id='replacement'", [])
        .unwrap();
    let changed = query(&client, "changed", None);
    assert_eq!(
        changed,
        json!({"schemaVersion":1,"requestId":"changed","status":"error","error":"identity_mismatch"})
    );
    reader.shutdown().unwrap();
}

#[cfg(unix)]
#[test]
fn capability_never_moves_to_same_genesis_replacement_file() {
    let f = Fixture::new();
    let path = f.path();
    drop(TeamStore::create(&path, genesis()).unwrap());
    let reader = QueryService::bind(path.clone(), genesis(), 1).unwrap();
    let client = reader.client();
    assert_eq!(query(&client, "old", None)["status"], "ok");
    let replacement = f.0.join("replacement.sqlite3");
    let mut other = TeamStore::create(&replacement, genesis()).unwrap();
    other
        .apply(envelope(
            0,
            Command::RegisterTask {
                task_id: "different".into(),
            },
        ))
        .unwrap();
    drop(other);
    fs::rename(&replacement, &path).unwrap();
    assert_eq!(
        query(&client, "replacement", None),
        json!({"schemaVersion":1,"requestId":"replacement","status":"error","error":"path_changed"})
    );
    reader.shutdown().unwrap();
}
