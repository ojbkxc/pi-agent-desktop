//! Scoped bounded request/reply boundary for the isolated read-only store.
//! This is a local in-process channel, never a socket, desktop IPC or writer.
use crate::{
    reader::{ensure_same, inspect, metadata, InspectError},
    Genesis, MAX_EVENTS,
};
use serde::{Deserialize, Serialize};
use std::{
    fmt,
    io::{self, Write},
    path::PathBuf,
    sync::{mpsc, Arc, Mutex},
    thread::{self, JoinHandle},
};
use team_domain::wire::TeamExecutionSnapshotV1;

/// One complete JSON query frame. No paths, commands or arbitrary selectors.
pub const MAX_QUERY_BYTES: usize = 4 * 1024;
/// One complete JSON response; oversized projections return an error instead
/// of truncating a projection into misleading partial evidence.
pub const MAX_RESPONSE_BYTES: usize = 1024 * 1024;
pub const MAX_QUEUE_QUERIES: usize = 16;
const VERSION: u16 = 1;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RequestFrame {
    schema_version: u16,
    request_id: String,
    team_id: String,
    incarnation_id: String,
    // Require the field even when null. Null = latest committed snapshot;
    // non-null = fail closed if the snapshot has not reached that revision.
    #[serde(deserialize_with = "nullable_revision")]
    minimum_revision: Option<u64>,
    kind: RequestKind,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "snake_case")]
enum RequestKind {
    Projection,
}

fn nullable_revision<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<u64>, D::Error> {
    Option::<u64>::deserialize(d)
}

fn valid_correlation(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':'))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QueryAdmissionError {
    InvalidFrame,
    FrameTooLarge,
    ScopeMismatch,
    Full,
    Closed,
}
impl fmt::Display for QueryAdmissionError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::InvalidFrame => "invalid_frame",
            Self::FrameTooLarge => "frame_too_large",
            Self::ScopeMismatch => "scope_mismatch",
            Self::Full => "full",
            Self::Closed => "closed",
        })
    }
}
impl std::error::Error for QueryAdmissionError {}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QueryStartError {
    InvalidCapacity,
    Read(InspectError),
    Unavailable,
}
impl fmt::Display for QueryStartError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidCapacity => f.write_str("invalid_capacity"),
            Self::Read(code) => write!(f, "{code}"),
            Self::Unavailable => f.write_str("unavailable"),
        }
    }
}
impl std::error::Error for QueryStartError {}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct QueryReplyLost;
impl fmt::Display for QueryReplyLost {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("query_reply_lost")
    }
}
impl std::error::Error for QueryReplyLost {}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct QueryShutdownError;
impl fmt::Display for QueryShutdownError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("query_service_owner_lost")
    }
}
impl std::error::Error for QueryShutdownError {}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SuccessFrame<'a> {
    schema_version: u16,
    request_id: &'a str,
    status: &'static str,
    projection: &'a TeamExecutionSnapshotV1,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ErrorFrame<'a> {
    schema_version: u16,
    request_id: &'a str,
    status: &'static str,
    error: ErrorCode,
}

#[derive(Serialize)]
#[serde(untagged)]
enum ErrorCode {
    Read(InspectError),
    Query(QueryError),
}

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
enum QueryError {
    MinimumRevisionNotReached,
    ResponseTooLarge,
    EncodingFailed,
}

