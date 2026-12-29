//! Fixed synthetic owned-store IPC rehearsal. No application configuration,
//! real team lookup, arbitrary mutation input, external worker or caller-provided path.
use crate::{
    actor::Writer,
    query::{QueryAdmissionError, QueryService, MAX_QUERY_BYTES, MAX_RESPONSE_BYTES},
    Genesis,
};
use serde::Serialize;
use std::{
    fs::{self, DirBuilder},
    path::PathBuf,
    sync::atomic::{AtomicU64, Ordering},
    time::{SystemTime, UNIX_EPOCH},
};
use team_domain::{ApplyOutcome, AttemptRef, Command, Envelope, SCHEMA_VERSION};

const TEAM: &str = "native-probe-team";
const INCARNATION: &str = "native-probe-incarnation";

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum ProbeReply {
    Reply { serialized: String },
    Rejected { code: ProbeError },
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ProbeError {
    FrameTooLarge,
    InvalidFrame,
    ScopeMismatch,
    Full,
    Closed,
    FixtureUnavailable,
    ReplyLost,
    CleanupFailed,
}

impl From<QueryAdmissionError> for ProbeError {
    fn from(error: QueryAdmissionError) -> Self {
        match error {
            QueryAdmissionError::FrameTooLarge => Self::FrameTooLarge,
            QueryAdmissionError::InvalidFrame => Self::InvalidFrame,
            QueryAdmissionError::ScopeMismatch => Self::ScopeMismatch,
            QueryAdmissionError::Full => Self::Full,
            QueryAdmissionError::Closed => Self::Closed,
        }
    }
}

struct OwnedDirectory(Option<PathBuf>);
impl OwnedDirectory {
    fn create() -> Result<Self, ProbeError> {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| ProbeError::FixtureUnavailable)?
            .as_nanos();
        let parent = std::env::temp_dir();
        if !fs::symlink_metadata(&parent).is_ok_and(|metadata| metadata.file_type().is_dir()) {
            return Err(ProbeError::FixtureUnavailable);
        }
        let mut builder = DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        // Do not reuse or remove an existing path, even on collision.
        for _ in 0..16 {
            let suffix = NEXT.fetch_add(1, Ordering::Relaxed);
            let dir = parent.join(format!(
                "pi-native-query-probe-{}-{now}-{suffix}",
                std::process::id()
            ));
            match builder.create(&dir) {
                Ok(()) => return Ok(Self(Some(dir))),
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(_) => return Err(ProbeError::FixtureUnavailable),
            }
        }
        Err(ProbeError::FixtureUnavailable)
    }
    fn database(&self) -> PathBuf {
        self.0
            .as_ref()
            .expect("owned directory")
            .join("synthetic.sqlite3")
    }
    fn cleanup(mut self) -> Result<(), ProbeError> {
        let path = self.0.take().expect("owned directory");
        fs::remove_dir_all(path).map_err(|_| ProbeError::CleanupFailed)
    }
}
impl Drop for OwnedDirectory {
    fn drop(&mut self) {
        if let Some(path) = self.0.take() {
            let _ = fs::remove_dir_all(path);
        }
    }
}

fn rehearsal(path: PathBuf, frame: &[u8]) -> Result<String, ProbeError> {
    let genesis = Genesis {
        team_id: TEAM.into(),
        incarnation_id: INCARNATION.into(),
        capacity: 1,
    };
    let envelope = |revision, command| Envelope {
        schema_version: SCHEMA_VERSION,
        team_id: TEAM.into(),
        incarnation_id: INCARNATION.into(),
        expected_revision: revision,
        command_id: format!("native-probe-{revision}"),
        command,
    };
    let writer = Writer::create(path.clone(), genesis.clone(), 1)
        .map_err(|_| ProbeError::FixtureUnavailable)?;
    let receipt = writer
        .client()
        .try_submit(vec![
            envelope(
                0,
                Command::RegisterTask {
                    task_id: "native-probe-task".into(),
                },
            ),
            envelope(
                1,
                Command::AdmitAttempt {
                    identity: AttemptRef {
                        task_id: "native-probe-task".into(),
                        assignment_id: "native-probe-assignment".into(),
                        attempt_id: "native-probe-attempt".into(),
                        worker_id: "native-probe-worker".into(),
                    },
                },
            ),
        ])
        .map_err(|_| ProbeError::FixtureUnavailable)?;
    let outcomes = receipt.wait().map_err(|_| ProbeError::FixtureUnavailable)?;
    if outcomes.len() != 2 || !outcomes.iter().enumerate().all(|(index,outcome)| {
        matches!(outcome, ApplyOutcome::Applied(event) if event.revision == index as u64 + 1)
    }) {
        return Err(ProbeError::FixtureUnavailable);
    }
    // Only the fixed synthetic writer is used, and it is closed before the
    // actual read-only service is opened. No mutation capability is conveyed.
    writer
        .shutdown()
        .map_err(|_| ProbeError::FixtureUnavailable)?;
    let reader =
        QueryService::bind(path, genesis, 1).map_err(|_| ProbeError::FixtureUnavailable)?;
    let pending = reader.client().try_query(frame).map_err(ProbeError::from)?;
    let response = pending.wait().map_err(|_| ProbeError::ReplyLost)?;
    reader.shutdown().map_err(|_| ProbeError::ReplyLost)?;
    if response.len() > MAX_RESPONSE_BYTES {
        return Err(ProbeError::ReplyLost);
    }
    String::from_utf8(response).map_err(|_| ProbeError::ReplyLost)
}

