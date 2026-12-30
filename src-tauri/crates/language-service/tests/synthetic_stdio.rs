#![cfg(feature = "synthetic-stdio")]
use language_service::{
    documents::{DiagnosticObservation, DocumentEvent, Documents, PositionEncoding},
    encode,
    jsonrpc::{parse, Id, Message, Outcome},
    lifecycle::{Flow, Observation, Phase, Reply, RequestKind, Tracker},
    synthetic_stdio::{
        CHANGED_TEXT, CLIENT, MAX_FIXTURE_BYTES, MAX_FIXTURE_FRAME, OPEN_TEXT, SERVER, URI,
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
    End,
    Failed,
}
fn read_output(mut stdout: impl Read, tx: Sender<ReadEvent>) {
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
            let _ = tx.send(if decoder.finish().is_ok() {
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
        let reader = match thread::Builder::new().spawn(move || read_output(stdout, tx)) {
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
            4 | 5 => {
                assert!(matches!(
                    observed,
                    Observation::Admitted(RequestKind::Ordinary)
                ));
                let frame = fixture.frame(step - 1);
                let response = parse(&frame).unwrap();
                let id = if step == 4 { 2 } else { 3 };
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
            6 => {
                assert!(matches!(
                    observed,
                    Observation::Admitted(RequestKind::Shutdown)
                ));
                let frame = fixture.frame(5);
                let response = parse(&frame).unwrap();
                assert!(
                    matches!(&response,Message::Response{id:Id::Number(4),outcome:Outcome::Success(value)}if value.get()=="null")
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
            7 => assert!(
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
