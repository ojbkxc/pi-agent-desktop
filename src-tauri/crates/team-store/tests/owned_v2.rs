#![cfg(unix)]
use rusqlite::Connection;
use std::{
    fs,
    os::unix::fs::{symlink, PermissionsExt},
    path::{Path, PathBuf},
    sync::{Arc, Barrier},
    thread,
    time::{SystemTime, UNIX_EPOCH},
};
use team_domain::baseline_v2::{Envelope, Error as DomainError, Outcome, Plan};
use team_store::{
    baseline_v2_store::{plan_sha256, Genesis, StoreErrorV2},
    owned_storage::{OwnedProfile, StorageError, PROFILE_BASENAME, STORAGE_NAMESPACE},
    owned_v2::{AdapterError, OwnedV2Reader, OwnedV2Writer},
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
fn pin(path: &Path) -> PathBuf {
    path.join("v2-plan-pin.json")
}

#[test]
fn trusted_fresh_path_full_dag_and_read_only_reopen_match_exact_plan() {
    let s = Scratch::new();
    let legacy = s.root.join("home/.pi/agent/teams");
    fs::create_dir_all(&legacy).unwrap();
    fs::write(legacy.join("sentinel"), b"legacy untouched").unwrap();
    let profile = s.profile();
    let g = genesis();
    assert!(matches!(
        OwnedV2Writer::create(&profile, g.clone(), false),
        Err(AdapterError::Storage(StorageError::OptInRequired))
    ));
    assert!(matches!(
        OwnedV2Reader::open(&profile, g.clone(), true),
        Err(AdapterError::Storage(StorageError::Missing))
    ));
    let mut writer = OwnedV2Writer::create(&profile, g.clone(), true).unwrap();
    let directory = s.team_dir();
    assert!(directory.starts_with(s.root.join(STORAGE_NAMESPACE)));
    assert!(s.db().is_file());
    let expected_pin = fs::read(pin(&directory)).unwrap();
    let scope: serde_json::Value = serde_json::from_slice(&expected_pin).unwrap();
    assert_eq!(scope["planSha256"], g.plan_sha256());
    assert_eq!(scope["profileId"], "profile");
    assert_eq!(scope["teamId"], g.plan().team_id);
    assert_eq!(scope["incarnationId"], g.plan().incarnation_id);
    assert_eq!(scope["database"], "owned-v2.sqlite3");

    for step in fixture()["steps"].as_array().unwrap() {
        let env: Envelope = serde_json::from_value(step["envelope"].clone()).unwrap();
        match (step["status"].as_str().unwrap(), writer.apply(env)) {
            ("applied", Ok(Outcome::Applied(_))) => {}
            ("duplicate", Ok(Outcome::Duplicate { .. })) => {}
            ("rejected", Err(AdapterError::Journal(StoreErrorV2::Domain(actual)))) => {
                let expected: DomainError = serde_json::from_value(step["error"].clone()).unwrap();
                assert_eq!(actual, expected);
            }
            (expected, actual) => panic!("unexpected {expected}: {actual:?}"),
        }
    }
    let snapshot = writer.inspect().unwrap();
    assert_eq!(
        snapshot.revision(),
        fixture()["finalRevision"].as_u64().unwrap()
    );
    assert_eq!(snapshot.plan(), g.plan());
    assert_eq!(snapshot.occupied_slots(), 0);
    assert!(matches!(
        OwnedV2Writer::create(&profile, g.clone(), true),
        Err(AdapterError::Storage(StorageError::Collision))
    ));
    drop(writer);
    drop(profile);

    let db_before = fs::read(s.db()).unwrap();
    let db_mtime = fs::metadata(s.db()).unwrap().modified().unwrap();
    let read_only = OwnedProfile::open_read_only(&s.root, "profile", true).unwrap();
    let reader = OwnedV2Reader::open(&read_only, g.clone(), true).unwrap();
    let reopened = reader.inspect().unwrap();
    let receipt = reader.inspect_receipt().unwrap();
    assert_eq!(receipt.revision, reopened.revision());
    assert_eq!(receipt.plan, *g.plan());
    assert_eq!(receipt.scope.plan_sha256, g.plan_sha256());
    assert_eq!(receipt.events.len() as u64, reopened.revision());
    assert!(!receipt.import_authorized && !receipt.execution_authorized);
    assert_eq!(reopened.revision(), snapshot.revision());
    assert_eq!(reopened.plan(), snapshot.plan());
    assert_eq!(fs::read(s.db()).unwrap(), db_before);
    assert_eq!(fs::metadata(s.db()).unwrap().modified().unwrap(), db_mtime);
    assert_eq!(fs::read(pin(&directory)).unwrap(), expected_pin);
    assert_eq!(
        fs::read(legacy.join("sentinel")).unwrap(),
        b"legacy untouched"
    );
    assert_eq!(fs::read_dir(directory).unwrap().count(), 3);
}

#[test]
fn same_team_wrong_plan_or_incarnation_and_read_only_creation_rejected() {
    let s = Scratch::new();
    let profile = s.profile();
    let g = genesis();
    drop(OwnedV2Writer::create(&profile, g.clone(), true).unwrap());
    let mut alternate = g.plan().clone();
    alternate.max_concurrent_tasks = 1;
    let alternate = Genesis::new(alternate.clone(), &plan_sha256(&alternate).unwrap()).unwrap();
    assert!(matches!(
        OwnedV2Reader::open(&profile, alternate, true),
        Err(AdapterError::Storage(StorageError::IdentityMismatch))
    ));
    let mut other = g.plan().clone();
    other.incarnation_id = "fixture-v2-dag:v2-inc:another".into();
    let other = Genesis::new(other.clone(), &plan_sha256(&other).unwrap()).unwrap();
    assert!(matches!(
        OwnedV2Reader::open(&profile, other.clone(), true),
        Err(AdapterError::Storage(StorageError::IdentityMismatch))
    ));
    assert!(matches!(
        OwnedV2Writer::create(&profile, other, true),
        Err(AdapterError::Storage(StorageError::Collision))
    ));
    let reader = OwnedProfile::open_read_only(&s.root, "profile", true).unwrap();
    assert!(matches!(
        OwnedV2Writer::create(&reader, g.clone(), true),
        Err(AdapterError::Storage(StorageError::ReadOnly))
    ));
    assert!(matches!(
        OwnedProfile::open_read_only(&s.root, "wrong-profile", true),
        Err(StorageError::IdentityMismatch)
    ));
    assert!(OwnedV2Reader::open(&reader, g, true).is_ok());
}

#[test]
fn pinned_reader_rejects_file_directory_and_plan_pin_replacement() {
    let s = Scratch::new();
    let profile = s.profile();
    let g = genesis();
    drop(OwnedV2Writer::create(&profile, g.clone(), true).unwrap());
    let reader = OwnedV2Reader::open(&profile, g.clone(), true).unwrap();
    let db = s.db();
    let moved = s.base.join("moved.sqlite3");
    fs::rename(&db, &moved).unwrap();
    fs::copy(&moved, &db).unwrap();
    assert!(matches!(
        reader.inspect(),
        Err(AdapterError::Storage(StorageError::PathChanged))
    ));
    assert!(matches!(
        reader.inspect_receipt(),
        Err(AdapterError::Storage(StorageError::PathChanged))
    ));
    assert!(matches!(
        OwnedV2Reader::open(&profile, g.clone(), true),
        Err(AdapterError::Storage(StorageError::IdentityMismatch))
    ));
    fs::remove_file(&db).unwrap();
    fs::rename(&moved, &db).unwrap();
    let reader = OwnedV2Reader::open(&profile, g.clone(), true).unwrap();
    let directory = s.team_dir();
    let original = pin(&directory);
    let replacement = directory.join("replacement");
    fs::copy(&original, &replacement).unwrap();
    fs::rename(&replacement, &original).unwrap();
    assert!(matches!(
        reader.inspect(),
        Err(AdapterError::Storage(StorageError::PathChanged))
    ));
    let reader = OwnedV2Reader::open(&profile, g.clone(), true).unwrap();
    let parked = s.base.join("parked");
    fs::rename(&directory, &parked).unwrap();
    fs::create_dir(&directory).unwrap();
    assert!(matches!(
        reader.inspect(),
        Err(AdapterError::Storage(StorageError::PathChanged))
    ));
    assert_eq!(fs::read_dir(&directory).unwrap().count(), 0);
    fs::set_permissions(&directory, fs::Permissions::from_mode(0o700)).unwrap();
    for name in ["owned-scope.json", "v2-plan-pin.json", "owned-v2.sqlite3"] {
        fs::copy(parked.join(name), directory.join(name)).unwrap();
    }
    assert!(matches!(
        OwnedV2Reader::open(&profile, g, true),
        Err(AdapterError::Storage(StorageError::IdentityMismatch))
    ));
}

#[test]
fn corrupt_missing_symlink_and_hardlink_journal_fail_without_repair() {
    let s = Scratch::new();
    let profile = s.profile();
    let g = genesis();
    drop(OwnedV2Writer::create(&profile, g.clone(), true).unwrap());
    let db = s.db();
    let original = fs::read(&db).unwrap();
    {
        let conn = Connection::open(&db).unwrap();
        conn.execute("UPDATE v2_genesis SET head_sha256=?1", [&"a".repeat(64)])
            .unwrap();
    }
    let corrupted = fs::read(&db).unwrap();
    assert_ne!(corrupted, original);
    assert!(matches!(
        OwnedV2Reader::open(&profile, g.clone(), true),
        Err(AdapterError::Journal(StoreErrorV2::CorruptLog))
    ));
    assert_eq!(fs::read(&db).unwrap(), corrupted);
    let outside = s.base.join("untouched.sqlite3");
    fs::rename(&db, &outside).unwrap();
    assert!(matches!(
        OwnedV2Reader::open(&profile, g.clone(), true),
        Err(AdapterError::Storage(StorageError::Missing))
    ));
    assert!(!db.exists());
    symlink(&outside, &db).unwrap();
    assert!(matches!(
        OwnedV2Reader::open(&profile, g.clone(), true),
        Err(AdapterError::Storage(StorageError::UntrustedPath))
    ));
    fs::remove_file(&db).unwrap();
    fs::hard_link(&outside, &db).unwrap();
    assert!(matches!(
        OwnedV2Reader::open(&profile, g.clone(), true),
        Err(AdapterError::Storage(StorageError::UntrustedPath))
    ));
    assert_eq!(fs::read(&outside).unwrap(), corrupted);
}

#[test]
fn concurrent_fresh_creation_one_writer_and_read_snapshots_no_partial_batches() {
    let s = Scratch::new();
    let profile = Arc::new(s.profile());
    let g = genesis();
    let gate = Arc::new(Barrier::new(4));
    let mut threads = Vec::new();
    for _ in 0..4 {
        let p = profile.clone();
        let barrier = gate.clone();
        let g = g.clone();
        threads.push(thread::spawn(move || {
            barrier.wait();
            OwnedV2Writer::create(&p, g, true)
        }));
    }
    let mut winner = None;
    let mut denied = 0;
    for t in threads {
        match t.join().unwrap() {
            Ok(w) => {
                assert!(winner.replace(w).is_none());
            }
            Err(AdapterError::Storage(StorageError::Collision)) => denied += 1,
            Err(error) => panic!("unexpected create: {error:?}"),
        }
    }
    assert_eq!(denied, 3);
    let mut writer = winner.unwrap();
    let reader = OwnedV2Reader::open(&profile, g, true).unwrap();
    let commands = applied_steps();
    assert!(commands.len() >= 2);
    let barrier = Arc::new(Barrier::new(2));
    let b = barrier.clone();
    let handle = thread::spawn(move || {
        b.wait();
        writer.apply_batch(commands[..2].to_vec()).unwrap();
        writer
    });
    barrier.wait();
    for _ in 0..12 {
        let rev = reader.inspect().unwrap().revision();
        assert!(rev == 0 || rev == 2, "partial transaction observed");
    }
    let mut writer = handle.join().unwrap();
    assert_eq!(reader.inspect().unwrap().revision(), 2);
    // Change DB path before admission: no new command may hit either file.
    let db = s.db();
    let original = s.base.join("original.sqlite3");
    fs::rename(&db, &original).unwrap();
    fs::copy(&original, &db).unwrap();
    let before = fs::read(&db).unwrap();
    assert!(matches!(
        writer.apply(applied_steps()[0].clone()),
        Err(AdapterError::Storage(StorageError::PathChanged))
    ));
    assert!(matches!(
        writer.apply(applied_steps()[0].clone()),
        Err(AdapterError::WriterInvalidated)
    ));
    assert_eq!(fs::read(&db).unwrap(), before);
}

#[cfg(target_os = "linux")]
#[test]
fn resume_requires_exact_checkpoint_and_exclusive_owner_and_clean_journal() {
    let s = Scratch::new();
    let profile = s.profile();
    let g = genesis();
    let mut writer = OwnedV2Writer::create(&profile, g.clone(), true).unwrap();
    let read = OwnedV2Reader::open(&profile, g.clone(), true).unwrap();
    let initial = read.inspect_receipt().unwrap();
    let resume = OwnedProfile::open_for_resume(&s.root, "profile", true).unwrap();
    assert!(matches!(
        OwnedV2Writer::resume(
            &resume,
            g.clone(),
            initial.revision,
            &initial.head_sha256,
            true
        ),
        Err(AdapterError::Storage(StorageError::WriterBusy))
    ));
    assert!(matches!(
        OwnedV2Writer::create(&resume, g.clone(), true),
        Err(AdapterError::Storage(StorageError::ReadOnly))
    ));
    let commands = applied_steps();
    writer.apply(commands[0].clone()).unwrap();
    drop(writer);
    let current = read.inspect_receipt().unwrap();
    assert_eq!(current.revision, 1);
    let before = fs::read(s.db()).unwrap();
    assert!(matches!(
        OwnedV2Writer::resume(
            &profile,
            g.clone(),
            current.revision,
            &current.head_sha256,
            true
        ),
        Err(AdapterError::Storage(StorageError::ReadOnly))
    ));
    assert!(matches!(
        OwnedV2Writer::resume(
            &resume,
            g.clone(),
            current.revision,
            &current.head_sha256,
            false
        ),
        Err(AdapterError::Storage(StorageError::OptInRequired))
    ));
    for (revision, head) in [
        (initial.revision, initial.head_sha256.as_str()),
        (current.revision, initial.head_sha256.as_str()),
    ] {
        assert!(matches!(
            OwnedV2Writer::resume(&resume, g.clone(), revision, head, true),
            Err(AdapterError::CheckpointMismatch)
        ));
    }
    let journal = s.team_dir().join("owned-v2.sqlite3-journal");
    fs::write(&journal, b"do not repair").unwrap();
    assert!(matches!(
        OwnedV2Writer::resume(
            &resume,
            g.clone(),
            current.revision,
            &current.head_sha256,
            true
        ),
        Err(AdapterError::Storage(StorageError::Incomplete))
    ));
    assert_eq!(fs::read(&journal).unwrap(), b"do not repair");
    fs::remove_file(journal).unwrap();
    assert_eq!(fs::read(s.db()).unwrap(), before);
    let mut resumed = OwnedV2Writer::resume(
        &resume,
        g.clone(),
        current.revision,
        &current.head_sha256,
        true,
    )
    .unwrap();
    assert!(matches!(
        resumed.apply(commands[0].clone()),
        Ok(Outcome::Duplicate { .. })
    ));
    assert_eq!(read.inspect().unwrap().revision(), 1);
    resumed.apply(commands[1].clone()).unwrap();
    drop(resumed);
    assert_eq!(read.inspect().unwrap().revision(), 2);
}

// The test binary doubles as a fresh process to prove kernel-held ownership,
// including process::exit without running the Rust lease/SQLite destructors.
#[cfg(target_os = "linux")]
#[test]
fn lease_child_process() {
    let Some(root) = std::env::var_os("PI_TEST_LEASE_CHILD_ROOT") else {
        return;
    };
    let mode = std::env::var("PI_TEST_LEASE_CHILD_MODE").unwrap();
    let g = genesis();
    let profile = OwnedProfile::open_for_resume(Path::new(&root), "profile", true).unwrap();
    let receipt = OwnedV2Reader::open(&profile, g.clone(), true)
        .unwrap()
        .inspect_receipt()
        .unwrap();
    let resumed = OwnedV2Writer::resume(&profile, g, receipt.revision, &receipt.head_sha256, true);
    if mode == "busy" {
        assert!(matches!(
            resumed,
            Err(AdapterError::Storage(StorageError::WriterBusy))
        ));
    } else {
        assert_eq!(mode, "commit_then_exit");
        let mut resumed = resumed.unwrap();
        assert!(matches!(
            resumed.apply(applied_steps()[0].clone()),
            Ok(Outcome::Applied(_))
        ));
        // Simulate acknowledged commit followed by abrupt process loss.
        std::process::exit(0);
    }
}

#[cfg(target_os = "linux")]
#[test]
fn lease_is_cross_process_and_crash_after_commit_requires_fresh_checkpoint() {
    let s = Scratch::new();
    let g = genesis();
    let profile = s.profile();
    let writer = OwnedV2Writer::create(&profile, g.clone(), true).unwrap();
    let reader = OwnedV2Reader::open(&profile, g.clone(), true).unwrap();
    let initial = reader.inspect_receipt().unwrap();
    let run = |mode| {
        let child = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "lease_child_process", "--nocapture"])
            .env("PI_TEST_LEASE_CHILD_ROOT", &s.root)
            .env("PI_TEST_LEASE_CHILD_MODE", mode)
            .output()
            .unwrap();
        assert!(child.status.success(), "{child:?}");
    };
    run("busy");
    drop(writer);
    run("commit_then_exit");
    let profile = OwnedProfile::open_for_resume(&s.root, "profile", true).unwrap();
    assert!(matches!(
        OwnedV2Writer::resume(
            &profile,
            g.clone(),
            initial.revision,
            &initial.head_sha256,
            true
        ),
        Err(AdapterError::CheckpointMismatch)
    ));
    let current = reader.inspect_receipt().unwrap();
    assert_eq!(current.revision, 1);
    let mut recovered =
        OwnedV2Writer::resume(&profile, g, current.revision, &current.head_sha256, true).unwrap();
    assert!(matches!(
        recovered.apply(applied_steps()[0].clone()),
        Ok(Outcome::Duplicate { .. })
    ));
    assert_eq!(reader.inspect().unwrap().revision(), 1);
}