/// Run one scoped query against an exclusively created and immediately
/// cleaned synthetic database. Only the compiled-in fixture is executed;
/// caller bytes are strictly read-only JSON query frames. Authorization and
/// single-flight admission belong to the host before calling this helper.
pub fn run_query_probe(frame: &[u8]) -> ProbeReply {
    if frame.len() > MAX_QUERY_BYTES {
        return ProbeReply::Rejected {
            code: ProbeError::FrameTooLarge,
        };
    }
    let directory = match OwnedDirectory::create() {
        Ok(dir) => dir,
        Err(code) => return ProbeReply::Rejected { code },
    };
    let result = rehearsal(directory.database(), frame);
    if let Err(code) = directory.cleanup() {
        return ProbeReply::Rejected { code };
    }
    match result {
        Ok(serialized) => ProbeReply::Reply { serialized },
        Err(code) => ProbeReply::Rejected { code },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn frame(minimum: u64) -> Vec<u8> {
        serde_json::to_vec(&json!({
            "schemaVersion":1, "kind":"projection", "teamId":TEAM, "incarnationId":INCARNATION,
            "requestId":"native-test", "minimumRevision":minimum
        }))
        .unwrap()
    }
    fn reply(frame: &[u8]) -> Value {
        let ProbeReply::Reply { serialized } = run_query_probe(frame) else {
            panic!("expected actual query response")
        };
        serde_json::from_str(&serialized).unwrap()
    }
    #[test]
    fn probe_actual_committed_fixture_and_minimum_revision_error() {
        let snapshot = reply(&frame(2));
        assert_eq!(snapshot["status"], "ok");
        assert_eq!(snapshot["requestId"], "native-test");
        assert_eq!(snapshot["projection"]["revision"], 2);
        let projection =
            team_domain::wire::validate_projection_json(&snapshot["projection"].to_string())
                .unwrap();
        assert_eq!(projection.workers.len(), 1);
        assert_eq!(projection.workers[0].worker_id, "native-probe-worker");
        assert_eq!(
            reply(&frame(3)),
            json!({"schemaVersion":1,"status":"error","requestId":"native-test","error":"minimum_revision_not_reached"})
        );
    }

    #[test]
    fn arbitrary_path_or_scope_never_accepted() {
        let valid = String::from_utf8(frame(2)).unwrap();
        let path = format!("{{\"path\":\"/untrusted\",{}", &valid[1..]);
        assert_eq!(
            run_query_probe(path.as_bytes()),
            ProbeReply::Rejected {
                code: ProbeError::InvalidFrame
            }
        );
        assert_eq!(
            run_query_probe(valid.replace(TEAM, "other").as_bytes()),
            ProbeReply::Rejected {
                code: ProbeError::ScopeMismatch
            }
        );
        assert_eq!(
            run_query_probe(&vec![b'x'; MAX_QUERY_BYTES + 1]),
            ProbeReply::Rejected {
                code: ProbeError::FrameTooLarge
            }
        );
    }
}

/// The command rehearsal is a separate, fixed fixture identity. This does not
/// turn the read-only query frame into a mutation API.
const COMMAND_TEAM: &str = "native-command-team";
const COMMAND_INCARNATION: &str = "native-command-incarnation";

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CommandProbeFrame {
    schema_version: u16,
    request_id: String,
    kind: CommandProbeKind,
    commands: Vec<Box<serde_json::value::RawValue>>,
}
#[derive(serde::Deserialize)]
#[serde(rename_all = "snake_case")]
enum CommandProbeKind {
    CommandRehearsal,
}

fn permitted_commands() -> [Envelope; 2] {
    let envelope = |revision, command| Envelope {
        schema_version: SCHEMA_VERSION,
        team_id: COMMAND_TEAM.into(),
        incarnation_id: COMMAND_INCARNATION.into(),
        expected_revision: revision,
        command_id: format!("native-command-{revision}"),
        command,
    };
    [
        envelope(
            0,
            Command::RegisterTask {
                task_id: "native-command-task".into(),
            },
        ),
        envelope(
            1,
            Command::AdmitAttempt {
                identity: AttemptRef {
                    task_id: "native-command-task".into(),
                    assignment_id: "native-command-assignment".into(),
                    attempt_id: "native-command-attempt".into(),
                    worker_id: "native-command-worker".into(),
                },
            },
        ),
    ]
}

fn decode_command_probe(frame: &[u8]) -> Result<(String, [Envelope; 2]), ProbeError> {
    if frame.len() > MAX_QUERY_BYTES {
        return Err(ProbeError::FrameTooLarge);
    }
    let request: CommandProbeFrame =
        serde_json::from_slice(frame).map_err(|_| ProbeError::InvalidFrame)?;
    match request.kind {
        CommandProbeKind::CommandRehearsal => {}
    }
    if request.schema_version != SCHEMA_VERSION
        || request.request_id.is_empty()
        || request.request_id.len() > 64
        || !request
            .request_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':'))
        || request.commands.len() != 2
    {
        return Err(ProbeError::InvalidFrame);
    }
    let mut decoded = Vec::with_capacity(2);
    for raw in request.commands {
        // RawValue preserves duplicate nested keys for the established strict
        // v1 envelope decoder, rather than normalizing them via JSON Value.
        let command = team_domain::wire::decode_envelope_json(raw.get())
            .map_err(|_| ProbeError::InvalidFrame)?;
        if command.team_id != COMMAND_TEAM || command.incarnation_id != COMMAND_INCARNATION {
            return Err(ProbeError::ScopeMismatch);
        }
        decoded.push(command);
    }
    let commands: [Envelope; 2] = decoded.try_into().map_err(|_| ProbeError::InvalidFrame)?;
    if commands != permitted_commands() {
        return Err(ProbeError::InvalidFrame);
    }
    Ok((request.request_id, commands))
}

