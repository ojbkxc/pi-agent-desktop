//! Actual bounded Linux JSONL transport over inherited anonymous streams only.
//! Uses existing private journal owner, not another writer or provider runtime.
use crate::queue_custody::{Envelope as QueueEnvelope, QueueError, SyntheticQueueSession};
use crate::{journal::SyntheticSession, valid_id, Command, Envelope, Error, Scope};
use serde::{de::DeserializeOwned, Deserialize};
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    io, mem,
    time::{Duration, Instant},
};

const MAX_FRAME: usize = 8192;
const MAX_REPLY: usize = 16 * 1024;
const MAX_FRAMES: usize = 64;
// Queue-only explicit fixture supports larger owned projections, not live RPC.
const MAX_QUEUE_REPLY: usize = 64 * 1024;
const MAX_QUEUE_FRAMES: usize = 192;
const IO_TIMEOUT: Duration = Duration::from_secs(5);
fn fixed_scope(scope: &Scope) -> bool {
    scope.session_id == "fixture-session" && scope.incarnation_id == "fixture-incarnation"
}
fn fixture_id(id: &str) -> bool {
    valid_id(id) && id.starts_with("fixture-") && id.len() > 8
}
fn fixed_envelope(e: &Envelope) -> bool {
    fixed_scope(&e.scope)
        && fixture_id(&e.request_id)
        && fixture_id(&e.run_id)
        && fixture_id(&e.attempt_id)
        && match &e.command {
            // Only the private owned-provider fixture may commit its actual
            // native report. Client JSON cannot claim that evidence.
            Command::ObserveProviderStep { .. } => false,
            Command::ObserveHostStarted { evidence_id }
            | Command::ObserveUnknown { evidence_id }
            | Command::Settle { evidence_id, .. }
            | Command::Reconcile { evidence_id, .. } => fixture_id(evidence_id),
            _ => true,
        }
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request<T> {
    schema_version: u16,
    request_id: String,
    scope: Scope,
    command: T,
}
#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Operation {
    Open {},
    Apply { envelope: Envelope },
    Inspect {},
    Stop {},
    Resume { revision: u64, head_sha256: String },
    Shutdown {},
}

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum QueueOperation {
    Open {},
    Apply {
        envelope: QueueEnvelope,
    },
    Inspect {},
    Stop {},
    Resume {
        revision: u64,
        head_sha256: String,
        custody_sha256: String,
    },
    Shutdown {},
}