/// Serialize directly to a bounded byte sink; never build an oversized JSON
/// string and then check its length. The separately bounded reader still
/// owns authoritative replay and projection allocation.
struct BoundedOutput {
    bytes: Vec<u8>,
    limit: usize,
    exceeded: bool,
}
impl Write for BoundedOutput {
    fn write(&mut self, input: &[u8]) -> io::Result<usize> {
        if input.len() > self.limit.saturating_sub(self.bytes.len()) {
            self.exceeded = true;
            return Err(io::Error::other("response_too_large"));
        }
        self.bytes.extend_from_slice(input);
        Ok(input.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn success_frame(request_id: &str, projection: &TeamExecutionSnapshotV1) -> Vec<u8> {
    let mut sink = BoundedOutput {
        bytes: Vec::new(),
        limit: MAX_RESPONSE_BYTES,
        exceeded: false,
    };
    match serde_json::to_writer(
        &mut sink,
        &SuccessFrame {
            schema_version: VERSION,
            request_id,
            status: "ok",
            projection,
        },
    ) {
        Ok(()) => sink.bytes,
        Err(_) => error_frame(
            request_id,
            ErrorCode::Query(if sink.exceeded {
                QueryError::ResponseTooLarge
            } else {
                QueryError::EncodingFailed
            }),
        ),
    }
}

fn error_frame(request_id: &str, error: ErrorCode) -> Vec<u8> {
    // Only a validated ≤64 ASCII byte correlation ID, static status and
    // enumerated code. Serialization into Vec cannot fail for these fields.
    serde_json::to_vec(&ErrorFrame {
        schema_version: VERSION,
        request_id,
        status: "error",
        error,
    })
    .expect("fixed query error frame is serializable")
}

fn execute(
    path: &std::path::Path,
    genesis: &Genesis,
    original: &std::fs::Metadata,
    query: &RequestFrame,
) -> Vec<u8> {
    if let Err(code) = ensure_same(path, original) {
        return error_frame(&query.request_id, ErrorCode::Read(code));
    }
    match query.kind {
        RequestKind::Projection => {}
    }
    let result = inspect(path, genesis);
    if let Err(code) = ensure_same(path, original) {
        return error_frame(&query.request_id, ErrorCode::Read(code));
    }
    match result {
        Ok(projection)
            if query.minimum_revision.is_some_and(|minimum| {
                projection
                    .revision
                    .is_none_or(|revision| revision < minimum)
            }) =>
        {
            error_frame(
                &query.request_id,
                ErrorCode::Query(QueryError::MinimumRevisionNotReached),
            )
        }
        Ok(projection) => success_frame(&query.request_id, &projection),
        Err(code) => error_frame(&query.request_id, ErrorCode::Read(code)),
    }
}

struct Request {
    frame: RequestFrame,
    reply: mpsc::SyncSender<Vec<u8>>,
}
type Admission = Arc<Mutex<Option<mpsc::SyncSender<Request>>>>;

/// A scoped capability: clones can request only projections of the single
/// pre-bound team/incarnation. The path and capacity never enter wire frames.
#[derive(Clone)]
pub struct QueryClient {
    genesis: Arc<Genesis>,
    admission: Admission,
}

#[derive(Debug)]
pub struct PendingQuery {
    reply: mpsc::Receiver<Vec<u8>>,
}
impl PendingQuery {
    /// Exactly one complete response frame; lost reply is explicit, not an
    /// empty snapshot or success. Dropping the handle abandons only the reply.
    pub fn wait(self) -> Result<Vec<u8>, QueryReplyLost> {
        self.reply.recv().map_err(|_| QueryReplyLost)
    }
}

impl QueryClient {
    /// Try to admit a complete frame without waiting for queue capacity. An
    /// admission error is not a query response and exposes no persistence data.
    /// Correlation IDs are per request, not a mutation/deduplication namespace.
    pub fn try_query(&self, frame: &[u8]) -> Result<PendingQuery, QueryAdmissionError> {
        if frame.len() > MAX_QUERY_BYTES {
            return Err(QueryAdmissionError::FrameTooLarge);
        }
        let frame: RequestFrame =
            serde_json::from_slice(frame).map_err(|_| QueryAdmissionError::InvalidFrame)?;
        if frame.schema_version != VERSION
            || !valid_correlation(&frame.request_id)
            || frame
                .minimum_revision
                .is_some_and(|v| v > MAX_EVENTS as u64)
        {
            return Err(QueryAdmissionError::InvalidFrame);
        }
        if frame.team_id != self.genesis.team_id
            || frame.incarnation_id != self.genesis.incarnation_id
        {
            return Err(QueryAdmissionError::ScopeMismatch);
        }
        let admission = self
            .admission
            .lock()
            .map_err(|_| QueryAdmissionError::Closed)?;
        let sender = admission.as_ref().ok_or(QueryAdmissionError::Closed)?;
        let (reply, receiver) = mpsc::sync_channel(1);
        match sender.try_send(Request { frame, reply }) {
            Ok(()) => Ok(PendingQuery { reply: receiver }),
            Err(mpsc::TrySendError::Full(_)) => Err(QueryAdmissionError::Full),
            Err(mpsc::TrySendError::Disconnected(_)) => Err(QueryAdmissionError::Closed),
        }
    }
}

/// A trusted local caller binds one existing owned store, never an arbitrary
/// frame-supplied path. Read-only query owner is separate from writer actor:
/// it takes consistent SQLite snapshots and never enqueues commands.
pub struct QueryService {
    client: QueryClient,
    owner: Option<JoinHandle<()>>,
}

impl QueryService {
    pub fn bind(
        path: PathBuf,
        genesis: Genesis,
        queue_capacity: usize,
    ) -> Result<Self, QueryStartError> {
        if !(1..=MAX_QUEUE_QUERIES).contains(&queue_capacity) {
            return Err(QueryStartError::InvalidCapacity);
        }
        // Fail closed before issuing a capability; no implicit create/recovery.
        let original = metadata(&path).map_err(QueryStartError::Read)?;
        inspect(&path, &genesis).map_err(QueryStartError::Read)?;
        ensure_same(&path, &original).map_err(QueryStartError::Read)?;
        let genesis = Arc::new(genesis);
        let bound_genesis = genesis.clone();
        let (sender, receiver) = mpsc::sync_channel::<Request>(queue_capacity);
        let owner = thread::Builder::new()
            .name("team-store-query".into())
            .spawn(move || {
                for request in receiver {
                    let result = execute(&path, &bound_genesis, &original, &request.frame);
                    let _ = request.reply.send(result);
                }
            })
            .map_err(|_| QueryStartError::Unavailable)?;
        Ok(Self {
            client: QueryClient {
                genesis,
                admission: Arc::new(Mutex::new(Some(sender))),
            },
            owner: Some(owner),
        })
    }

    pub fn client(&self) -> QueryClient {
        self.client.clone()
    }

    /// Close admission for every clone, drain admitted read requests, join.
    /// No automatic retry, persistence change or writer shutdown.
    pub fn shutdown(mut self) -> Result<(), QueryShutdownError> {
        self.close_and_join()
    }
    fn close_and_join(&mut self) -> Result<(), QueryShutdownError> {
        let mut admission = self
            .client
            .admission
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        admission.take();
        drop(admission);
        if let Some(owner) = self.owner.take() {
            owner.join().map_err(|_| QueryShutdownError)?;
        }
        Ok(())
    }
}
impl Drop for QueryService {
    fn drop(&mut self) {
        let _ = self.close_and_join();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bounded_output_never_returns_partial_projection() {
        let mut sink = BoundedOutput {
            bytes: Vec::new(),
            limit: 3,
            exceeded: false,
        };
        sink.write_all(b"abc").unwrap();
        assert!(sink.write_all(b"d").is_err());
        assert!(sink.exceeded);
        assert_eq!(sink.bytes, b"abc");
    }

    #[test]
    fn oversized_projection_returns_only_bounded_structured_error() {
        use team_domain::wire::{
            AcceptanceState, ActivityState, DeliveryState, HostState, WorkerProjectionV1,
        };
        let workers = (0..2000)
            .map(|index| WorkerProjectionV1 {
                worker_id: format!("{index}-{}", "w".repeat(240)),
                task_id: Some(format!("{index}-{}", "t".repeat(240))),
                assignment_id: Some(format!("{index}-{}", "a".repeat(240))),
                attempt_id: Some(format!("{index}-{}", "x".repeat(240))),
                delivery: DeliveryState::Pending,
                host: HostState::Unknown,
                activity: ActivityState::Unknown,
                result_id: None,
                acceptance: AcceptanceState::Unknown,
                reviewer_id: None,
            })
            .collect();
        let projection = TeamExecutionSnapshotV1 {
            schema_version: VERSION,
            team_id: "team".into(),
            incarnation_id: Some("incarnation".into()),
            revision: Some(4000),
            workers,
        };
        projection.validate().unwrap();
        let response = success_frame("oversize", &projection);
        assert!(response.len() < 256);
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&response).unwrap(),
            serde_json::json!({"schemaVersion":1,"requestId":"oversize","status":"error","error":"response_too_large"})
        );
    }

    #[test]
    fn lost_reply_is_not_a_snapshot() {
        let (sender, reply) = mpsc::sync_channel(1);
        drop(sender);
        assert_eq!(PendingQuery { reply }.wait(), Err(QueryReplyLost));
    }
}
