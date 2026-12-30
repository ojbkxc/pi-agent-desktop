//! Development-only fixture-owned HTTP/1.1 transport. Hyper owns HTTP
//! framing; no public URL/endpoint selection, proxy, DNS, credentials, TLS
//! bypass, redirect, retry, pooling or connection reuse exists here.
use crate::provider_stream::{ChatCompletionStream, Delta, Step, StreamError, MAX_STREAM_BYTES};
use http_body_util::{BodyExt, Full};
use hyper::{
    body::Bytes,
    client::conn::http1,
    header::{self, HeaderMap},
    Request, Version,
};
use hyper_util::rt::TokioIo;
use serde::Serialize;
use std::{
    future::{poll_fn, Future},
    net::{Ipv4Addr, SocketAddr, TcpListener},
    task::Poll,
    time::Duration,
};
use tokio::{
    net::TcpStream,
    sync::watch,
    task::JoinHandle,
    time::{sleep_until, Instant},
};

const PATH: &str = "/v1/chat/completions";
const REQUEST: &str = r#"{"model":"fixture-model","messages":[{"role":"user","content":"fixture prompt"}],"stream":true,"stream_options":{"include_usage":true}}"#;

#[derive(Clone, Copy)]
struct Limits {
    connect: Duration,
    headers: Duration,
    idle: Duration,
    total: Duration,
}
impl Limits {
    const FIXTURE: Self = Self {
        connect: Duration::from_secs(1),
        headers: Duration::from_secs(2),
        idle: Duration::from_secs(1),
        total: Duration::from_secs(5),
    };
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Issue {
    CancelledLocally,
    Connect,
    Handshake,
    ConnectTimeout,
    HeaderTimeout,
    IdleTimeout,
    OverallTimeout,
    RequestTransport,
    UnexpectedStatus,
    RedirectRefused,
    InvalidResponseHeaders,
    BodyTransport,
    TrailersUnsupported,
}
/// An HTTP status is evidence of what was received, never proof of no
/// upstream work/charge. Step termination is not agent/run settlement.
#[derive(Debug, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
enum Report {
    NotDispatched {
        issue: Issue,
    },
    NoAcceptedResponse {
        issue: Issue,
        status: Option<u16>,
    },
    Response {
        step: Step,
        transport_issue: Option<Issue>,
    },
}

#[derive(Clone, Copy)]
enum WaitError {
    Cancelled,
    PhaseTimeout,
    OverallTimeout,
}
impl WaitError {
    fn issue(self, phase: Issue) -> Issue {
        match self {
            Self::Cancelled => Issue::CancelledLocally,
            Self::PhaseTimeout => phase,
            Self::OverallTimeout => Issue::OverallTimeout,
        }
    }
}

/// Single future, no retry. Cancellation and deadline win a simultaneous
/// readiness race conservatively; once sending begins, outcome is unknown.
async fn bounded<F: Future>(
    future: F,
    cancel: &mut watch::Receiver<bool>,
    overall: Instant,
    phase: Duration,
) -> Result<F::Output, WaitError> {
    if *cancel.borrow() {
        return Err(WaitError::Cancelled);
    }
    let phase_deadline = Instant::now() + phase;
    let deadline = overall.min(phase_deadline);
    let mut future = std::pin::pin!(future);
    let mut timeout = std::pin::pin!(sleep_until(deadline));
    // Sender never sends false after construction; disconnect is fail-closed.
    let mut changed = std::pin::pin!(cancel.changed());
    poll_fn(|cx| {
        if changed.as_mut().poll(cx).is_ready() {
            return Poll::Ready(Err(WaitError::Cancelled));
        }
        if timeout.as_mut().poll(cx).is_ready() {
            return Poll::Ready(Err(if overall <= phase_deadline {
                WaitError::OverallTimeout
            } else {
                WaitError::PhaseTimeout
            }));
        }
        future.as_mut().poll(cx).map(Ok)
    })
    .await
}

struct Driver(JoinHandle<Result<(), hyper::Error>>);
impl Drop for Driver {
    fn drop(&mut self) {
        self.0.abort();
    }
}
impl Driver {
    async fn close(mut self) {
        self.0.abort();
        let _ = (&mut self.0).await;
    }
}

/// Capability bound to the listener created by the fixture runner, never
/// constructed from a deserialized client address.
struct FixtureEndpoint(SocketAddr);
impl FixtureEndpoint {
    fn bind() -> std::io::Result<(Self, TcpListener)> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        let address = listener.local_addr()?;
        debug_assert_eq!(address.ip(), Ipv4Addr::LOCALHOST);
        Ok((Self(address), listener))
    }
}
fn single_header<'a>(
    headers: &'a HeaderMap,
    name: header::HeaderName,
) -> Result<Option<&'a str>, Issue> {
    let values = headers.get_all(name);
    let mut iter = values.iter();
    let value = iter
        .next()
        .map(|v| v.to_str())
        .transpose()
        .map_err(|_| Issue::InvalidResponseHeaders)?;
    if iter.next().is_some() {
        return Err(Issue::InvalidResponseHeaders);
    }
    Ok(value)
}
fn accept_headers(headers: &HeaderMap) -> Result<(), Issue> {
    let content_type =
        single_header(headers, header::CONTENT_TYPE)?.ok_or(Issue::InvalidResponseHeaders)?;
    let mut parts = content_type.split(';').map(str::trim);
    if !parts
        .next()
        .is_some_and(|s| s.eq_ignore_ascii_case("text/event-stream"))
    {
        return Err(Issue::InvalidResponseHeaders);
    }
    if let Some(param) = parts.next() {
        let Some((key, value)) = param.split_once('=') else {
            return Err(Issue::InvalidResponseHeaders);
        };
        if !key.trim().eq_ignore_ascii_case("charset")
            || !value.trim().eq_ignore_ascii_case("utf-8")
            || parts.next().is_some()
        {
            return Err(Issue::InvalidResponseHeaders);
        }
    }
    if single_header(headers, header::CONTENT_ENCODING)?
        .is_some_and(|v| !v.eq_ignore_ascii_case("identity"))
    {
        return Err(Issue::InvalidResponseHeaders);
    }
    // A close-delimited body cannot prove that the HTTP response was
    // intact on EOF. Require one explicit Hyper-decoded framing mechanism.
    let length = single_header(headers, header::CONTENT_LENGTH)?;
    let transfer = single_header(headers, header::TRANSFER_ENCODING)?;
    match (length, transfer) {
        (Some(length), None)
            if !length.is_empty()
                && length.bytes().all(|b| b.is_ascii_digit())
                && length
                    .parse::<u64>()
                    .is_ok_and(|n| n <= MAX_STREAM_BYTES as u64) => {}
        (None, Some(transfer)) if transfer.eq_ignore_ascii_case("chunked") => {}
        _ => return Err(Issue::InvalidResponseHeaders),
    }
    if headers.contains_key(header::TRAILER) || headers.contains_key(header::UPGRADE) {
        return Err(Issue::InvalidResponseHeaders);
    }
    Ok(())
}