fn command_rehearsal(
    path: PathBuf,
    request_id: &str,
    commands: [Envelope; 2],
) -> Result<String, ProbeError> {
    use crate::{actor::ReceiptError, reader::inspect, StoreError};
    use team_domain::Error as DomainError;
    let genesis = Genesis {
        team_id: COMMAND_TEAM.into(),
        incarnation_id: COMMAND_INCARNATION.into(),
        capacity: 1,
    };
    let writer = Writer::create(path.clone(), genesis.clone(), 1)
        .map_err(|_| ProbeError::FixtureUnavailable)?;

    let observed = writer
        .client()
        .try_submit(vec![commands[0].clone()])
        .map_err(|_| ProbeError::FixtureUnavailable)?
        .wait()
        .map_err(|_| ProbeError::ReplyLost)?;
    if observed
        != vec![ApplyOutcome::Applied(team_domain::Event {
            revision: 1,
            envelope: commands[0].clone(),
        })]
    {
        return Err(ProbeError::ReplyLost);
    }
    // Abandon only the second acknowledgement; admission is NOT evidence of
    // a committed event. No external dispatch ever occurs. Normal shutdown
    // drains, after which a newly opened actor can reconcile exact IDs.
    let uncertain = writer
        .client()
        .try_submit(vec![commands[1].clone()])
        .map_err(|_| ProbeError::FixtureUnavailable)?;
    drop(uncertain);
    writer.shutdown().map_err(|_| ProbeError::ReplyLost)?;

    let writer = Writer::open(path.clone(), genesis.clone(), 1)
        .map_err(|_| ProbeError::FixtureUnavailable)?;
    let duplicate = writer
        .client()
        .try_submit(commands.to_vec())
        .map_err(|_| ProbeError::FixtureUnavailable)?
        .wait()
        .map_err(|_| ProbeError::ReplyLost)?;
    if duplicate
        != vec![
            ApplyOutcome::Duplicate { revision: 1 },
            ApplyOutcome::Duplicate { revision: 2 },
        ]
    {
        return Err(ProbeError::ReplyLost);
    }
    // A reused command ID with a changed payload is not idempotent replay.
    let mut conflicting = commands[0].clone();
    conflicting.command = Command::RegisterTask {
        task_id: "native-command-conflict".into(),
    };
    let collision = writer
        .client()
        .try_submit(vec![conflicting])
        .map_err(|_| ProbeError::FixtureUnavailable)?
        .wait();
    if !matches!(
        collision,
        Err(ReceiptError::Store(StoreError::Domain(
            DomainError::DuplicateCommandConflict
        )))
    ) {
        return Err(ProbeError::ReplyLost);
    }
    // A distinct command with stale expected revision must not append.
    let mut stale = commands[0].clone();
    stale.command_id = "native-command-stale".into();
    stale.command = Command::RegisterTask {
        task_id: "native-command-stale-task".into(),
    };
    let conflict = writer
        .client()
        .try_submit(vec![stale])
        .map_err(|_| ProbeError::FixtureUnavailable)?
        .wait();
    if !matches!(
        conflict,
        Err(ReceiptError::Store(StoreError::Domain(
            DomainError::RevisionConflict { current: 2 }
        )))
    ) {
        return Err(ProbeError::ReplyLost);
    }
    writer.shutdown().map_err(|_| ProbeError::ReplyLost)?;
    let projection = inspect(&path, &genesis).map_err(|_| ProbeError::ReplyLost)?;
    if projection.revision != Some(2)
        || projection.workers.len() != 1
        || projection.workers[0].attempt_id.as_deref() != Some("native-command-attempt")
    {
        return Err(ProbeError::ReplyLost);
    }
    let value = serde_json::json!({
        "schemaVersion": 1, "requestId": request_id, "status": "ok",
        "initialReceipts": [
            {"commandId": commands[0].command_id, "status": "applied", "revision": 1},
            {"commandId": commands[1].command_id, "status": "unknown"}
        ],
        "reopenedReceipts": [
            {"commandId": commands[0].command_id, "status": "duplicate", "revision": 1},
            {"commandId": commands[1].command_id, "status": "duplicate", "revision": 2}
        ],
        "staleRevisionRejected": true,
        "conflictingCommandRejected": true,
        "projection": projection,
    });
    let serialized = serde_json::to_string(&value).map_err(|_| ProbeError::ReplyLost)?;
    if serialized.len() > MAX_RESPONSE_BYTES {
        return Err(ProbeError::ReplyLost);
    }
    Ok(serialized)
}