struct Pipe {
    fd: libc::c_int,
    old: libc::c_int,
    max_reply: usize,
}
impl Pipe {
    fn new(fd: libc::c_int, max_reply: usize) -> io::Result<Self> {
        let mut stat = mem::MaybeUninit::<libc::stat>::uninit();
        // SAFETY: live inherited descriptor and writable initialized result.
        if unsafe { libc::fstat(fd, stat.as_mut_ptr()) } != 0 {
            return Err(io::Error::last_os_error());
        }
        let kind = unsafe { stat.assume_init() }.st_mode & libc::S_IFMT;
        if !matches!(fd, libc::STDIN_FILENO | libc::STDOUT_FILENO)
            || kind != libc::S_IFIFO && (kind != libc::S_IFSOCK || !Self::unnamed_stream(fd))
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "anonymous streams only",
            ));
        }
        // SAFETY: inherited descriptor; restore original flags on Drop.
        let old = unsafe { libc::fcntl(fd, libc::F_GETFL) };
        if old < 0 || unsafe { libc::fcntl(fd, libc::F_SETFL, old | libc::O_NONBLOCK) } < 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(Self { fd, old, max_reply })
    }
    fn unnamed_stream(fd: libc::c_int) -> bool {
        let mut kind: libc::c_int = 0;
        let mut len = mem::size_of::<libc::c_int>() as libc::socklen_t;
        // SAFETY: live descriptor and valid sized option buffer.
        if unsafe {
            libc::getsockopt(
                fd,
                libc::SOL_SOCKET,
                libc::SO_TYPE,
                (&mut kind as *mut libc::c_int).cast(),
                &mut len,
            )
        } != 0
            || kind != libc::SOCK_STREAM
            || len as usize != mem::size_of::<libc::c_int>()
        {
            return false;
        }
        for peer in [false, true] {
            let mut address = mem::MaybeUninit::<libc::sockaddr_un>::zeroed();
            let mut len = mem::size_of::<libc::sockaddr_un>() as libc::socklen_t;
            // SAFETY: correctly sized address buffer. Peer query refuses listeners.
            let r = unsafe {
                if peer {
                    libc::getpeername(fd, address.as_mut_ptr().cast(), &mut len)
                } else {
                    libc::getsockname(fd, address.as_mut_ptr().cast(), &mut len)
                }
            };
            // Linux unnamed AF_UNIX endpoint has only family, no path or
            // abstract address bytes. Refuse named/network sockets.
            if r != 0
                || len as usize != mem::size_of::<libc::sa_family_t>()
                || unsafe { address.assume_init() }.sun_family != libc::AF_UNIX as libc::sa_family_t
            {
                return false;
            }
        }
        true
    }
    fn ready(&self, events: libc::c_short, deadline: Instant) -> Result<(), &'static str> {
        loop {
            let remaining = deadline
                .checked_duration_since(Instant::now())
                .ok_or("io_timeout")?;
            let mut p = libc::pollfd {
                fd: self.fd,
                events,
                revents: 0,
            };
            // SAFETY: one live initialized pollfd and bounded timeout.
            let n = unsafe {
                libc::poll(
                    &mut p,
                    1,
                    remaining.as_millis().max(1).min(i32::MAX as u128) as i32,
                )
            };
            if n == 0 {
                return Err("io_timeout");
            }
            if n < 0 {
                if io::Error::last_os_error().kind() == io::ErrorKind::Interrupted {
                    continue;
                }
                return Err("io_error");
            }
            if p.revents & libc::POLLNVAL != 0 {
                return Err("io_error");
            }
            return Ok(());
        }
    }
    fn read_frame(&self, buffer: &mut Vec<u8>) -> Result<Option<Vec<u8>>, &'static str> {
        let deadline = Instant::now() + IO_TIMEOUT;
        loop {
            if let Some(n) = buffer.iter().position(|b| *b == b'\n') {
                if n > MAX_FRAME {
                    return Err("frame_too_large");
                }
                let frame = buffer.drain(..=n).take(n).collect();
                return Ok(Some(frame));
            }
            if buffer.len() > MAX_FRAME {
                return Err("frame_too_large");
            }
            self.ready(libc::POLLIN, deadline)?;
            let mut chunk = [0u8; 1024];
            // SAFETY: writable fixed buffer, valid live descriptor.
            let n = unsafe { libc::read(self.fd, chunk.as_mut_ptr().cast(), chunk.len()) };
            if n == 0 {
                return if buffer.is_empty() {
                    Ok(None)
                } else {
                    Err("truncated_frame")
                };
            }
            if n < 0 {
                match io::Error::last_os_error().kind() {
                    io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted => continue,
                    _ => return Err("io_error"),
                }
            }
            buffer.extend_from_slice(&chunk[..n as usize]);
        }
    }
    fn send(
        &self,
        id: Option<&str>,
        phase: &str,
        status: &str,
        code: Option<&str>,
        data: Value,
    ) -> Result<(), &'static str> {
        let mut raw=serde_json::to_vec(&json!({"schemaVersion":1,"requestId":id,"phase":phase,"status":status,"code":code,"data":data}))
            .map_err(|_|"reply_invalid")?;
        if raw.len() > self.max_reply {
            return Err("reply_too_large");
        }
        raw.push(b'\n');
        let deadline = Instant::now() + IO_TIMEOUT;
        let mut pos = 0;
        while pos < raw.len() {
            self.ready(libc::POLLOUT, deadline)?;
            // SAFETY: readable remaining bytes and live descriptor.
            let n = unsafe { libc::write(self.fd, raw[pos..].as_ptr().cast(), raw.len() - pos) };
            if n == 0 {
                return Err("io_error");
            }
            if n < 0 {
                match io::Error::last_os_error().kind() {
                    io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted => continue,
                    _ => return Err("io_error"),
                }
            }
            pos += n as usize;
        }
        Ok(())
    }
}
impl Drop for Pipe {
    fn drop(&mut self) {
        // SAFETY: only restore flags on the inherited descriptor we changed.
        unsafe {
            libc::fcntl(self.fd, libc::F_SETFL, self.old);
        }
    }
}