/// Cooperative parsing/delivery boundary. The watch sender may disconnect,
/// which is also fail-closed. No local check asserts a remote request stopped.
fn decode_control(
    cancel: &watch::Receiver<bool>,
    overall: Instant,
    issue: &mut Option<Issue>,
) -> Result<(), StreamError> {
    if *cancel.borrow() || cancel.has_changed().is_err() {
        *issue = Some(Issue::CancelledLocally);
        return Err(StreamError::CancelledLocally);
    }
    if Instant::now() >= overall {
        *issue = Some(Issue::OverallTimeout);
        return Err(StreamError::Transport);
    }
    Ok(())
}
async fn send_fixture(
    endpoint: FixtureEndpoint,
    mut cancel: watch::Receiver<bool>,
    limits: Limits,
    mut emit: impl FnMut(Delta),
) -> Report {
    let overall = Instant::now() + limits.total;
    let no_dispatch = |issue| Report::NotDispatched { issue };
    let no_response = |issue, status| Report::NoAcceptedResponse { issue, status };
    if *cancel.borrow() {
        return no_dispatch(Issue::CancelledLocally);
    }
    let stream = match bounded(
        TcpStream::connect(endpoint.0),
        &mut cancel,
        overall,
        limits.connect,
    )
    .await
    {
        Ok(Ok(stream)) => stream,
        Ok(Err(_)) => return no_dispatch(Issue::Connect),
        Err(error) => return no_dispatch(error.issue(Issue::ConnectTimeout)),
    };
    if stream.peer_addr().ok() != Some(endpoint.0) || !endpoint.0.ip().is_loopback() {
        return no_dispatch(Issue::Connect);
    }
    let mut builder = http1::Builder::new();
    builder.max_headers(64).max_buf_size(32 * 1024);
    let (mut sender, connection) = match bounded(
        builder.handshake::<_, Full<Bytes>>(TokioIo::new(stream)),
        &mut cancel,
        overall,
        limits.headers,
    )
    .await
    {
        Ok(Ok(pair)) => pair,
        Ok(Err(_)) => return no_dispatch(Issue::Handshake),
        Err(error) => return no_dispatch(error.issue(Issue::HeaderTimeout)),
    };
    let driver = Driver(tokio::spawn(connection));
    let request = Request::builder()
        .method("POST")
        .uri(PATH)
        .version(Version::HTTP_11)
        .header(header::HOST, endpoint.0.to_string())
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::ACCEPT, "text/event-stream")
        .header(header::ACCEPT_ENCODING, "identity")
        .header(header::CONNECTION, "close")
        .body(Full::new(Bytes::from_static(REQUEST.as_bytes())))
        .expect("constant fixture request");
    let report = async {
        if *cancel.borrow() {
            return no_dispatch(Issue::CancelledLocally);
        }
        // From send_request onward no claim that this POST did not execute.
        let response = match bounded(
            sender.send_request(request),
            &mut cancel,
            overall,
            limits.headers,
        )
        .await
        {
            Ok(Ok(response)) => response,
            Ok(Err(_)) => return no_response(Issue::RequestTransport, None),
            Err(error) => return no_response(error.issue(Issue::HeaderTimeout), None),
        };
        let status = response.status();
        if status.is_redirection() {
            return no_response(Issue::RedirectRefused, Some(status.as_u16()));
        }
        if status.as_u16() != 200 {
            return no_response(Issue::UnexpectedStatus, Some(status.as_u16()));
        }
        if response.version() != Version::HTTP_11 {
            return no_response(Issue::InvalidResponseHeaders, Some(200));
        }
        if let Err(issue) = accept_headers(response.headers()) {
            return no_response(issue, Some(200));
        }
        let mut body = response.into_body();
        let mut decoder = ChatCompletionStream::new();
        let mut transport_issue = None;
        loop {
            match bounded(body.frame(), &mut cancel, overall, limits.idle).await {
                Ok(Some(Ok(frame))) => match frame.into_data() {
                    Ok(bytes) => {
                        if !decoder.push_checked(&bytes, &mut emit, &mut || {
                            decode_control(&cancel, overall, &mut transport_issue)
                        }) {
                            break;
                        }
                    }
                    Err(_) => {
                        decoder.transport_failed();
                        transport_issue = Some(Issue::TrailersUnsupported);
                        break;
                    }
                },
                Ok(None) => break,
                Ok(Some(Err(_))) => {
                    decoder.transport_failed();
                    transport_issue = Some(Issue::BodyTransport);
                    break;
                }
                Err(error) => {
                    let issue = error.issue(Issue::IdleTimeout);
                    if matches!(issue, Issue::CancelledLocally) {
                        decoder.cancel();
                    } else {
                        decoder.transport_failed();
                    }
                    transport_issue = Some(issue);
                    break;
                }
            }
        }
        Report::Response {
            step: decoder.finish_clean_eof_checked(&mut emit, &mut || {
                decode_control(&cancel, overall, &mut transport_issue)
            }),
            transport_issue,
        }
    }
    .await;
    drop(sender);
    driver.close().await;
    report
}