// The native smoke command on Unix exercises the actual independent storage
// admission capability within its own synthetic temporary profile. Neither
// the request nor the application's private/legacy data can select this root.
#[cfg(unix)]
fn admitted_command_rehearsal(
    directory: &OwnedDirectory,
    request_id: &str,
    commands: [Envelope; 2],
) -> Result<String, ProbeError> {
    use crate::owned_storage::{OwnedProfile, TeamIdentity, PROFILE_BASENAME};
    let parent = fs::canonicalize(directory.0.as_ref().expect("owned directory"))
        .map_err(|_| ProbeError::FixtureUnavailable)?;
    let root = parent.join(PROFILE_BASENAME);
    let mut builder = DirBuilder::new();
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder
        .create(&root)
        .map_err(|_| ProbeError::FixtureUnavailable)?;
    let profile = OwnedProfile::create(&root, "native-smoke-profile", true)
        .map_err(|_| ProbeError::FixtureUnavailable)?;
    let team = profile
        .create_team(&TeamIdentity {
            team_id: COMMAND_TEAM.into(),
            incarnation_id: COMMAND_INCARNATION.into(),
        })
        .map_err(|_| ProbeError::FixtureUnavailable)?;
    let path = team
        .checked_write_directory()
        .map_err(|_| ProbeError::FixtureUnavailable)?;
    let result = command_rehearsal(path.join("synthetic.sqlite3"), request_id, commands)?;
    if team
        .checked_directory()
        .map_err(|_| ProbeError::ReplyLost)?
        != path
    {
        return Err(ProbeError::ReplyLost);
    }
    // Normal capability reopen proves the same directory and identity without
    // reacquiring a writer; the previous actor was already shut down.
    drop(team);
    drop(profile);
    let profile = OwnedProfile::open_read_only(&root, "native-smoke-profile", true)
        .map_err(|_| ProbeError::ReplyLost)?;
    let team = profile
        .open_team(&TeamIdentity {
            team_id: COMMAND_TEAM.into(),
            incarnation_id: COMMAND_INCARNATION.into(),
        })
        .map_err(|_| ProbeError::ReplyLost)?;
    if team
        .checked_directory()
        .map_err(|_| ProbeError::ReplyLost)?
        != path
        || team.checked_write_directory() != Err(crate::owned_storage::StorageError::ReadOnly)
    {
        return Err(ProbeError::ReplyLost);
    }
    Ok(result)
}

#[cfg(not(unix))]
fn admitted_command_rehearsal(
    directory: &OwnedDirectory,
    request_id: &str,
    commands: [Envelope; 2],
) -> Result<String, ProbeError> {
    // Keep the already-existing synthetic-only command probe behavior on
    // other platforms. It does not exercise or claim owned-profile admission.
    command_rehearsal(directory.database(), request_id, commands)
}

