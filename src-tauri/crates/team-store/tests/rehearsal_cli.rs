//! Exercise the actual executable as a subprocess, not an in-process mock.
use serde_json::{json, Value};
use std::{
    io::Write,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{SystemTime, UNIX_EPOCH},
};
use team_domain::wire::validate_projection_json;

const BIN: &str = env!("CARGO_BIN_EXE_owned-team-rehearsal");
const FIXTURE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../tests/fixtures/team-events-v1.json"
));

struct Scratch(PathBuf);
impl Scratch {
    fn create() -> Self {
        use std::sync::atomic::{AtomicU64, Ordering};
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "rehearsal-cli-test-{}-{now}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir(&dir).unwrap();
        Self(dir)
    }
    fn assert_empty(&self) {
        assert_eq!(
            std::fs::read_dir(&self.0).unwrap().count(),
            0,
            "rehearsal must remove its own store"
        );
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn invoke(args: &[&str], input: &[u8], tmp: &Path) -> (i32, Value, String) {
    let mut process = Command::new(BIN)
        .args(args)
        .env("TMPDIR", tmp)
        .env("TMP", tmp)
        .env("TEMP", tmp)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdin = process.stdin.take().unwrap();
    if let Err(error) = stdin.write_all(input) {
        // The bounded-reader rejection may close the pipe before an oversized
        // test input finishes writing.
        assert_eq!(error.kind(), std::io::ErrorKind::BrokenPipe);
    }
    drop(stdin);
    let output = process.wait_with_output().unwrap();
    let raw = String::from_utf8(output.stdout).unwrap();
    assert!(
        output.stderr.is_empty(),
        "structured rehearsal must not leak stderr"
    );
    let json: Value = serde_json::from_str(&raw).expect("exactly one structured stdout object");
    (output.status.code().unwrap(), json, raw)
}

#[test]
fn builtin_and_stdin_fixture_produce_identical_verified_projection_and_cleanup() {
    let scratch = Scratch::create();
    let (code, builtin, _) = invoke(&["--fixture"], b"", &scratch.0);
    assert_eq!(code, 0, "{builtin}");
    assert_eq!(builtin["schemaVersion"], 1);
    assert_eq!(builtin["ok"], true);
    assert_eq!(builtin["source"], "synthetic-fixture");
    assert_eq!(builtin["appliedEvents"], 28);
    assert_eq!(builtin["finalRevision"], 28);
    assert!(builtin["checks"]
        .as_object()
        .unwrap()
        .values()
        .all(|check| check == true));
    for key in [
        "abandonedAcknowledgementReconciled",
        "duplicateIdempotent",
        "staleRevisionRejected",
        "lateScopeRejected",
        "lateAttemptRejected",
        "orderedReceiptsVerified",
        "restartReplayMatches",
        "temporaryStoreRemoved",
    ] {
        assert_eq!(builtin["checks"][key], true);
    }
    let projection = validate_projection_json(&builtin["projection"].to_string()).unwrap();
    assert_eq!(projection.revision, Some(28));
    assert_eq!(projection.workers.len(), 4);
    scratch.assert_empty();

    let (code, supplied, _) = invoke(&["--stdin"], FIXTURE.as_bytes(), &scratch.0);
    assert_eq!(code, 0, "{supplied}");
    assert_eq!(
        supplied, builtin,
        "fixture transport must not affect evidence"
    );
    scratch.assert_empty();
}

#[test]
fn invalid_input_never_creates_store_or_echoes_supplied_values() {
    let scratch = Scratch::create();
    let mut changed: Value = serde_json::from_str(FIXTURE).unwrap();
    changed["events"][0]["envelope"]["command"]["taskId"] = json!("do-not-echo-sensitive-marker");
    for input in [
        changed.to_string().into_bytes(),
        FIXTURE
            .replace("\"capacity\": 2", "\"capacity\": 2, \"capacity\": 2")
            .into_bytes(),
        FIXTURE
            .replace("\"revision\": 1,", "\"revision\": 1, \"revision\": 1,")
            .into_bytes(),
        b"{bad}".to_vec(),
        vec![0xff, 0xff],
    ] {
        let (code, value, raw) = invoke(&["--stdin"], &input, &scratch.0);
        assert_eq!(code, 2);
        assert_eq!(
            value,
            json!({"schemaVersion":1,"ok":false,"error":{"code":"invalid_input"}})
        );
        assert!(!raw.contains("do-not-echo-sensitive-marker"));
        scratch.assert_empty();
    }
}

#[test]
fn no_default_execution_or_user_supplied_database_path_and_input_bounded() {
    let scratch = Scratch::create();
    let existing = scratch.0.join("existing.sqlite3");
    std::fs::write(&existing, b"unchanged").unwrap();
    let existing_arg = existing.to_str().unwrap();
    for args in [vec![], vec!["--fixture", existing_arg], vec![existing_arg]] {
        let (code, json, raw) = invoke(&args, b"", &scratch.0);
        assert_eq!(code, 2);
        assert_eq!(json["error"]["code"], "usage");
        assert!(!raw.contains(existing_arg));
        assert_eq!(std::fs::read(&existing).unwrap(), b"unchanged");
    }
    let (code, json, _) = invoke(&["--stdin"], &vec![b' '; 65537], &scratch.0);
    assert_eq!(code, 2);
    assert_eq!(json["error"]["code"], "input_too_large");
    std::fs::remove_file(existing).unwrap(); // test-owned marker only
    scratch.assert_empty();
}

#[cfg(unix)]
#[test]
fn unavailable_temp_root_returns_fixed_execution_error_without_touching_existing_data() {
    let scratch = Scratch::create();
    let marker = scratch.0.join("not-a-directory");
    std::fs::write(&marker, b"existing private marker").unwrap();
    let (code, json, raw) = invoke(&["--fixture"], b"", &marker);
    assert_eq!(code, 1);
    assert_eq!(json["error"]["code"], "temporary_store");
    assert!(!raw.contains(marker.to_str().unwrap()));
    assert!(!raw.contains("existing private marker"));
    assert_eq!(std::fs::read(&marker).unwrap(), b"existing private marker");
    std::fs::remove_file(marker).unwrap();
    scratch.assert_empty();
}