// Fixed synthetic peer only. Raw wire responses exercise Hyper's real framing,
// including malformed/truncated HTTP in tests; this is not a general server.
use std::{
    io::{Read, Write},
    net::TcpStream as StdTcpStream,
    thread,
    time::Instant as StdInstant,
};
const FIXTURE_SSE: &[u8] = include_bytes!("../tests/fixtures/provider-step-v1.sse");

fn accept_request(listener: &TcpListener) -> std::io::Result<StdTcpStream> {
    listener.set_nonblocking(true)?;
    let deadline = StdInstant::now() + Duration::from_secs(2);
    let mut stream = loop {
        match listener.accept() {
            Ok((stream, address)) if address.ip().is_loopback() => break stream,
            Ok(_) => return Err(std::io::Error::other("fixture peer")),
            Err(error)
                if error.kind() == std::io::ErrorKind::WouldBlock
                    && StdInstant::now() < deadline =>
            {
                thread::sleep(Duration::from_millis(2));
            }
            Err(error) => return Err(error),
        }
    };
    stream.set_read_timeout(Some(Duration::from_secs(1)))?;
    stream.set_write_timeout(Some(Duration::from_secs(1)))?;
    let mut request = Vec::new();
    let header_end = loop {
        if StdInstant::now() >= deadline || request.len() > 8192 {
            return Err(std::io::Error::other("fixture limit"));
        }
        let mut bytes = [0; 512];
        let n = stream.read(&mut bytes)?;
        if n == 0 {
            return Err(std::io::Error::other("fixture eof"));
        }
        request.extend_from_slice(&bytes[..n]);
        if let Some(index) = request.windows(4).position(|w| w == b"\r\n\r\n") {
            break index + 4;
        }
    };
    let headers = std::str::from_utf8(&request[..header_end]).map_err(std::io::Error::other)?;
    let mut lines = headers.split("\r\n");
    if lines.next() != Some("POST /v1/chat/completions HTTP/1.1") {
        return Err(std::io::Error::other("fixture method"));
    }
    let mut host = false;
    let mut length = false;
    let mut accept = false;
    let mut media = false;
    let mut encoding = false;
    let mut connection = false;
    for line in lines.filter(|s| !s.is_empty()) {
        let (name, value) = line
            .split_once(':')
            .ok_or_else(|| std::io::Error::other("fixture header"))?;
        let value = value.trim();
        match name.to_ascii_lowercase().as_str() {
            "host" if !host && value == listener.local_addr()?.to_string() => host = true,
            "content-length" if !length && value == REQUEST.len().to_string() => length = true,
            "accept" if !accept && value == "text/event-stream" => accept = true,
            "content-type" if !media && value == "application/json" => media = true,
            "accept-encoding" if !encoding && value == "identity" => encoding = true,
            "connection" if !connection && value == "close" => connection = true,
            // Explicitly reject Authorization, Cookie, proxy and unknown headers.
            _ => return Err(std::io::Error::other("fixture header mismatch")),
        }
    }
    if !(host && length && accept && media && encoding && connection) {
        return Err(std::io::Error::other("fixture request incomplete"));
    }
    while request.len() < header_end + REQUEST.len() {
        if StdInstant::now() >= deadline {
            return Err(std::io::Error::other("fixture limit"));
        }
        let mut bytes = [0; 512];
        let n = stream.read(&mut bytes)?;
        if n == 0 {
            return Err(std::io::Error::other("fixture eof"));
        }
        request.extend_from_slice(&bytes[..n]);
    }
    if &request[header_end..] != REQUEST.as_bytes() {
        return Err(std::io::Error::other("fixture body mismatch"));
    }
    Ok(stream)
}
fn write_chunked_header(stream: &mut StdTcpStream) -> std::io::Result<()> {
    stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n")
}
fn write_chunk(stream: &mut StdTcpStream, bytes: &[u8]) -> std::io::Result<()> {
    write!(stream, "{:x}\r\n", bytes.len())?;
    stream.write_all(bytes)?;
    stream.write_all(b"\r\n")
}
fn serve_success(mut stream: StdTcpStream) -> std::io::Result<()> {
    write_chunked_header(&mut stream)?;
    // Deliberately split UTF-8 and SSE fields over real HTTP chunks.
    for bytes in FIXTURE_SSE.chunks(7) {
        write_chunk(&mut stream, bytes)?;
    }
    stream.write_all(b"0\r\n\r\n")
}
fn runtime() -> std::io::Result<tokio::runtime::Runtime> {
    tokio::runtime::Builder::new_current_thread()
        .enable_io()
        .enable_time()
        .build()
}