/// Run a fixed, bounded command rehearsal. Input must be precisely the two
/// built-in synthetic envelopes, using existing v1 wire decoding. Every call
/// creates a separate temporary store. Duplicate evidence is within that
/// invocation across actual actor reopen, never an inter-IPC retry ledger.
/// No live team/path, arbitrary command, model, process or network is exposed.
pub fn run_command_probe(frame: &[u8]) -> ProbeReply {
    let (request_id, commands) = match decode_command_probe(frame) {
        Ok(value) => value,
        Err(code) => return ProbeReply::Rejected { code },
    };
    let directory = match OwnedDirectory::create() {
        Ok(dir) => dir,
        Err(code) => return ProbeReply::Rejected { code },
    };
    let result = admitted_command_rehearsal(&directory, &request_id, commands);
    if let Err(code) = directory.cleanup() {
        return ProbeReply::Rejected { code };
    }
    match result {
        Ok(serialized) => ProbeReply::Reply { serialized },
        Err(code) => ProbeReply::Rejected { code },
    }
}

#[cfg(test)]
mod command_probe_tests {
    use super::*;
    use serde_json::{json, Value};

    fn frame() -> Value {
        json!({"schemaVersion":1,"requestId":"native-command-request","kind":"command_rehearsal",
            "commands":permitted_commands()})
    }

    #[test]
    fn exact_commands_prove_applied_unknown_reopen_duplicate_and_cas() {
        let serialized = serde_json::to_vec(&frame()).unwrap();
        let ProbeReply::Reply { serialized: reply } = run_command_probe(&serialized) else {
            panic!("missing native command reply")
        };
        let value: Value = serde_json::from_str(&reply).unwrap();
        assert_eq!(value["schemaVersion"], 1);
        assert_eq!(value["requestId"], "native-command-request");
        assert_eq!(
            value["initialReceipts"],
            json!([
            {"commandId":"native-command-0","status":"applied","revision":1},
            {"commandId":"native-command-1","status":"unknown"}])
        );
        assert_eq!(
            value["reopenedReceipts"],
            json!([
            {"commandId":"native-command-0","status":"duplicate","revision":1},
            {"commandId":"native-command-1","status":"duplicate","revision":2}])
        );
        assert_eq!(value["staleRevisionRejected"], true);
        assert_eq!(value["conflictingCommandRejected"], true);
        let projection =
            team_domain::wire::validate_projection_json(&value["projection"].to_string()).unwrap();
        assert_eq!(projection.revision, Some(2));
        assert_eq!(projection.workers.len(), 1);
        assert_eq!(projection.workers[0].worker_id, "native-command-worker");
        // Same frame is a new isolated rehearsal, not a new live dispatch.
        assert_eq!(
            run_command_probe(&serialized),
            ProbeReply::Reply { serialized: reply }
        );
    }

    #[test]
    fn standalone_actor_matches_exact_native_webview_receipt_fixture() {
        let shared: Value = serde_json::from_str(include_str!(
            "../tests/fixtures/native-command-probe-v1.json"
        ))
        .unwrap();
        let request = &shared["request"];
        let query = |frame: &Value| serde_json::to_vec(frame).unwrap();
        let ProbeReply::Reply { serialized } = run_command_probe(&query(request)) else {
            panic!("missing real actor response")
        };
        let actual: Value = serde_json::from_str(&serialized).unwrap();
        assert_eq!(
            json!({"status":"reply","frame":actual}),
            shared["expected"]["result"]
        );
        let mut path = request.clone();
        path["path"] = json!("/not-a-fixture");
        assert_eq!(
            serde_json::to_value(run_command_probe(&query(&path))).unwrap(),
            shared["expected"]["path"]
        );
        let mut scope = request.clone();
        scope["commands"][0]["incarnationId"] = json!("wrong");
        assert_eq!(
            serde_json::to_value(run_command_probe(&query(&scope))).unwrap(),
            shared["expected"]["scope"]
        );
        assert_eq!(
            serde_json::to_value(run_command_probe(&vec![b'x'; MAX_QUERY_BYTES + 1])).unwrap(),
            shared["expected"]["oversize"]
        );
        assert!(serde_json::to_vec(&shared["expected"]).unwrap().len() < 1024);
    }

