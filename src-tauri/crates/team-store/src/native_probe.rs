//! Fixed synthetic owned-store IPC rehearsal. No application configuration,
//! real team lookup, mutation input, external worker or caller-provided path.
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