/// Actual fixed synthetic loopback POST, native HTTP/SSE decoding and receipt.
/// This is the feature's only public entry: no client URL/path/token or real
/// content accepted. The same-UID loopback process is not a security sandbox,
/// and no customer information or credentials are sent.
pub fn run_synthetic_provider_http() -> Result<serde_json::Value, &'static str> {
    let rt = runtime().map_err(|_| "runtime_unavailable")?;
    let (endpoint, listener) = FixtureEndpoint::bind().map_err(|_| "fixture_bind_failed")?;
    let peer = thread::spawn(move || serve_success(accept_request(&listener)?));
    let (_tx, rx) = watch::channel(false);
    let mut events = Vec::new();
    let report = rt.block_on(send_fixture(endpoint, rx, Limits::FIXTURE, |e| {
        events.push(e)
    }));
    peer.join()
        .map_err(|_| "fixture_peer_failed")?
        .map_err(|_| "fixture_peer_failed")?;
    use crate::provider_stream::{FinishReason, Termination};
    if !matches!(
        report,
        Report::Response {
            step: Step {
                termination: Termination::ProviderFinish {
                    reason: FinishReason::ToolUse
                },
                ..
            },
            transport_issue: None
        }
    ) {
        return Err("fixture_inconclusive");
    }
    Ok(
        serde_json::json!({"schemaVersion":1,"response":report,"events":events,"executionAuthorized":false}),
    )
}