    #[test]
    fn rejects_arbitrary_or_ambiguous_commands_before_fixture_creation() {
        let mut bad = frame();
        bad["path"] = json!("/forbidden");
        assert_eq!(
            run_command_probe(&serde_json::to_vec(&bad).unwrap()),
            ProbeReply::Rejected {
                code: ProbeError::InvalidFrame
            }
        );
        let mut bad = frame();
        bad["commands"][0]["incarnationId"] = json!("wrong");
        assert_eq!(
            run_command_probe(&serde_json::to_vec(&bad).unwrap()),
            ProbeReply::Rejected {
                code: ProbeError::ScopeMismatch
            }
        );
        for field in ["expectedRevision", "commandId", "command"] {
            let mut bad = frame();
            bad["commands"][0][field] = json!("not permitted");
            assert_eq!(
                run_command_probe(&serde_json::to_vec(&bad).unwrap()),
                ProbeReply::Rejected {
                    code: ProbeError::InvalidFrame
                }
            );
        }
        let text = frame().to_string().replace(
            "\"commandId\":\"native-command-0\"",
            "\"commandId\":\"native-command-0\",\"command\\u0049d\":\"native-command-0\"",
        );
        assert_eq!(
            run_command_probe(text.as_bytes()),
            ProbeReply::Rejected {
                code: ProbeError::InvalidFrame
            }
        );
        let mut bad = frame();
        bad["commands"].as_array_mut().unwrap().push(json!({}));
        assert_eq!(
            run_command_probe(&serde_json::to_vec(&bad).unwrap()),
            ProbeReply::Rejected {
                code: ProbeError::InvalidFrame
            }
        );
        assert_eq!(
            run_command_probe(&vec![b'x'; MAX_QUERY_BYTES + 1]),
            ProbeReply::Rejected {
                code: ProbeError::FrameTooLarge
            }
        );
    }
}