#[cfg(target_os = "linux")]
#[test]
fn reopen_rejects_wrong_plan_copied_inode_and_corruption_without_writes() {
    let s = Scratch::new();
    let g = genesis();
    let profile = s.profile();
    drop(OwnedV2Writer::create(&profile, g.clone(), true).unwrap());
    let resume = OwnedProfile::open_for_resume(&s.root, "profile", true).unwrap();
    let initial = OwnedV2Reader::open(&resume, g.clone(), true)
        .unwrap()
        .inspect_receipt()
        .unwrap();
    let mut wrong = g.plan().clone();
    wrong.max_concurrent_tasks = 1;
    let wrong = Genesis::new(wrong.clone(), &plan_sha256(&wrong).unwrap()).unwrap();
    assert!(matches!(
        OwnedV2Writer::resume(&resume, wrong, initial.revision, &initial.head_sha256, true),
        Err(AdapterError::Storage(StorageError::IdentityMismatch))
    ));
    let db = s.db();
    let original = s.base.join("original.sqlite3");
    fs::rename(&db, &original).unwrap();
    fs::copy(&original, &db).unwrap();
    assert!(matches!(
        OwnedV2Writer::resume(
            &resume,
            g.clone(),
            initial.revision,
            &initial.head_sha256,
            true
        ),
        Err(AdapterError::Storage(StorageError::IdentityMismatch))
    ));
    fs::remove_file(&db).unwrap();
    fs::rename(&original, &db).unwrap();
    {
        let conn = Connection::open(&db).unwrap();
        conn.execute("UPDATE v2_genesis SET head_sha256=?1", [&"a".repeat(64)])
            .unwrap();
    }
    let corrupted = fs::read(&db).unwrap();
    assert!(matches!(
        OwnedV2Writer::resume(&resume, g, initial.revision, &initial.head_sha256, true),
        Err(AdapterError::Journal(StoreErrorV2::CorruptLog))
    ));
    assert_eq!(fs::read(&db).unwrap(), corrupted);
}