// Only the Linux fixed private runner can commit an actual provider receipt.
// No transport operation accepts a caller-supplied ProviderStepEvidence.
#[cfg(target_os = "linux")]
mod owned_run {
    use super::*;
    use crate::provider_stream::{Content, FinishReason, Termination};
    use crate::{
        canonical, hash, journal::SyntheticSession, Command, Envelope, Error, Phase, Projection,
        ProviderStepDisposition, ProviderStepEvidence, Receipt, Scope,
    };

    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Checkpoint<'a> {
        revision: u64,
        head_sha256: &'a str,
    }
    impl<'a> From<&'a Projection> for Checkpoint<'a> {
        fn from(p: &'a Projection) -> Self {
            Self {
                revision: p.revision,
                head_sha256: &p.head_sha256,
            }
        }
    }
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct ActualProviderReceipt<'a> {
        schema_version: u16,
        scope: &'a Scope,
        run_id: &'a str,
        attempt_id: &'a str,
        request_sha256: &'a str,
        admitted: Checkpoint<'a>,
        host_started: Checkpoint<'a>,
        cancel_requested: Option<Checkpoint<'a>>,
        response: &'a Report,
        events: &'a [Delta],
    }
    fn envelope(
        p: &Projection,
        run: &str,
        attempt: &str,
        request_id: &str,
        command: Command,
    ) -> Envelope {
        Envelope {
            schema_version: 1,
            scope: p.scope.clone(),
            request_id: request_id.into(),
            expected_revision: p.revision,
            run_id: run.into(),
            attempt_id: attempt.into(),
            command,
        }
    }
    fn commit(session: &mut SyntheticSession, e: Envelope) -> Result<Projection, &'static str> {
        let revision = e.expected_revision + 1;
        let (receipt, p) = session.apply(e).map_err(|_| "owned_run_commit_unknown")?;
        if receipt != (Receipt::Applied { revision })
            || p.revision != revision
            || p.execution_authorized
        {
            return Err("owned_run_commit_unverified");
        }
        Ok(p)
    }
    fn serve_cancelled(mut stream: StdTcpStream) -> std::io::Result<()> {
        // Real partial HTTP transport. The complete buffered SSE bytes are
        // deliberately available in one local write, but the consumer
        // cancels on first delta. No terminal chunk is sent.
        let mut wire=b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n".to_vec();
        write!(&mut wire, "{:x}\r\n", FIXTURE_SSE.len())?;
        wire.extend_from_slice(FIXTURE_SSE);
        wire.extend_from_slice(b"\r\n");
        stream.write_all(&wire)?;
        // Actual peer observes local socket teardown, not remote cancellation.
        let mut byte = [0u8; 1];
        match stream.read(&mut byte) {
            Ok(0) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::ConnectionReset => Ok(()),
            Err(e) => Err(e),
            Ok(_) => Err(std::io::Error::other("unexpected second request")),
        }
    }
    fn run_case(cancelled: bool) -> Result<serde_json::Value, &'static str> {
        let case = if cancelled {
            "cancelled_partial"
        } else {
            "finished_tool_use"
        };
        let run = format!("fixture-provider-run-{case}");
        let attempt = format!("fixture-provider-attempt-{case}");
        let request_sha = hash(
            b"pi-independent-owned-provider-request-v1\0",
            &[REQUEST.as_bytes()],
        );
        let mut session = SyntheticSession::new();
        let initial = session.open().map_err(|_| "owned_run_open_failed")?;
        let admitted = commit(
            &mut session,
            envelope(
                &initial,
                &run,
                &attempt,
                "fixture-provider-admit",
                Command::Admit {
                    input_sha256: request_sha.clone(),
                },
            ),
        )?;
        // Native runner is ready; host start is not provider execution or
        // proof a POST was dispatched. Durable admission precedes network.
        let rt = runtime().map_err(|_| "runtime_unavailable")?;
        let (endpoint, listener) = FixtureEndpoint::bind().map_err(|_| "fixture_bind_failed")?;
        let host_started = commit(
            &mut session,
            envelope(
                &admitted,
                &run,
                &attempt,
                "fixture-provider-host",
                Command::ObserveHostStarted {
                    evidence_id: "fixture-native-host-start".into(),
                },
            ),
        )?;
        let peer = thread::spawn(move || {
            let stream = accept_request(&listener)?;
            if cancelled {
                serve_cancelled(stream)
            } else {
                serve_success(stream)
            }
        });
        let (tx, rx) = watch::channel(false);
        let mut events = Vec::new();
        let mut cancellation = None;
        let mut callback_failed = false;
        let report = rt.block_on(send_fixture(endpoint, rx, Limits::FIXTURE, |event| {
            let first_delta =
                matches!(event, Delta::ThinkingDelta { .. } | Delta::TextDelta { .. });
            events.push(event);
            if cancelled && first_delta && cancellation.is_none() && !callback_failed {
                // Persist actual cancellation intent before signalling the
                // local HTTP decoder. Failed/ambiguous commit remains unknown;
                // abort local I/O anyway and never fabricate a valid receipt.
                match commit(
                    &mut session,
                    envelope(
                        &host_started,
                        &run,
                        &attempt,
                        "fixture-provider-cancel",
                        Command::RequestCancel {},
                    ),
                ) {
                    Ok(p) => cancellation = Some(p),
                    Err(_) => callback_failed = true,
                }
                if tx.send(true).is_err() {
                    callback_failed = true;
                }
            }
        }));
        peer.join()
            .map_err(|_| "fixture_peer_failed")?
            .map_err(|_| "fixture_peer_failed")?;
        if callback_failed || events.len() > 128 {
            return Err("owned_run_callback_unverified");
        }
        let disposition = match &report {
            Report::Response {
                step:
                    Step {
                        termination: Termination::ProviderFinish { reason },
                        ..
                    },
                transport_issue: None,
            } => ProviderStepDisposition::Finished { reason: *reason },
            Report::Response {
                step:
                    Step {
                        termination: Termination::ProviderError,
                        ..
                    },
                ..
            } => ProviderStepDisposition::ProviderError,
            Report::Response { .. } => ProviderStepDisposition::Unknown,
            Report::NotDispatched { .. } => ProviderStepDisposition::NotDispatched,
            Report::NoAcceptedResponse { .. } => ProviderStepDisposition::NoAcceptedResponse,
        };
        if cancelled {
            if cancellation.is_none()
                || !matches!(&report,Report::Response{
                step:Step{termination:Termination::Unknown{error:StreamError::CancelledLocally},content,..},
                transport_issue:Some(Issue::CancelledLocally)
            } if content==&vec![Content::Thinking{thinking:"思考。".into()}])
                || events
                    != vec![
                        Delta::Start,
                        Delta::ThinkingStart { content_index: 0 },
                        Delta::ThinkingDelta {
                            content_index: 0,
                            delta: "思考。".into(),
                        },
                    ]
            {
                return Err("owned_run_cancel_inconclusive");
            }
        } else if cancellation.is_some()
            || disposition
                != (ProviderStepDisposition::Finished {
                    reason: FinishReason::ToolUse,
                })
        {
            return Err("owned_run_finish_inconclusive");
        }
        let actual = ActualProviderReceipt {
            schema_version: 1,
            scope: &initial.scope,
            run_id: &run,
            attempt_id: &attempt,
            request_sha256: &request_sha,
            admitted: (&admitted).into(),
            host_started: (&host_started).into(),
            cancel_requested: cancellation.as_ref().map(Checkpoint::from),
            response: &report,
            events: &events,
        };
        let serialized = canonical(&actual).map_err(|_| "owned_receipt_invalid")?;
        if serialized.len() > 16 * 1024 {
            return Err("owned_receipt_limit");
        }
        let evidence = ProviderStepEvidence {
            schema_version: 1,
            evidence_id: "fixture-actual-provider-step".into(),
            request_sha256: request_sha,
            receipt_sha256: hash(
                b"pi-independent-owned-provider-receipt-v1\0",
                &[serialized.as_bytes()],
            ),
            event_count: events.len() as u32,
            disposition,
        };
        let before = cancellation.as_ref().unwrap_or(&host_started);
        let request = envelope(
            before,
            &run,
            &attempt,
            "fixture-provider-step",
            Command::ObserveProviderStep {
                evidence: evidence.clone(),
            },
        );
        let committed = commit(&mut session, request.clone())?;
        let active = committed
            .active
            .as_ref()
            .ok_or("owned_run_false_settlement")?;
        if active.provider_step.as_ref() != Some(&evidence)
            || active.settlement.is_some()
            || committed.last_settled.is_some()
            || active.phase
                != if cancelled {
                    Phase::Uncertain
                } else {
                    Phase::Running
                }
            || active.cancel_requested != cancelled
        {
            return Err("owned_run_false_settlement");
        }
        // Neither a provider finish nor local cancellation authorizes a
        // successor or a second provider request.
        let early = envelope(
            &committed,
            "fixture-next-run",
            "fixture-next-attempt",
            "fixture-provider-early",
            Command::Admit {
                input_sha256: "0".repeat(64),
            },
        );
        if session.apply(early) != Err(Error::ActiveRun) {
            return Err("owned_run_replay_not_fenced");
        }
        let stopped = session.stop().map_err(|_| "owned_run_stop_failed")?;
        let readonly = session.inspect().map_err(|_| "owned_run_read_failed")?;
        let reopened = session
            .resume(committed.revision, &committed.head_sha256)
            .map_err(|_| "owned_run_reopen_failed")?;
        if stopped != committed || readonly != committed || reopened != committed {
            return Err("owned_run_replay_mismatch");
        }
        let duplicate = session
            .apply(request)
            .map_err(|_| "owned_run_duplicate_failed")?;
        if duplicate
            != (
                Receipt::Duplicate {
                    revision: committed.revision,
                },
                committed.clone(),
            )
        {
            return Err("owned_run_duplicate_mismatch");
        }
        session.shutdown().map_err(|_| "owned_run_cleanup_failed")?;
        Ok(
            serde_json::json!({"case":case,"admitted":admitted,"hostStarted":host_started,"cancelRequested":cancellation,
            "providerReceipt":serialized,"evidence":evidence,"projection":committed,"reopenedVerified":true,
            "historicalDuplicateVerified":true,"temporaryStoreRemoved":true,"executionAuthorized":false}),
        )
    }
    pub(super) fn run() -> Result<serde_json::Value, &'static str> {
        Ok(
            serde_json::json!({"schemaVersion":1,"status":"verified","cases":[run_case(false)?,run_case(true)?],"executionAuthorized":false}),
        )
    }
}
/// Fixed native-owned HTTP run rehearsal. The default build, non-Linux,
/// arbitrary client paths and real provider requests remain unsupported.
#[cfg(target_os = "linux")]
pub fn run_synthetic_owned_provider_run() -> Result<serde_json::Value, &'static str> {
    owned_run::run()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::provider_stream::{FinishReason, Termination};
    type FixtureFn = Box<dyn FnOnce(StdTcpStream) -> std::io::Result<()> + Send>;
    // A local cancellation drops an unfinished response. TCP may terminate
    // with FIN or RST (notably if unread chunk bytes remain). Both prove
    // socket teardown, neither proves provider cancellation or success.
    // A timeout, unrelated error, or any subsequent request byte fails.
    fn expect_client_teardown(stream: &mut StdTcpStream) -> std::io::Result<()> {
        let mut byte = [0u8; 1];
        match stream.read(&mut byte) {
            Ok(0) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::ConnectionReset => Ok(()),
            Err(error) => Err(error),
            Ok(_) => Err(std::io::Error::other("unexpected subsequent request byte")),
        }
    }
    fn exchange(server: FixtureFn, limits: Limits, cancel_on_delta: bool) -> (Report, Vec<Delta>) {
        let rt = runtime().unwrap();
        let (endpoint, listener) = FixtureEndpoint::bind().unwrap();
        let peer = thread::spawn(move || server(accept_request(&listener)?));
        let (tx, rx) = watch::channel(false);
        let mut events = Vec::new();
        let report = rt.block_on(send_fixture(endpoint, rx, limits, |event| {
            if cancel_on_delta
                && matches!(event, Delta::TextDelta { .. } | Delta::ThinkingDelta { .. })
            {
                tx.send(true).unwrap();
            }
            events.push(event);
        }));
        peer.join().unwrap().unwrap();
        (report, events)
    }
    #[cfg(target_os = "linux")]
    #[test]
    fn actual_owned_provider_run_is_durable_but_never_settles_agent() {
        let result = run_synthetic_owned_provider_run().unwrap();
        assert_eq!(result["status"], "verified");
        let cases = result["cases"].as_array().unwrap();
        assert_eq!(cases.len(), 2);
        assert_eq!(cases[0]["projection"]["active"]["phase"], "running");
        assert_eq!(cases[1]["projection"]["active"]["phase"], "uncertain");
        for c in cases {
            assert_eq!(
                c["projection"]["active"]["settlement"],
                serde_json::Value::Null
            );
            assert_eq!(c["projection"]["lastSettled"], serde_json::Value::Null);
            assert_eq!(c["temporaryStoreRemoved"], true);
            assert_eq!(c["historicalDuplicateVerified"], true);
            let receipt = c["providerReceipt"].as_str().unwrap();
            assert_eq!(
                c["evidence"]["receiptSha256"],
                crate::hash(
                    b"pi-independent-owned-provider-receipt-v1\0",
                    &[receipt.as_bytes()]
                )
            );
        }
    }
    #[test]
    fn actual_loopback_http_chunks_and_fixed_body() {
        let value = run_synthetic_provider_http().unwrap();
        assert_eq!(
            value["response"]["step"]["termination"],
            serde_json::json!({"kind":"provider_finish","reason":"tool_use"})
        );
        assert_eq!(value["response"]["step"]["usage"]["output"], 3);
        assert_eq!(value["executionAuthorized"], false);
        assert!(value["events"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["type"] == "toolcall_end"));
    }
    #[test]
    fn status_redirect_non_sse_encoding_and_length_fail_closed() {
        let (other, destination) = FixtureEndpoint::bind().unwrap();
        destination.set_nonblocking(true).unwrap();
        for (wire,issue,status) in [
            (format!("HTTP/1.1 307 Temporary Redirect\r\nLocation: http://{}/never\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",other.0),Issue::RedirectRefused,307),
            ("HTTP/1.1 429 Too Many Requests\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".into(),Issue::UnexpectedStatus,429),
            ("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".into(),Issue::InvalidResponseHeaders,200),
            ("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Encoding: gzip\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".into(),Issue::InvalidResponseHeaders,200),
            (format!("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",MAX_STREAM_BYTES+1),Issue::InvalidResponseHeaders,200),
            ("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Type: application/json\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".into(),Issue::InvalidResponseHeaders,200),
        ]{
            let (report,events)=exchange(Box::new(move|mut s|s.write_all(wire.as_bytes())),Limits::FIXTURE,false);
            assert!(matches!(report,Report::NoAcceptedResponse{issue:actual,status:Some(code)} if actual==issue && code==status),"{report:?}");
            assert!(events.is_empty());
        }
        assert_eq!(
            destination.accept().unwrap_err().kind(),
            std::io::ErrorKind::WouldBlock
        );
    }
    #[test]
    fn framing_admission_requires_one_explicit_mechanism() {
        let (report, events) = exchange(
            Box::new(|mut stream| {
                stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n")?;
                stream.write_all(FIXTURE_SSE)
            }),
            Limits::FIXTURE,
            false,
        );
        assert!(matches!(
            report,
            Report::NoAcceptedResponse {
                issue: Issue::InvalidResponseHeaders,
                status: Some(200)
            }
        ));
        assert!(events.is_empty());
        let (report, _) = exchange(
            Box::new(|mut stream| {
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", FIXTURE_SSE.len())?;
                stream.write_all(FIXTURE_SSE)
            }),
            Limits::FIXTURE,
            false,
        );
        assert!(matches!(
            report,
            Report::Response {
                step: Step {
                    termination: Termination::ProviderFinish {
                        reason: FinishReason::ToolUse
                    },
                    ..
                },
                transport_issue: None
            }
        ));
        let mut headers = HeaderMap::new();
        headers.insert(
            header::CONTENT_TYPE,
            header::HeaderValue::from_static("text/event-stream"),
        );
        headers.insert(
            header::TRANSFER_ENCODING,
            header::HeaderValue::from_static("gzip, chunked"),
        );
        assert_eq!(accept_headers(&headers), Err(Issue::InvalidResponseHeaders));
        headers.insert(
            header::TRANSFER_ENCODING,
            header::HeaderValue::from_static("chunked"),
        );
        headers.insert(
            header::CONTENT_LENGTH,
            header::HeaderValue::from_static("1"),
        );
        assert_eq!(accept_headers(&headers), Err(Issue::InvalidResponseHeaders));
    }
    #[test]
    fn clean_body_without_done_and_broken_transfer_even_after_done() {
        let partial = FIXTURE_SSE.strip_suffix(b"data: [DONE]\n\n").unwrap();
        for (bytes, clean) in [(partial, true), (FIXTURE_SSE, false)] {
            let (report, events) = exchange(
                Box::new(move |mut s| {
                    write_chunked_header(&mut s)?;
                    write_chunk(&mut s, bytes)?;
                    if clean {
                        s.write_all(b"0\r\n\r\n")?;
                    }
                    Ok(())
                }),
                Limits::FIXTURE,
                false,
            );
            let expected = if clean {
                StreamError::Truncated
            } else {
                StreamError::Transport
            };
            assert!(
                matches!(report,Report::Response{step:Step{termination:Termination::Unknown{error},..},..} if error==expected),
                "{report:?}"
            );
            assert!(!events
                .iter()
                .any(|e| matches!(e, Delta::ToolcallEnd { .. })));
        }
    }
    #[test]
    fn cancellation_inside_one_buffered_sse_frame_stops_later_fields() {
        use crate::provider_stream::Content;
        let (report, events) = exchange(
            Box::new(|mut s| {
                write_chunked_header(&mut s)?;
                // One logical provider frame: even if Hyper splits TCP bytes,
                // the decoder handles both fields in one synchronous call.
                let body = b"data: {\"id\":\"fixture-response\",\"model\":\"fixture-model\",\"object\":\"chat.completion.chunk\",\"choices\":[{\"index\":0,\"delta\":{\"reasoning_content\":\"visible\",\"content\":\"must not arrive\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n";
                write_chunk(&mut s, body)?;
                s.write_all(b"0\r\n\r\n")?;
                expect_client_teardown(&mut s)
            }),
            Limits::FIXTURE,
            true,
        );
        assert_eq!(
            events,
            vec![
                Delta::Start,
                Delta::ThinkingStart { content_index: 0 },
                Delta::ThinkingDelta {
                    content_index: 0,
                    delta: "visible".into()
                }
            ]
        );
        assert!(
            matches!(report, Report::Response {step:Step{termination:Termination::Unknown{error:StreamError::CancelledLocally},content,..},transport_issue:Some(Issue::CancelledLocally)} if content==vec![Content::Thinking{thinking:"visible".into()}])
        );
    }
    #[test]
    fn callback_overall_deadline_stops_later_fields_without_false_finish() {
        use crate::provider_stream::Content;
        let rt = runtime().unwrap();
        let (endpoint, listener) = FixtureEndpoint::bind().unwrap();
        let peer = thread::spawn(move || {
            let mut s = accept_request(&listener)?;
            write_chunked_header(&mut s)?;
            let body=b"data: {\"id\":\"fixture-response\",\"model\":\"fixture-model\",\"object\":\"chat.completion.chunk\",\"choices\":[{\"index\":0,\"delta\":{\"reasoning_content\":\"visible\",\"content\":\"after deadline\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n";
            write_chunk(&mut s, body)?;
            s.write_all(b"0\r\n\r\n")
        });
        let (_tx, rx) = watch::channel(false);
        let limits = Limits {
            total: Duration::from_secs(1),
            ..Limits::FIXTURE
        };
        let mut events = Vec::new();
        let report = rt.block_on(send_fixture(endpoint, rx, limits, |event| {
            if matches!(event, Delta::ThinkingDelta { .. }) {
                // Synchronous consumer is intentionally blocked; it cannot
                // be preempted, but no subsequent delta may be delivered.
                thread::sleep(Duration::from_millis(1100));
            }
            events.push(event);
        }));
        peer.join().unwrap().unwrap();
        assert_eq!(
            events,
            vec![
                Delta::Start,
                Delta::ThinkingStart { content_index: 0 },
                Delta::ThinkingDelta {
                    content_index: 0,
                    delta: "visible".into()
                }
            ]
        );
        assert!(
            matches!(report,Report::Response{step:Step{termination:Termination::Unknown{error:StreamError::Transport},content,..},transport_issue:Some(Issue::OverallTimeout)} if content==vec![Content::Thinking{thinking:"visible".into()}])
        );
    }
    #[test]
    fn cancellation_stops_blocked_body_and_preserves_partial_unknown() {
        let (report, events) = exchange(
            Box::new(move |mut s| {
                write_chunked_header(&mut s)?;
                write_chunk(
                    &mut s,
                    FIXTURE_SSE.strip_suffix(b"data: [DONE]\n\n").unwrap(),
                )?;
                // Actual peer waits for client close, not a synthetic success.
                expect_client_teardown(&mut s)
            }),
            Limits::FIXTURE,
            true,
        );
        assert!(
            matches!(
                report,
                Report::Response {
                    step: Step {
                        termination: Termination::Unknown {
                            error: StreamError::CancelledLocally
                        },
                        ..
                    },
                    transport_issue: Some(Issue::CancelledLocally)
                }
            ),
            "{report:?}"
        );
        assert!(events
            .iter()
            .any(|e| matches!(e, Delta::TextDelta { .. } | Delta::ThinkingDelta { .. })));
        assert!(!events
            .iter()
            .any(|e| matches!(e, Delta::ToolcallEnd { .. })));
    }
    #[test]
    fn pre_cancel_requests_no_connection_and_header_idle_deadlines_are_unknown() {
        let rt = runtime().unwrap();
        let (endpoint, listener) = FixtureEndpoint::bind().unwrap();
        listener.set_nonblocking(true).unwrap();
        let (_tx, rx) = watch::channel(true);
        let report = rt.block_on(send_fixture(endpoint, rx, Limits::FIXTURE, |_| {
            panic!("unexpected event")
        }));
        assert!(matches!(
            report,
            Report::NotDispatched {
                issue: Issue::CancelledLocally
            }
        ));
        assert_eq!(
            listener.accept().unwrap_err().kind(),
            std::io::ErrorKind::WouldBlock
        );
        for header in [true, false] {
            let limits = Limits {
                headers: Duration::from_millis(200),
                idle: Duration::from_millis(200),
                ..Limits::FIXTURE
            };
            let (report, _) = exchange(
                Box::new(move |mut s| {
                    if !header {
                        write_chunked_header(&mut s)?;
                        write_chunk(&mut s, &FIXTURE_SSE[..256])?;
                    }
                    expect_client_teardown(&mut s)
                }),
                limits,
                false,
            );
            if header {
                assert!(
                    matches!(
                        report,
                        Report::NoAcceptedResponse {
                            issue: Issue::HeaderTimeout,
                            status: None
                        }
                    ),
                    "{report:?}"
                );
            } else {
                assert!(
                    matches!(
                        report,
                        Report::Response {
                            step: Step {
                                termination: Termination::Unknown {
                                    error: StreamError::Transport
                                },
                                ..
                            },
                            transport_issue: Some(Issue::IdleTimeout)
                        }
                    ),
                    "{report:?}"
                );
            }
        }
    }
    #[test]
    fn overall_deadline_survives_heartbeats_and_no_unvalidated_trailers() {
        let limits = Limits {
            total: Duration::from_millis(500),
            idle: Duration::from_millis(250),
            ..Limits::FIXTURE
        };
        let (report, _) = exchange(
            Box::new(move |mut s| {
                write_chunked_header(&mut s)?;
                for _ in 0..20 {
                    if write_chunk(&mut s, b": fixture heartbeat\n\n").is_err() {
                        break;
                    }
                    thread::sleep(Duration::from_millis(80));
                }
                Ok(())
            }),
            limits,
            false,
        );
        assert!(
            matches!(
                report,
                Report::Response {
                    step: Step {
                        termination: Termination::Unknown {
                            error: StreamError::Transport
                        },
                        ..
                    },
                    transport_issue: Some(Issue::OverallTimeout)
                }
            ),
            "{report:?}"
        );
        let (report, _) = exchange(
            Box::new(move |mut s| {
                write_chunked_header(&mut s)?;
                write_chunk(&mut s, FIXTURE_SSE)?;
                s.write_all(b"0\r\nX-Unknown: fixture\r\n\r\n")
            }),
            Limits::FIXTURE,
            false,
        );
        assert!(
            !matches!(
                report,
                Report::Response {
                    step: Step {
                        termination: Termination::ProviderFinish {
                            reason: FinishReason::ToolUse
                        },
                        ..
                    },
                    ..
                }
            ),
            "{report:?}"
        );
    }
}