/// V2 is deliberately a separate request and response contract from the
/// legacy V1 native query/command probe. It returns the actual canonical
/// ReplayReceiptV2, never a converted V1 projection.
pub const MAX_V2_NATIVE_RECEIPT_BYTES: usize = 16 * 1024;
const V2_FIXTURE_ID: &str = "fixture-v2-dag";
const V2_TEAM_ID: &str = "fixture-v2-dag:v2-team";
const V2_INCARNATION_ID: &str = "fixture-v2-dag:v2-inc:round10";
const V2_PLAN_SHA256: &str = "e07e8362d4e2f6b1b58d3351c0d03131ad9c6b6a614535a12c9c503e48f3d97e";
const V2_FINAL_REVISION: u64 = 9;
const V2_FINAL_HEAD: &str = "89825b6e4df07de3d82ff4b9742129fc1b1c4b93ca6e94b0c9fbac9aea23e000";

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(
    tag = "status",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum V2ProbeReply {
    Reply {
        request_id: String,
        serialized: String,
    },
    Rejected {
        code: V2ProbeError,
    },
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum V2ProbeError {
    InvalidFrame,
    ScopeMismatch,
    FrameTooLarge,
    FixtureUnavailable,
    ReplyLost,
    CleanupFailed,
    UnsupportedPlatform,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct V2ProbeRequest {
    schema_version: u16,
    kind: String,
    request_id: String,
    fixture_id: String,
    team_id: String,
    incarnation_id: String,
    plan_sha256: String,
}

fn decode_v2_probe(frame: &[u8]) -> Result<V2ProbeRequest, V2ProbeError> {
    if frame.len() > MAX_QUERY_BYTES {
        return Err(V2ProbeError::FrameTooLarge);
    }
    let request: V2ProbeRequest =
        serde_json::from_slice(frame).map_err(|_| V2ProbeError::InvalidFrame)?;
    if request.schema_version != 2
        || request.kind != "synthetic-v2-command-rehearsal"
        || request.request_id.is_empty()
        || request.request_id.len() > 64
        || !request
            .request_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b':'))
    {
        return Err(V2ProbeError::InvalidFrame);
    }
    if request.fixture_id != V2_FIXTURE_ID
        || request.team_id != V2_TEAM_ID
        || request.incarnation_id != V2_INCARNATION_ID
        || request.plan_sha256 != V2_PLAN_SHA256
    {
        return Err(V2ProbeError::ScopeMismatch);
    }
    Ok(request)
}

#[cfg(unix)]
fn run_v2_fixture(directory: &OwnedDirectory) -> Result<String, V2ProbeError> {
    use crate::{
        baseline_v2_receipt::{verify_receipt_json, ExpectedHeadV2},
        baseline_v2_store::{Genesis, StoreErrorV2},
        owned_storage::{OwnedProfile, PROFILE_BASENAME},
        owned_v2::{AdapterError, OwnedV2Reader, OwnedV2Writer},
    };
    use serde::Deserialize;
    use std::collections::BTreeMap;
    use team_domain::baseline_v2::{Envelope, Error as DomainError, Outcome, Plan, TaskState};

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Fixture {
        plan: Plan,
        steps: Vec<Step>,
        final_revision: u64,
        final_states: BTreeMap<String, TaskState>,
    }
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Step {
        envelope: Envelope,
        status: String,
        error: Option<DomainError>,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Receipts {
        plan: Plan,
        plan_sha256: String,
        cases: Vec<PinnedReceipt>,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct PinnedReceipt {
        revision: u64,
        head_sha256: String,
        receipt_json: String,
    }

    // Caller cannot supply commands, a plan, database path or filesystem.
    // Compile-time fixed fixture and independently pinned final head.
    let fixture: Fixture = serde_json::from_str(include_str!(
        "../../../../tests/fixtures/synthetic-team-plan-v2.json"
    ))
    .map_err(|_| V2ProbeError::FixtureUnavailable)?;
    let receipts: Receipts = serde_json::from_str(include_str!(
        "../../../../tests/fixtures/synthetic-v2-replay-receipts.json"
    ))
    .map_err(|_| V2ProbeError::FixtureUnavailable)?;
    if fixture.steps.len() != 19
        || fixture.final_revision != V2_FINAL_REVISION
        || fixture.plan.fixture_id != V2_FIXTURE_ID
        || fixture.plan.team_id != V2_TEAM_ID
        || fixture.plan.incarnation_id != V2_INCARNATION_ID
        || receipts.plan != fixture.plan
        || receipts.plan_sha256 != V2_PLAN_SHA256
    {
        return Err(V2ProbeError::FixtureUnavailable);
    }
    let expected = receipts
        .cases
        .iter()
        .find(|case| case.revision == V2_FINAL_REVISION && case.head_sha256 == V2_FINAL_HEAD)
        .ok_or(V2ProbeError::FixtureUnavailable)?;
    let genesis =
        Genesis::new(fixture.plan, V2_PLAN_SHA256).map_err(|_| V2ProbeError::FixtureUnavailable)?;
    let expected_head = ExpectedHeadV2 {
        revision: V2_FINAL_REVISION,
        head_sha256: V2_FINAL_HEAD.into(),
    };
    // Validate pinned receipt fixture independently before executing any
    // transition. Never derive expected scope or head from the actual reply.
    verify_receipt_json(&expected.receipt_json, &genesis, &expected_head)
        .map_err(|_| V2ProbeError::FixtureUnavailable)?;

    let parent = fs::canonicalize(directory.0.as_ref().expect("owned directory"))
        .map_err(|_| V2ProbeError::FixtureUnavailable)?;
    let profile_path = parent.join(PROFILE_BASENAME);
    let mut builder = DirBuilder::new();
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder
        .create(&profile_path)
        .map_err(|_| V2ProbeError::FixtureUnavailable)?;
    let profile = OwnedProfile::create(&profile_path, "native-v2-smoke", true)
        .map_err(|_| V2ProbeError::FixtureUnavailable)?;
    let mut writer = OwnedV2Writer::create(&profile, genesis.clone(), true)
        .map_err(|_| V2ProbeError::FixtureUnavailable)?;
    let mut accepted = BTreeMap::new();
    let mut revision = 0;
    for step in fixture.steps {
        let id = step.envelope.command_id.clone();
        match (step.status.as_str(), writer.apply(step.envelope.clone())) {
            ("applied", Ok(Outcome::Applied(event)))
                if event.revision == revision + 1 && event.envelope == step.envelope =>
            {
                revision = event.revision;
                if accepted.insert(id, event).is_some() {
                    return Err(V2ProbeError::ReplyLost);
                }
            }
            ("duplicate", Ok(Outcome::Duplicate { revision: prior }))
                if accepted.get(&id).is_some_and(|event| {
                    event.revision == prior && event.envelope == step.envelope
                }) => {}
            ("rejected", Err(AdapterError::Journal(StoreErrorV2::Domain(error))))
                if Some(error) == step.error => {}
            _ => return Err(V2ProbeError::ReplyLost),
        }
        if writer
            .inspect()
            .map_err(|_| V2ProbeError::ReplyLost)?
            .revision()
            != revision
        {
            return Err(V2ProbeError::ReplyLost);
        }
    }
    if revision != V2_FINAL_REVISION {
        return Err(V2ProbeError::ReplyLost);
    }
    let state = writer.inspect().map_err(|_| V2ProbeError::ReplyLost)?;
    if state.occupied_slots() != 0
        || fixture
            .final_states
            .iter()
            .any(|(task, expected)| state.task_state(task) != Some(expected))
    {
        return Err(V2ProbeError::ReplyLost);
    }
    // Close the writer. A fresh profile and team capability may reopen only
    // read-only, not reacquire an existing mutation path.
    drop(writer);
    drop(profile);
    let profile = OwnedProfile::open_read_only(&profile_path, "native-v2-smoke", true)
        .map_err(|_| V2ProbeError::ReplyLost)?;
    let reader = OwnedV2Reader::open(&profile, genesis.clone(), true)
        .map_err(|_| V2ProbeError::ReplyLost)?;
    let receipt = reader
        .inspect_receipt()
        .map_err(|_| V2ProbeError::ReplyLost)?;
    let serialized = serde_json::to_string(&receipt).map_err(|_| V2ProbeError::ReplyLost)?;
    if serialized.len() > MAX_V2_NATIVE_RECEIPT_BYTES
        || serialized != expected.receipt_json
        || verify_receipt_json(&serialized, &genesis, &expected_head).is_err()
    {
        return Err(V2ProbeError::ReplyLost);
    }
    Ok(serialized)
}

/// Strict smoke-only fixed V2 rehearsal. This helper requires host-side
/// edition/probe authorization and single-flight admission before invocation.
/// No user HOME, legacy data, file path, model or worker command is accessed.
pub fn run_command_v2_probe(frame: &[u8]) -> V2ProbeReply {
    let request = match decode_v2_probe(frame) {
        Ok(request) => request,
        Err(code) => return V2ProbeReply::Rejected { code },
    };
    #[cfg(not(unix))]
    {
        let _ = request;
        V2ProbeReply::Rejected {
            code: V2ProbeError::UnsupportedPlatform,
        }
    }
    #[cfg(unix)]
    {
        let directory = match OwnedDirectory::create() {
            Ok(dir) => dir,
            Err(_) => {
                return V2ProbeReply::Rejected {
                    code: V2ProbeError::FixtureUnavailable,
                }
            }
        };
        let result = run_v2_fixture(&directory);
        if directory.cleanup().is_err() {
            return V2ProbeReply::Rejected {
                code: V2ProbeError::CleanupFailed,
            };
        }
        match result {
            Ok(serialized) => V2ProbeReply::Reply {
                request_id: request.request_id,
                serialized,
            },
            Err(code) => V2ProbeReply::Rejected { code },
        }
    }
}

#[cfg(test)]
mod v2_probe_tests {
    use super::*;
    use serde_json::{json, Value};
    fn request() -> Value {
        json!({"schemaVersion":2,"kind":"synthetic-v2-command-rehearsal","requestId":"native-v2-q",
            "fixtureId":V2_FIXTURE_ID,"teamId":V2_TEAM_ID,"incarnationId":V2_INCARNATION_ID,"planSha256":V2_PLAN_SHA256})
    }
    fn run(value: &Value) -> V2ProbeReply {
        run_command_v2_probe(&serde_json::to_vec(value).unwrap())
    }

    #[cfg(unix)]
    #[test]
    fn real_owned_v2_commands_reopen_exact_shared_receipt() {
        let V2ProbeReply::Reply {
            request_id,
            serialized,
        } = run(&request())
        else {
            panic!("native V2 rehearsal did not return receipt")
        };
        assert_eq!(request_id, "native-v2-q");
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/synthetic-v2-replay-receipts.json"
        ))
        .unwrap();
        assert_eq!(
            serialized,
            fixture["cases"][2]["receiptJson"].as_str().unwrap()
        );
        let receipt: Value = serde_json::from_str(&serialized).unwrap();
        assert_eq!(receipt["revision"], V2_FINAL_REVISION);
        assert_eq!(receipt["headSha256"], V2_FINAL_HEAD);
        assert_eq!(receipt["events"].as_array().unwrap().len(), 9);
        assert_eq!(receipt["executionAuthorized"], false);
        assert_eq!(receipt["importAuthorized"], false);
        assert_eq!(
            run(&request()),
            V2ProbeReply::Reply {
                request_id,
                serialized
            }
        );
    }

    #[cfg(not(unix))]
    #[test]
    fn unsupported_platform_has_no_v2_store_fallback() {
        assert_eq!(
            run(&request()),
            V2ProbeReply::Rejected {
                code: V2ProbeError::UnsupportedPlatform
            }
        );
    }

    #[test]
    fn v1_scope_schema_extra_path_commands_and_duplicate_keys_reject() {
        for (key, bad) in [
            ("schemaVersion", json!(1)),
            ("kind", json!("command_rehearsal")),
            ("requestId", json!("bad / path")),
            ("path", json!("/forbidden")),
            ("commands", json!([])),
            ("plan", json!({})),
        ] {
            let mut value = request();
            value[key] = bad;
            assert_eq!(
                run(&value),
                V2ProbeReply::Rejected {
                    code: V2ProbeError::InvalidFrame
                }
            );
        }
        for key in ["fixtureId", "teamId", "incarnationId", "planSha256"] {
            let mut value = request();
            value[key] = json!("wrong");
            assert_eq!(
                run(&value),
                V2ProbeReply::Rejected {
                    code: V2ProbeError::ScopeMismatch
                }
            );
        }
        let duplicate = request()
            .to_string()
            .replace("\"teamId\":", "\"teamId\":\"other\",\"team\\u0049d\":");
        assert_eq!(
            run_command_v2_probe(duplicate.as_bytes()),
            V2ProbeReply::Rejected {
                code: V2ProbeError::InvalidFrame
            }
        );
        assert_eq!(
            run_command_v2_probe(&vec![b'x'; MAX_QUERY_BYTES + 1]),
            V2ProbeReply::Rejected {
                code: V2ProbeError::FrameTooLarge
            }
        );
    }
}