fn dispatch(session: &mut SyntheticSession, request: Operation) -> (Result<Value, Error>, bool) {
    let result = match request {
        Operation::Open {} => session
            .open()
            .map(|projection| json!({"projection":projection})),
        Operation::Apply { envelope } => {
            if fixed_envelope(&envelope) {
                session
                    .apply(envelope)
                    .map(|(receipt, projection)| json!({"receipt":receipt,"projection":projection}))
            } else {
                Err(Error::WrongScope)
            }
        }
        Operation::Inspect {} => session
            .inspect()
            .map(|projection| json!({"projection":projection})),
        Operation::Stop {} => session
            .stop()
            .map(|projection| json!({"projection":projection})),
        Operation::Resume {
            revision,
            head_sha256,
        } => session
            .resume(revision, &head_sha256)
            .map(|projection| json!({"projection":projection})),
        Operation::Shutdown {} => {
            return (
                session
                    .shutdown()
                    .map(|_| json!({"temporaryStoreRemoved":true})),
                true,
            )
        }
    };
    (result, false)
}
struct Failure {
    code: String,
    unknown: bool,
}
impl Failure {
    fn run(error: Error) -> Self {
        Self {
            code: serde_json::to_value(error)
                .ok()
                .and_then(|v| v.as_str().map(str::to_owned))
                .unwrap_or_else(|| "outcome_unknown".into()),
            unknown: matches!(error, Error::OutcomeUnknown | Error::CleanupFailed),
        }
    }
    fn queue(error: QueueError) -> Self {
        Self {
            code: serde_json::to_value(error)
                .ok()
                .and_then(|v| v.as_str().map(str::to_owned))
                .unwrap_or_else(|| "unknown".into()),
            unknown: matches!(error, QueueError::Unknown),
        }
    }
}
trait FramedSession {
    type Operation: DeserializeOwned;
    fn phase(&self) -> &'static str;
    fn shutdown(&mut self) -> bool;
    fn dispatch(&mut self, operation: Self::Operation) -> (Result<Value, Failure>, bool);
}
impl FramedSession for SyntheticSession {
    type Operation = Operation;
    fn phase(&self) -> &'static str {
        self.phase()
    }
    fn shutdown(&mut self) -> bool {
        self.shutdown().is_ok()
    }
    fn dispatch(&mut self, operation: Operation) -> (Result<Value, Failure>, bool) {
        let (result, exit) = dispatch(self, operation);
        (result.map_err(Failure::run), exit)
    }
}
impl FramedSession for SyntheticQueueSession {
    type Operation = QueueOperation;
    fn phase(&self) -> &'static str {
        self.phase()
    }
    fn shutdown(&mut self) -> bool {
        self.shutdown().is_ok()
    }
    fn dispatch(&mut self, operation: QueueOperation) -> (Result<Value, Failure>, bool) {
        let mut exit = false;
        let result = match operation {
            QueueOperation::Open {} => self
                .open()
                .map(|projection| json!({"projection":projection})),
            QueueOperation::Apply { envelope } => self
                .apply(envelope)
                .map(|(receipt, projection)| json!({"receipt":receipt,"projection":projection})),
            QueueOperation::Inspect {} => self
                .inspect()
                .map(|projection| json!({"projection":projection})),
            QueueOperation::Stop {} => self
                .stop()
                .map(|projection| json!({"projection":projection})),
            QueueOperation::Resume {
                revision,
                head_sha256,
                custody_sha256,
            } => self
                .resume(revision, &head_sha256, &custody_sha256)
                .map(|projection| json!({"projection":projection})),
            QueueOperation::Shutdown {} => {
                exit = true;
                self.shutdown()
                    .map(|_| json!({"temporaryStoreRemoved":true}))
            }
        };
        (result.map_err(Failure::queue), exit)
    }
}
fn terminal(session: &mut impl FramedSession, out: &Pipe, code: &str) {
    let clean = session.shutdown();
    let _ = if clean {
        out.send(None, session.phase(), "rejected", Some(code), Value::Null)
    } else {
        out.send(
            None,
            session.phase(),
            "unknown",
            Some("cleanup_failed"),
            Value::Null,
        )
    };
}
pub(crate) fn run() -> i32 {
    run_frames(SyntheticSession::new(), MAX_FRAMES, MAX_REPLY)
}
pub(crate) fn run_queue() -> i32 {
    run_frames(
        SyntheticQueueSession::new(),
        MAX_QUEUE_FRAMES,
        MAX_QUEUE_REPLY,
    )
}
fn run_frames<S: FramedSession>(mut session: S, max_frames: usize, max_reply: usize) -> i32 {
    let Ok(input) = Pipe::new(libc::STDIN_FILENO, max_reply) else {
        return 2;
    };
    let Ok(output) = Pipe::new(libc::STDOUT_FILENO, max_reply) else {
        return 2;
    };
    let mut seen = HashSet::new();
    let mut buffer = Vec::new();
    for _ in 0..max_frames {
        let frame = match input.read_frame(&mut buffer) {
            Ok(Some(f)) => f,
            Ok(None) => {
                terminal(&mut session, &output, "eof_before_shutdown");
                return 1;
            }
            Err(code) => {
                terminal(&mut session, &output, code);
                return 1;
            }
        };
        let request: Request<S::Operation> = match serde_json::from_slice(&frame) {
            Ok(r) => r,
            Err(_) => {
                if output
                    .send(
                        None,
                        session.phase(),
                        "rejected",
                        Some("invalid_wire"),
                        Value::Null,
                    )
                    .is_err()
                {
                    return 1;
                }
                continue;
            }
        };
        if request.schema_version != 1 || !fixture_id(&request.request_id) {
            if output
                .send(
                    None,
                    session.phase(),
                    "rejected",
                    Some("invalid_frame"),
                    Value::Null,
                )
                .is_err()
            {
                return 1;
            }
            continue;
        }
        let id = &request.request_id;
        if !seen.insert(id.clone()) {
            if output
                .send(
                    Some(id),
                    session.phase(),
                    "rejected",
                    Some("duplicate_transport_id"),
                    Value::Null,
                )
                .is_err()
            {
                return 1;
            }
            continue;
        }
        if !fixed_scope(&request.scope) {
            if output
                .send(
                    Some(id),
                    session.phase(),
                    "rejected",
                    Some("wrong_scope"),
                    Value::Null,
                )
                .is_err()
            {
                return 1;
            }
            continue;
        }
        let (result, exit) = session.dispatch(request.command);
        let success = result.is_ok();
        let sent = match result {
            Ok(data) => output.send(Some(id), session.phase(), "reply", None, data),
            Err(error) => {
                let status = if error.unknown { "unknown" } else { "rejected" };
                output.send(
                    Some(id),
                    session.phase(),
                    status,
                    Some(&error.code),
                    Value::Null,
                )
            }
        };
        if sent.is_err() {
            return 1;
        }
        if exit {
            return if success { 0 } else { 1 };
        }
    }
    terminal(&mut session, &output, "frame_limit");
    1
}
