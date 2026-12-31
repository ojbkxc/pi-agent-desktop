#![cfg(feature = "synthetic-stdio")]
use language_service::{
    connection::{Connection, Inbound, SessionError, WriteConfirmation},
    documents::{DiagnosticObservation, DocumentEvent, Documents, PositionEncoding, SchemaError},
    encode,
    jsonrpc::{parse, Id, Message, Outcome},
    lifecycle::{Flow, Observation, Phase, Reply, RequestKind, Tracker},
    positions::{Position, Range},
    query::{
        DocumentDiagnosticReport, DocumentHighlightKind, FoldingRange, FoldingRangeKind,
        HoverTextKind, PrepareRenameResult, QueryDisposition, QueryKind, QueryResult, QueryTarget,
        SymbolTag,
    },
    synthetic_stdio::{
        BAD_DIAGNOSTIC_INIT, CHANGED_TEXT, CLIENT, MAX_FIXTURE_BYTES, MAX_FIXTURE_FRAME, OPEN_TEXT,
        SERVER, URI,
    },
    Decoder,
};
use std::{
    io::{Read, Write},
    num::NonZeroU64,
    process::{Child, ChildStdin, Command, ExitStatus, Stdio},
    sync::mpsc::{self, Receiver, RecvTimeoutError, Sender},
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};
const WAIT: Duration = Duration::from_secs(5);
const C: Flow = Flow::ClientToServer;
const S: Flow = Flow::ServerToClient;
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Failure {
    Timeout,
    Disconnected,
    InvalidOutput,
    Io,
}
enum ReadEvent {
    Frame(String),
    Bytes(Vec<u8>),
    End,
    Failed,
}
#[derive(Clone, Copy, PartialEq, Eq)]
enum ReadMode {
    Framed,
    Raw,
}
fn read_output(mut stdout: impl Read, tx: Sender<ReadEvent>, mode: ReadMode) {
    let mut decoder = Decoder::new();
    let mut bytes = 0usize;
    let mut frames = 0usize;
    let mut chunk = [0u8; 113];
    loop {
        let n = match stdout.read(&mut chunk) {
            Ok(n) => n,
            Err(_) => {
                let _ = tx.send(ReadEvent::Failed);
                return;
            }
        };
        if n == 0 {
            let _ = tx.send(if mode == ReadMode::Raw || decoder.finish().is_ok() {
                ReadEvent::End
            } else {
                ReadEvent::Failed
            });
            return;
        }
        bytes = match bytes.checked_add(n) {
            Some(value) if value <= MAX_FIXTURE_BYTES => value,
            _ => {
                let _ = tx.send(ReadEvent::Failed);
                return;
            }
        };
        if mode == ReadMode::Raw {
            if tx.send(ReadEvent::Bytes(chunk[..n].to_vec())).is_err() {
                return;
            }
            continue;
        }
        let mut invalid = false;
        let decoded = decoder.push(&chunk[..n], |body| {
            frames += 1;
            if invalid || frames > SERVER.len() || body.len() > MAX_FIXTURE_FRAME {
                invalid = true;
                return;
            }
            if tx.send(ReadEvent::Frame(body.to_owned())).is_err() {
                invalid = true;
            }
        });
        if invalid || decoded.is_err() {
            let _ = tx.send(ReadEvent::Failed);
            return;
        }
    }
}
struct FixtureChild {
    child: Child,
    input: Option<ChildStdin>,
    events: Receiver<ReadEvent>,
    reader: Option<JoinHandle<()>>,
    reaped: bool,
}
impl FixtureChild {
    fn spawn() -> Self {
        Self::spawn_with_reader(ReadMode::Framed)
    }
    fn spawn_raw() -> Self {
        Self::spawn_with_reader(ReadMode::Raw)
    }
    fn spawn_with_reader(mode: ReadMode) -> Self {
        // Compile-time cargo-built executable, no runtime path, environment, args or shell.
        let mut child = Command::new(env!("CARGO_BIN_EXE_language-service-stdio-fixture"))
            .env_clear()
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn fixed fixture");
        let (Some(input), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else {
            let _ = child.kill();
            let _ = child.wait();
            panic!("fixture pipe setup failed");
        };
        let (tx, events) = mpsc::channel();
        let reader = match thread::Builder::new().spawn(move || read_output(stdout, tx, mode)) {
            Ok(reader) => reader,
            Err(_) => {
                drop(input);
                let _ = child.kill();
                let _ = child.wait();
                panic!("fixture reader spawn failed");
            }
        };
        Self {
            child,
            input: Some(input),
            events,
            reader: Some(reader),
            reaped: false,
        }
    }
    fn send_bytes(&mut self, bytes: &[u8]) -> Result<(), Failure> {
        if bytes.len() > MAX_FIXTURE_FRAME {
            return Err(Failure::Io);
        }
        let input = self.input.as_mut().ok_or(Failure::Io)?;
        // Actual short writes through OS pipe; decoder supports coalescing arbitrarily.
        for chunk in bytes.chunks(5) {
            input.write_all(chunk).map_err(|_| Failure::Io)?;
        }
        input.flush().map_err(|_| Failure::Io)
    }
    fn send(&mut self, body: &str) -> Result<(), Failure> {
        self.send_bytes(&encode(body).map_err(|_| Failure::Io)?)
    }
    fn receive(&self, timeout: Duration) -> Result<ReadEvent, Failure> {
        match self.events.recv_timeout(timeout) {
            Ok(ReadEvent::Failed) => Err(Failure::InvalidOutput),
            Ok(event) => Ok(event),
            Err(RecvTimeoutError::Timeout) => Err(Failure::Timeout),
            Err(RecvTimeoutError::Disconnected) => Err(Failure::Disconnected),
        }
    }
    fn frame(&self, index: usize) -> String {
        let ReadEvent::Frame(body) = self.receive(WAIT).expect("fixture response deadline") else {
            panic!("fixture response not a frame")
        };
        assert!(body == SERVER[index], "unexpected synthetic response");
        body
    }
    fn close_input(&mut self) {
        self.input.take();
    }
    fn join_reader(&mut self) {
        if let Some(reader) = self.reader.take() {
            reader.join().expect("fixture reader terminated");
        }
    }
    fn wait(&mut self, timeout: Duration) -> Result<ExitStatus, Failure> {
        let end = Instant::now() + timeout;
        loop {
            if let Some(status) = self.child.try_wait().map_err(|_| Failure::Io)? {
                self.reaped = true;
                self.join_reader();
                return Ok(status);
            }
            if Instant::now() >= end {
                return Err(Failure::Timeout);
            }
            thread::sleep(Duration::from_millis(5));
        }
    }
    fn kill_and_reap(&mut self) -> Result<ExitStatus, Failure> {
        // Only this exact spawned child, no PID lookup or unrelated process kill.
        self.close_input();
        let _ = self.child.kill();
        let status = self.child.wait().map_err(|_| Failure::Io)?;
        self.reaped = true;
        self.join_reader();
        Ok(status)
    }
}
impl Drop for FixtureChild {
    fn drop(&mut self) {
        self.input.take();
        if !self.reaped {
            let _ = self.child.kill();
            let _ = self.child.wait();
            self.reaped = true;
        }
        // The fixture never starts descendants, so reaping closes its output pipe.
        if let Some(reader) = self.reader.take() {
            let _ = reader.join();
        }
    }
}
fn epoch() -> NonZeroU64 {
    NonZeroU64::new(1).unwrap()
}

#[test]
fn actual_fixed_stdio_end_to_end_original_language_service() {
    let mut fixture = FixtureChild::spawn();
    let mut tracker = Tracker::new();
    let mut documents: Option<Documents> = None;
    for (step, body) in CLIENT.into_iter().enumerate() {
        tracker.advance(step as u64).unwrap();
        let message = parse(body).unwrap();
        let deadline = matches!(&message, Message::Request { .. }).then_some(100);
        let observed = tracker.observe(C, &message, deadline).unwrap();
        if step == 2 || step == 3 {
            let docs = documents.as_mut().unwrap();
            let expected = if step == 2 {
                (DocumentEvent::Opened, OPEN_TEXT, 1)
            } else {
                (DocumentEvent::Changed, CHANGED_TEXT, 2)
            };
            assert_eq!(docs.observe(epoch(), C, &message).unwrap(), expected.0);
            assert_eq!(docs.text(epoch(), URI), Some(expected.1));
            assert_eq!(docs.revision(epoch(), URI), Some(expected.2));
        }
        fixture.send(body).expect("write fixed fixture frame");
        match step {
            0 => {
                assert!(matches!(
                    observed,
                    Observation::Admitted(RequestKind::Initialize)
                ));
                let frame = fixture.frame(0);
                let response = parse(&frame).unwrap();
                assert!(matches!(
                    tracker.observe(S, &response, None).unwrap(),
                    Observation::Matched {
                        kind: RequestKind::Initialize,
                        reply: Reply::Success
                    }
                ));
                assert_eq!(tracker.negotiated_encoding(), Some(PositionEncoding::Utf16));
                assert_eq!(tracker.phase(), Phase::AwaitInitialized);
                documents = Some(Documents::with_encoding(
                    epoch(),
                    tracker.negotiated_encoding().unwrap(),
                ));
            }
            1 => assert!(matches!(observed, Observation::Initialized)),
            2 | 3 => {
                assert!(matches!(observed, Observation::Notification));
                let index = step - 1;
                let frame = fixture.frame(index);
                let message = parse(&frame).unwrap();
                assert!(matches!(
                    tracker.observe(S, &message, None).unwrap(),
                    Observation::Notification
                ));
                let docs = documents.as_mut().unwrap();
                assert_eq!(
                    docs.observe(epoch(), S, &message).unwrap(),
                    DocumentEvent::Diagnostics(DiagnosticObservation::ObservedCurrent)
                );
                assert_eq!(
                    docs.observe(epoch(), S, &message).unwrap(),
                    DocumentEvent::Diagnostics(DiagnosticObservation::Duplicate)
                );
            }
            4..=17 => {
                assert!(matches!(
                    observed,
                    Observation::Admitted(RequestKind::Ordinary)
                ));
                let frame = fixture.frame(step - 1);
                let response = parse(&frame).unwrap();
                let id = step as i32 - 2;
                assert!(
                    matches!(&response,Message::Response{id:Id::Number(value),outcome:Outcome::Success(_)}if *value==id)
                );
                assert!(matches!(
                    tracker.observe(S, &response, None).unwrap(),
                    Observation::Matched {
                        kind: RequestKind::Ordinary,
                        reply: Reply::Success
                    }
                ));
                assert_eq!(tracker.pending_count(), 0);
            }
            18 => {
                assert!(matches!(
                    observed,
                    Observation::Admitted(RequestKind::Shutdown)
                ));
                let frame = fixture.frame(17);
                let response = parse(&frame).unwrap();
                assert!(
                    matches!(&response,Message::Response{id:Id::Number(16),outcome:Outcome::Success(value)}if value.get()=="null")
                );
                assert!(matches!(
                    tracker.observe(S, &response, None).unwrap(),
                    Observation::Matched {
                        kind: RequestKind::Shutdown,
                        reply: Reply::Success
                    }
                ));
                assert_eq!(tracker.phase(), Phase::AwaitExit);
            }
            19 => assert!(
                matches!(observed,Observation::Exit{clean:true,abandoned}if abandoned.is_empty())
            ),
            _ => panic!("unreachable fixture step"),
        }
    }
    fixture.close_input();
    assert!(matches!(fixture.receive(WAIT), Ok(ReadEvent::End)));
    assert!(fixture.wait(WAIT).unwrap().success());
    let closed = tracker.transport_closed();
    assert!(closed.after_protocol_exit);
    assert!(closed.abandoned.is_empty());
    assert_eq!(tracker.phase(), Phase::Exited);
    assert_eq!(documents.unwrap().text(epoch(), URI), Some(CHANGED_TEXT));
}
#[test]
fn actual_pipe_timeout_is_not_success_and_exact_child_reaped() {
    let mut fixture = FixtureChild::spawn();
    // No input, so the fixed peer cannot emit output. No timing-dependent success.
    assert!(matches!(
        fixture.receive(Duration::from_millis(50)),
        Err(Failure::Timeout)
    ));
    let status = fixture.kill_and_reap().unwrap();
    assert!(!status.success());
    assert!(fixture.reaped);
    assert!(fixture.child.try_wait().unwrap().is_some());
    let mut tracker = Tracker::new();
    let closed = tracker.transport_closed();
    assert!(!closed.after_protocol_exit);
    assert_eq!(tracker.phase(), Phase::TransportClosed);
}
#[test]
fn actual_fixed_peer_refuses_foreign_or_truncated_frames() {
    for input in [
        encode(r#"{"jsonrpc":"2.0","id":999,"method":"initialize"}"#).unwrap(),
        b"Content-Length: 10\r\n\r\n{".to_vec(),
    ] {
        let mut fixture = FixtureChild::spawn();
        fixture.send_bytes(&input).unwrap();
        fixture.close_input();
        assert!(!fixture.wait(WAIT).unwrap().success());
        assert!(matches!(fixture.receive(WAIT), Ok(ReadEvent::End)));
        assert!(fixture.reaped);
    }
}

fn transmit_connection(
    fixture: &mut FixtureChild,
    connection: &mut Connection,
    body: &str,
    deadline: Option<u64>,
) -> WriteConfirmation {
    let frame = connection
        .prepare_outgoing(epoch(), body, deadline)
        .expect("admit fixed typed fixture request");
    let ticket = frame.ticket();
    if fixture.send_bytes(frame.bytes()).is_err() {
        connection
            .write_failed(epoch(), ticket)
            .expect("retire failed fixture write");
        panic!("fixed fixture pipe write failed");
    }
    connection
        .confirm_written(epoch(), ticket)
        .expect("confirm complete fixture write")
}
fn receive_connection(fixture: &FixtureChild, connection: &mut Connection) -> Inbound {
    // Absolute deadline, not restarted for each partial read.
    let end = Instant::now() + WAIT;
    loop {
        let remaining = end
            .checked_duration_since(Instant::now())
            .expect("fixed fixture response deadline");
        let ReadEvent::Bytes(bytes) = fixture
            .receive(remaining)
            .expect("fixed fixture raw output")
        else {
            panic!("fixture ended before expected response")
        };
        let mut batch = connection
            .ingest(epoch(), &bytes)
            .expect("ingest exact fixed fixture bytes");
        assert!(batch.terminal.is_none(), "fixed fixture protocol failure");
        if batch.events.is_empty() {
            continue;
        }
        assert_eq!(batch.events.len(), 1, "unexpected extra fixture event");
        return batch.events.pop().unwrap();
    }
}
#[test]
fn actual_fixed_stdio_through_owned_connection() {
    let mut fixture = FixtureChild::spawn_raw();
    let mut connection = Connection::new(epoch());
    for (step, body) in CLIENT.into_iter().enumerate() {
        connection.advance(epoch(), step as u64).unwrap();
        let deadline = matches!(step, 0 | 4..=18).then_some(100);
        let confirmation = transmit_connection(&mut fixture, &mut connection, body, deadline);
        match step {
            0 => {
                assert_eq!(confirmation, WriteConfirmation::Recorded);
                assert_eq!(connection.pending_request_count(), 1);
                assert!(matches!(
                    receive_connection(&fixture, &mut connection),
                    Inbound::Response {
                        id: Id::Number(1),
                        observation: Observation::Matched {
                            kind: RequestKind::Initialize,
                            reply: Reply::Success
                        }
                    }
                ));
                assert_eq!(connection.admitted_phase(), Phase::AwaitInitialized);
            }
            1 => {
                assert_eq!(confirmation, WriteConfirmation::Recorded);
                assert_eq!(connection.admitted_phase(), Phase::Ready);
            }
            2 => {
                assert_eq!(
                    confirmation,
                    WriteConfirmation::Document(DocumentEvent::Opened)
                );
                assert_eq!(connection.document_text(epoch(), URI), Some(OPEN_TEXT));
                assert!(matches!(
                    receive_connection(&fixture, &mut connection),
                    Inbound::Diagnostics(DocumentEvent::Diagnostics(
                        DiagnosticObservation::ObservedCurrent
                    ))
                ));
            }
            3 => {
                assert_eq!(
                    confirmation,
                    WriteConfirmation::Document(DocumentEvent::Changed)
                );
                assert_eq!(connection.document_text(epoch(), URI), Some(CHANGED_TEXT));
                assert!(matches!(
                    receive_connection(&fixture, &mut connection),
                    Inbound::Diagnostics(DocumentEvent::Diagnostics(
                        DiagnosticObservation::ObservedCurrent
                    ))
                ));
            }
            4 => {
                assert_eq!(confirmation, WriteConfirmation::Recorded);
                assert_eq!(connection.pending_query_count(), 1);
                match receive_connection(&fixture, &mut connection) {
                    Inbound::Query {
                        id: Id::Number(2),
                        context,
                        disposition: QueryDisposition::Fresh(QueryResult::Hover(hover)),
                    } => {
                        assert_eq!(context.kind(), QueryKind::Hover);
                        assert_eq!(context.epoch(), epoch());
                        assert_eq!(context.uri(), URI);
                        assert_eq!(context.revision(), 2);
                        assert_eq!(context.encoding(), PositionEncoding::Utf16);
                        assert_eq!(
                            context.position(),
                            Some(Position {
                                line: 0,
                                character: 1
                            })
                        );
                        assert!(connection.query_is_current(epoch(), &context));
                        assert_eq!(hover.kind, HoverTextKind::Plaintext);
                        assert!(hover.text == "fixture hover");
                        assert!(hover.range.is_none());
                    }
                    _ => panic!("missing exact typed hover result"),
                }
                assert_eq!(connection.pending_query_count(), 0);
                assert_eq!(connection.pending_request_count(), 0);
            }
            5 => {
                assert_eq!(confirmation, WriteConfirmation::Recorded);
                assert_eq!(connection.pending_query_count(), 1);
                match receive_connection(&fixture, &mut connection) {
                    Inbound::Query {
                        id: Id::Number(3),
                        context,
                        disposition: QueryDisposition::Fresh(QueryResult::Definitions(locations)),
                    } => {
                        assert_eq!(context.kind(), QueryKind::Definition);
                        assert_eq!(context.epoch(), epoch());
                        assert_eq!(context.uri(), URI);
                        assert_eq!(context.revision(), 2);
                        assert_eq!(context.encoding(), PositionEncoding::Utf16);
                        assert_eq!(
                            context.position(),
                            Some(Position {
                                line: 0,
                                character: 1
                            })
                        );
                        assert!(connection.query_is_current(epoch(), &context));
                        assert_eq!(locations.len(), 1);
                        let location = &locations[0];
                        assert!(location.uri == URI);
                        assert!(location.source_range_verified);
                        assert_eq!(
                            location.range.start,
                            Position {
                                line: 0,
                                character: 1
                            }
                        );
                        assert_eq!(
                            location.range.end,
                            Position {
                                line: 0,
                                character: 2
                            }
                        );
                    }
                    _ => panic!("missing exact typed definition result"),
                }
                assert_eq!(connection.pending_query_count(), 0);
                assert_eq!(connection.pending_request_count(), 0);
            }
            6 => {
                assert_eq!(confirmation, WriteConfirmation::Recorded);
                assert_eq!(connection.pending_query_count(), 1);
                match receive_connection(&fixture, &mut connection) {
                    Inbound::Query {
                        id: Id::Number(4),
                        context,
                        disposition: QueryDisposition::Fresh(QueryResult::DocumentSymbols(symbols)),
                    } => {
                        assert_eq!(context.kind(), QueryKind::DocumentSymbol);
                        assert_eq!(context.target(), QueryTarget::WholeDocument);
                        assert_eq!(context.position(), None);
                        assert_eq!(context.epoch(), epoch());
                        assert_eq!(context.uri(), URI);
                        assert_eq!(context.revision(), 2);
                        assert_eq!(context.encoding(), PositionEncoding::Utf16);
                        assert!(connection.query_is_current(epoch(), &context));
                        assert_eq!(symbols.len(), 1);
                        let parent = &symbols[0];
                        assert_eq!(parent.name, "fixture parent");
                        assert_eq!(parent.kind, 5);
                        assert_eq!(
                            parent.range.start,
                            Position {
                                line: 0,
                                character: 0
                            }
                        );
                        assert_eq!(
                            parent.range.end,
                            Position {
                                line: 1,
                                character: 1
                            }
                        );
                        assert_eq!(
                            parent.selection_range.start,
                            Position {
                                line: 0,
                                character: 1
                            }
                        );
                        assert_eq!(
                            parent.selection_range.end,
                            Position {
                                line: 0,
                                character: 2
                            }
                        );
                        assert_eq!(parent.children.len(), 1);
                        let child = &parent.children[0];
                        assert_eq!(child.name, "fixture child");
                        assert_eq!(child.kind, 6);
                        assert_eq!(
                            child.range.start,
                            Position {
                                line: 0,
                                character: 1
                            }
                        );
                        assert_eq!(
                            child.range.end,
                            Position {
                                line: 0,
                                character: 2
                            }
                        );
                        assert_eq!(child.selection_range, child.range);
                    }
                    _ => panic!("missing exact typed document symbols"),
                }
                assert_eq!(connection.pending_query_count(), 0);
                assert_eq!(connection.pending_request_count(), 0);
            }
            7 => {
                assert_eq!(confirmation, WriteConfirmation::Recorded);
                assert_eq!(connection.pending_query_count(), 1);
                match receive_connection(&fixture, &mut connection) {
                    Inbound::Query {
                        id: Id::Number(5),
                        context,
                        disposition: QueryDisposition::Fresh(QueryResult::References(locations)),
                    } => {
                        assert_eq!(context.kind(), QueryKind::References);
                        assert_eq!(context.epoch(), epoch());
                        assert_eq!(context.uri(), URI);
                        assert_eq!(context.revision(), 2);
                        assert_eq!(context.encoding(), PositionEncoding::Utf16);
                        assert_eq!(
                            context.position(),
                            Some(Position {
                                line: 0,
                                character: 1
                            })
                        );
                        assert_eq!(context.include_declaration(), Some(true));
                        assert!(connection.query_is_current(epoch(), &context));
                        assert_eq!(locations.len(), 2);
                        assert!(locations[0].uri == URI);
                        assert!(locations[0].source_range_verified);
                        assert_eq!(
                            locations[0].range.start,
                            Position {
                                line: 0,
                                character: 1
                            }
                        );
                        assert_eq!(
                            locations[0].range.end,
                            Position {
                                line: 0,
                                character: 2
                            }
                        );
                        assert!(locations[1].uri == "fixture:///other.rs");
                        assert!(!locations[1].source_range_verified);
                    }
                    _ => panic!("missing exact typed references result"),
                }
                assert_eq!(connection.pending_query_count(), 0);
                assert_eq!(connection.pending_request_count(), 0);
            }
            8 => {
                assert_eq!(confirmation, WriteConfirmation::Recorded);
                assert_eq!(connection.pending_query_count(), 1);
                match receive_connection(&fixture, &mut connection) {
                    Inbound::Query {
                        id: Id::Number(6),
                        context,
                        disposition: QueryDisposition::Fresh(QueryResult::Declarations(locations)),
                    } => {
                        assert_eq!(context.kind(), QueryKind::Declaration);
                        assert_eq!(context.epoch(), epoch());
                        assert_eq!(context.uri(), URI);
                        assert_eq!(context.revision(), 2);
                        assert_eq!(context.encoding(), PositionEncoding::Utf16);
                        assert_eq!(
                            context.position(),
                            Some(Position {
                                line: 0,
                                character: 1
                            })
                        );
                        assert_eq!(context.include_declaration(), None);
                        assert!(connection.query_is_current(epoch(), &context));
                        assert_eq!(locations.len(), 1);
                        assert!(locations[0].uri == URI);
                        assert!(locations[0].source_range_verified);
                        assert_eq!(
                            locations[0].range.start,
                            Position {
                                line: 0,
                                character: 1
                            }
                        );
                        assert_eq!(
                            locations[0].range.end,
                            Position {
                                line: 0,
                                character: 2
                            }
                        );
                    }
                    _ => panic!("missing exact typed declaration result"),
                }
                assert_eq!(connection.pending_query_count(), 0);
                assert_eq!(connection.pending_request_count(), 0);
            }
            9 => {
                assert_eq!(confirmation, WriteConfirmation::Recorded);
                assert_eq!(connection.pending_query_count(), 1);
                match receive_connection(&fixture, &mut connection) {
                    Inbound::Query {
                        id: Id::Number(7),
                        context,
                        disposition:
                            QueryDisposition::Fresh(QueryResult::TypeDefinitions(locations)),
                    } => {
                        assert_eq!(context.kind(), QueryKind::TypeDefinition);
                        assert_eq!(context.epoch(), epoch());
                        assert_eq!(context.uri(), URI);
                        assert_eq!(context.revision(), 2);
                        assert_eq!(context.encoding(), PositionEncoding::Utf16);
                        assert!(connection.query_is_current(epoch(), &context));
                        assert_eq!(locations.len(), 2);
                        assert!(locations[0].uri == URI);
                        assert!(locations[0].source_range_verified);
                        assert_eq!(
                            locations[0].range.start,
                            Position {
                                line: 0,
                                character: 0
                            }
                        );
                        assert_eq!(
                            locations[0].range.end,
                            Position {
                                line: 0,
                                character: 2
                            }
                        );
                        assert!(locations[1].uri == "fixture:///types.rs");
                        assert!(!locations[1].source_range_verified);
                    }
                    _ => panic!("missing exact typed typeDefinition result"),
                }
                assert_eq!(connection.pending_query_count(), 0);
                assert_eq!(connection.pending_request_count(), 0);
            }
            10 => {
                assert_eq!(confirmation, WriteConfirmation::Recorded);
                assert_eq!(connection.pending_query_count(), 1);
                match receive_connection(&fixture, &mut connection) {
                    Inbound::Query {
                        id: Id::Number(8),
                        context,
                        disposition:
                            QueryDisposition::Fresh(QueryResult::Implementations(locations)),
                    } => {
                        assert_eq!(context.kind(), QueryKind::Implementation);
                        assert_eq!(context.epoch(), epoch());
                        assert_eq!(context.uri(), URI);
                        assert_eq!(context.revision(), 2);
                        assert_eq!(context.encoding(), PositionEncoding::Utf16);
                        assert!(connection.query_is_current(epoch(), &context));
                        assert_eq!(locations.len(), 1);
                        assert!(locations[0].uri == "fixture:///impl.rs");
                        assert!(!locations[0].source_range_verified);
                    }
                    _ => panic!("missing exact typed implementation result"),
                }
                assert_eq!(connection.pending_query_count(), 0);
                assert_eq!(connection.pending_request_count(), 0);
            }
            11 => {
                assert_eq!(confirmation, WriteConfirmation::Recorded);
                assert_eq!(connection.pending_query_count(), 1);
                match receive_connection(&fixture, &mut connection) {
                    Inbound::Query {
                        id: Id::Number(9),
                        context,
                        disposition: QueryDisposition::Fresh(QueryResult::DocumentHighlights(items)),
                    } => {
                        assert_eq!(context.kind(), QueryKind::DocumentHighlight);
                        assert_eq!(context.epoch(), epoch());
                        assert_eq!(context.uri(), URI);
                        assert_eq!(context.revision(), 2);
                        assert_eq!(context.encoding(), PositionEncoding::Utf16);
                        assert!(connection.query_is_current(epoch(), &context));
                        assert_eq!(items.len(), 2);
                        assert_eq!(items[0].kind, Some(DocumentHighlightKind::Read));
                        assert_eq!(
                            items[0].range.start,
                            Position {
                                line: 0,
                                character: 1
                            }
                        );
                        assert_eq!(
                            items[0].range.end,
                            Position {
                                line: 0,
                                character: 2
                            }
                        );
                        assert_eq!(items[1].kind, Some(DocumentHighlightKind::Write));
                        assert_eq!(
                            items[1].range.start,
                            Position {
                                line: 0,
                                character: 3
                            }
                        );
                        assert_eq!(
                            items[1].range.end,
                            Position {
                                line: 1,
                                character: 1
                            }
                        );
                    }
                    _ => panic!("missing exact typed documentHighlight result"),
                }
                assert_eq!(connection.pending_query_count(), 0);
                assert_eq!(connection.pending_request_count(), 0);
            }
            12 => {
                assert_eq!(confirmation, WriteConfirmation::Recorded);
                assert_eq!(connection.pending_query_count(), 1);
                match receive_connection(&fixture, &mut connection) {
                    Inbound::Query {
                        id: Id::Number(10),
                        context,
                        disposition:
                            QueryDisposition::Fresh(QueryResult::DiagnosticReport(
                                DocumentDiagnosticReport::Full {
                                    result_id,
                                    item_count,
                                },
                            )),
                    } => {
                        assert_eq!(context.kind(), QueryKind::Diagnostic);
                        assert_eq!(context.epoch(), epoch());
                        assert_eq!(context.uri(), URI);
                        assert_eq!(context.revision(), 2);
                        assert_eq!(context.encoding(), PositionEncoding::Utf16);
                        assert_eq!(context.target(), QueryTarget::WholeDocument);
                        assert_eq!(context.position(), None);
                        assert!(connection.query_is_current(epoch(), &context));
                        assert_eq!(result_id.as_deref(), Some("rev-2"));
                        assert_eq!(item_count, 2);
                    }
                    _ => panic!("missing exact typed pull diagnostic result"),
                }
                assert_eq!(connection.pending_query_count(), 0);
                assert_eq!(connection.pending_request_count(), 0);
            }
            13 => {
                assert_eq!(confirmation, WriteConfirmation::Recorded);
                assert_eq!(connection.pending_query_count(), 1);
                match receive_connection(&fixture, &mut connection) {
                    Inbound::Query {
                        id: Id::Number(11),
                        context,
                        disposition: QueryDisposition::Fresh(QueryResult::CallHierarchyItems(items)),
                    } => {
                        assert_eq!(context.kind(), QueryKind::PrepareCallHierarchy);
                        assert_eq!(context.epoch(), epoch());
                        assert_eq!(context.uri(), URI);
                        assert_eq!(context.revision(), 2);
                        assert_eq!(context.encoding(), PositionEncoding::Utf16);
                        assert_eq!(
                            context.position(),
                            Some(Position {
                                line: 0,
                                character: 1,
                            })
                        );
                        assert!(connection.query_is_current(epoch(), &context));
                        assert_eq!(items.len(), 2);
                        assert_eq!(items[0].name, "fixture_fn");
                        assert_eq!(items[0].kind, 12);
                        assert_eq!(items[0].detail.as_deref(), Some("fn()"));
                        assert!(items[0].tags.is_empty());
                        assert_eq!(items[0].uri, URI);
                        assert!(items[0].source_range_verified);
                        assert_eq!(items[1].name, "remote_fn");
                        assert_eq!(items[1].kind, 12);
                        assert_eq!(items[1].tags, vec![SymbolTag::Deprecated]);
                        assert_eq!(items[1].uri, "fixture:///caller.rs");
                        assert!(!items[1].source_range_verified);
                    }
                    _ => panic!("missing exact typed prepareCallHierarchy result"),
                }
                assert_eq!(connection.pending_query_count(), 0);
                assert_eq!(connection.pending_request_count(), 0);
            }
            14 => {
                assert_eq!(confirmation, WriteConfirmation::Recorded);
                assert_eq!(connection.pending_query_count(), 1);
                match receive_connection(&fixture, &mut connection) {
                    Inbound::Query {
                        id: Id::Number(12),
                        context,
                        disposition:
                            QueryDisposition::Fresh(QueryResult::PrepareRename(
                                PrepareRenameResult::RangeWithPlaceholder { range, placeholder },
                            )),
                    } => {
                        assert_eq!(context.kind(), QueryKind::PrepareRename);
                        assert_eq!(context.epoch(), epoch());
                        assert_eq!(context.uri(), URI);
                        assert_eq!(context.revision(), 2);
                        assert_eq!(context.encoding(), PositionEncoding::Utf16);
                        assert_eq!(
                            context.position(),
                            Some(Position {
                                line: 0,
                                character: 1,
                            })
                        );
                        assert!(connection.query_is_current(epoch(), &context));
                        assert_eq!(
                            range,
                            Range {
                                start: Position {
                                    line: 0,
                                    character: 1,
                                },
                                end: Position {
                                    line: 0,
                                    character: 2,
                                },
                            }
                        );
                        assert_eq!(placeholder, "界");
                    }
                    _ => panic!("missing exact typed prepareRename result"),
                }
                assert_eq!(connection.pending_query_count(), 0);
                assert_eq!(connection.pending_request_count(), 0);
            }
            15 => {
                assert_eq!(confirmation, WriteConfirmation::Recorded);
                match receive_connection(&fixture, &mut connection) {
                    Inbound::Query {
                        id: Id::Number(13),
                        context,
                        disposition: QueryDisposition::Fresh(QueryResult::FoldingRanges(ranges)),
                    } => {
                        assert_eq!(context.kind(), QueryKind::FoldingRange);
                        assert_eq!(context.epoch(), epoch());
                        assert_eq!(context.uri(), URI);
                        assert_eq!(context.revision(), 2);
                        assert_eq!(context.encoding(), PositionEncoding::Utf16);
                        assert_eq!(context.target(), QueryTarget::WholeDocument);
                        assert_eq!(context.position(), None);
                        assert!(connection.query_is_current(epoch(), &context));
                        assert_eq!(
                            ranges,
                            vec![FoldingRange {
                                start_line: 0,
                                start_character: Some(1),
                                end_line: 1,
                                end_character: Some(1),
                                kind: Some(FoldingRangeKind::Region),
                                collapsed_text: Some("...".to_string()),
                            }]
                        );
                    }
                    _ => panic!("missing exact typed foldingRange result"),
                }
                assert_eq!(connection.pending_query_count(), 0);
                assert_eq!(connection.pending_request_count(), 0);
            }
            16 => {
                assert_eq!(confirmation, WriteConfirmation::Recorded);
                match receive_connection(&fixture, &mut connection) {
                    Inbound::Query {
                        id: Id::Number(14),
                        context,
                        disposition:
                            QueryDisposition::Fresh(QueryResult::CallHierarchyIncomingCalls(calls)),
                    } => {
                        assert_eq!(context.kind(), QueryKind::CallHierarchyIncomingCalls);
                        assert_eq!(context.epoch(), epoch());
                        assert_eq!(context.uri(), URI);
                        assert_eq!(context.revision(), 2);
                        assert_eq!(context.encoding(), PositionEncoding::Utf16);
                        assert_eq!(context.target(), QueryTarget::WholeDocument);
                        assert!(connection.query_is_current(epoch(), &context));
                        assert_eq!(calls.len(), 2);
                        assert_eq!(calls[0].from.name, "fixture_caller");
                        assert!(calls[0].from.source_range_verified);
                        assert!(calls[0].from_ranges_verified);
                        assert_eq!(calls[0].from_ranges.len(), 1);
                        assert_eq!(calls[1].from.name, "remote_caller");
                        assert!(!calls[1].from.source_range_verified);
                        assert!(!calls[1].from_ranges_verified);
                        assert_eq!(calls[1].from_ranges.len(), 1);
                    }
                    _ => panic!("missing exact typed callHierarchy/incomingCalls result"),
                }
                assert_eq!(connection.pending_query_count(), 0);
                assert_eq!(connection.pending_request_count(), 0);
            }
            17 => {
                assert_eq!(confirmation, WriteConfirmation::Recorded);
                match receive_connection(&fixture, &mut connection) {
                    Inbound::Query {
                        id: Id::Number(15),
                        context,
                        disposition:
                            QueryDisposition::Fresh(QueryResult::CallHierarchyOutgoingCalls(calls)),
                    } => {
                        assert_eq!(context.kind(), QueryKind::CallHierarchyOutgoingCalls);
                        assert_eq!(context.epoch(), epoch());
                        assert_eq!(context.uri(), URI);
                        assert_eq!(context.revision(), 2);
                        assert_eq!(context.encoding(), PositionEncoding::Utf16);
                        assert_eq!(context.target(), QueryTarget::WholeDocument);
                        assert!(connection.query_is_current(epoch(), &context));
                        assert_eq!(calls.len(), 1);
                        assert_eq!(calls[0].to.name, "remote_callee");
                        assert!(!calls[0].to.source_range_verified);
                        assert_eq!(
                            calls[0].from_ranges,
                            vec![Range {
                                start: Position {
                                    line: 0,
                                    character: 1,
                                },
                                end: Position {
                                    line: 0,
                                    character: 2,
                                },
                            }]
                        );
                    }
                    _ => panic!("missing exact typed callHierarchy/outgoingCalls result"),
                }
                assert_eq!(connection.pending_query_count(), 0);
                assert_eq!(connection.pending_request_count(), 0);
            }
            18 => {
                assert_eq!(confirmation, WriteConfirmation::Recorded);
                assert!(matches!(
                    receive_connection(&fixture, &mut connection),
                    Inbound::Response {
                        id: Id::Number(16),
                        observation: Observation::Matched {
                            kind: RequestKind::Shutdown,
                            reply: Reply::Success
                        }
                    }
                ));
                assert_eq!(connection.admitted_phase(), Phase::AwaitExit);
            }
            19 => {
                assert_eq!(confirmation, WriteConfirmation::ExitRecorded);
                assert_eq!(connection.admitted_phase(), Phase::Exited);
                assert_eq!(connection.pending_request_count(), 0);
            }
            _ => panic!("unexpected fixed fixture step"),
        }
    }
    fixture.close_input();
    assert!(matches!(fixture.receive(WAIT), Ok(ReadEvent::End)));
    let end = connection.finish_input(epoch()).unwrap();
    assert!(end.error.is_none());
    assert!(end.closure.after_protocol_exit);
    assert!(end.closure.abandoned.is_empty());
    assert!(connection.is_closed());
    assert!(fixture.wait(WAIT).unwrap().success());
}
#[test]
fn actual_partial_fixture_write_timeout_leaves_connection_request_unresolved() {
    let mut fixture = FixtureChild::spawn_raw();
    let mut connection = Connection::new(epoch());
    let frame = connection
        .prepare_outgoing(epoch(), CLIENT[0], Some(10))
        .unwrap();
    assert!(connection.pending_write());
    assert_eq!(connection.pending_request_count(), 1);
    // Actual incomplete frame: missing final byte, no response possible.
    assert!(frame.bytes().len() > 1);
    fixture
        .send_bytes(&frame.bytes()[..frame.bytes().len() - 1])
        .unwrap();
    assert!(matches!(
        fixture.receive(Duration::from_millis(50)),
        Err(Failure::Timeout)
    ));
    let closure = connection.write_failed(epoch(), frame.ticket()).unwrap();
    assert!(!closure.after_protocol_exit);
    assert_eq!(closure.abandoned.len(), 1);
    assert_eq!(closure.abandoned[0].origin, C);
    assert!(closure.abandoned[0].id == Id::Number(1));
    assert!(connection.is_closed());
    let status = fixture.kill_and_reap().unwrap();
    assert!(!status.success());
    assert!(fixture.reaped);
    assert!(fixture.child.try_wait().unwrap().is_some());
}

#[test]
fn actual_adversarial_current_diagnostic_range_refused_from_raw_pipe() {
    let mut fixture = FixtureChild::spawn_raw();
    let mut connection = Connection::new(epoch());
    assert_eq!(
        transmit_connection(
            &mut fixture,
            &mut connection,
            BAD_DIAGNOSTIC_INIT,
            Some(100)
        ),
        WriteConfirmation::Recorded
    );
    assert!(matches!(
        receive_connection(&fixture, &mut connection),
        Inbound::Response {
            id: Id::Number(1),
            observation: Observation::Matched {
                kind: RequestKind::Initialize,
                reply: Reply::Success
            }
        }
    ));
    assert_eq!(
        transmit_connection(&mut fixture, &mut connection, CLIENT[1], None),
        WriteConfirmation::Recorded
    );
    assert_eq!(
        transmit_connection(&mut fixture, &mut connection, CLIENT[2], None),
        WriteConfirmation::Document(DocumentEvent::Opened)
    );
    assert_eq!(connection.document_text(epoch(), URI), Some(OPEN_TEXT));
    let end = Instant::now() + WAIT;
    loop {
        let remaining = end
            .checked_duration_since(Instant::now())
            .expect("adversarial fixture deadline");
        let ReadEvent::Bytes(bytes) = fixture.receive(remaining).expect("adversarial raw output")
        else {
            panic!("peer ended before invalid diagnostic")
        };
        let batch = connection
            .ingest(epoch(), &bytes)
            .expect("bounded adversarial bytes");
        assert!(
            batch.events.is_empty(),
            "invalid diagnostic became an observation"
        );
        if let Some(failure) = batch.terminal {
            assert_eq!(
                failure.reason,
                SessionError::Document(SchemaError::InvalidDiagnostics)
            );
            assert!(!failure.closure.after_protocol_exit);
            assert!(failure.closure.abandoned.is_empty());
            break;
        }
    }
    assert!(connection.is_closed());
    assert_eq!(connection.document_text(epoch(), URI), None);
    assert_eq!(connection.pending_request_count(), 0);
    fixture.close_input();
    assert!(matches!(fixture.receive(WAIT), Ok(ReadEvent::End)));
    let status = fixture.wait(WAIT).unwrap();
    assert!(!status.success());
    assert!(fixture.reaped);
    assert!(fixture.child.try_wait().unwrap().is_some());
}
