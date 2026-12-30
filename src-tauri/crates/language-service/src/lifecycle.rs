//! Pure LSP connection lifecycle and request correlation. No transport or method dispatch.
//! https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/
//! Explicit local policy: one tracker per fresh transport; never reuse an admitted ID
//! within its origin direction, even after local abandonment or completion.
use crate::documents::{parse_initialize_result, PositionEncoding};
use crate::jsonrpc::{Id, Message, Outcome};
use std::collections::{HashMap, HashSet};

pub const MAX_PENDING: usize = 64;
/// Local lifetime limit, with one reserved shutdown slot; renew on a new transport.
pub const MAX_CONNECTION_REQUESTS: usize = 4096;
const MAX_ID_BYTES: usize = 4096;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Flow {
    ClientToServer,
    ServerToClient,
}
impl Flow {
    fn reverse(self) -> Self {
        match self {
            Self::ClientToServer => Self::ServerToClient,
            Self::ServerToClient => Self::ClientToServer,
        }
    }
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Phase {
    New,
    Initializing,
    AwaitInitialized,
    Ready,
    ShuttingDown,
    AwaitExit,
    Failed,
    Exited,
    TransportClosed,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RequestKind {
    Initialize,
    Ordinary,
    Shutdown,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reply {
    Success,
    Error,
    InvalidLifecycleResult,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StateError {
    WrongPhase,
    WrongDirection,
    InvalidLifecycleShape,
    IdTooLarge,
    DuplicateId,
    PendingLimit,
    ConnectionLimit,
    MissingDeadline,
    UnexpectedDeadline,
    ExpiredDeadline,
    ClockReversed,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Cancel {
    Abandoned(RequestKind),
    AlreadyRetired,
    Unknown,
}

pub struct Abandonment {
    pub origin: Flow,
    pub id: Id,
    pub kind: RequestKind,
}
pub struct TransportClosure {
    pub after_protocol_exit: bool,
    pub abandoned: Vec<Abandonment>,
}
pub enum Observation {
    Admitted(RequestKind),
    Notification,
    Initialized,
    Matched {
        kind: RequestKind,
        reply: Reply,
    },
    LateResponse,
    UnknownResponse,
    UncorrelatedError,
    /// No abandoned request is considered successful or remotely cancelled.
    Exit {
        clean: bool,
        abandoned: Vec<Abandonment>,
    },
}
#[derive(Clone, PartialEq, Eq, Hash)]
struct Key {
    origin: Flow,
    id: Id,
}
#[derive(Clone, Copy)]
struct Pending {
    kind: RequestKind,
    deadline: u64,
    order: usize,
}

pub struct Tracker {
    phase: Phase,
    encoding: Option<PositionEncoding>,
    now: u64,
    pending: HashMap<Key, Pending>,
    seen: HashSet<Key>,
}
impl Default for Tracker {
    fn default() -> Self {
        Self {
            phase: Phase::New,
            encoding: None,
            now: 0,
            pending: HashMap::new(),
            seen: HashSet::new(),
        }
    }
}
impl Tracker {
    pub fn new() -> Self {
        Self::default()
    }
    pub fn phase(&self) -> Phase {
        self.phase
    }
    pub fn pending_count(&self) -> usize {
        self.pending.len()
    }
    pub fn seen_count(&self) -> usize {
        self.seen.len()
    }
    pub fn negotiated_encoding(&self) -> Option<PositionEncoding> {
        self.encoding
    }
    pub fn now(&self) -> u64 {
        self.now
    }

    /// Record a classified envelope on this exact connection. For a request supply a
    /// caller-owned absolute deadline; for responses/notifications supply None.
    /// The caller must advance its monotonic tick before observing transport events.
    /// This method does not send a frame, authorize a method or validate method payloads.
    pub fn observe(
        &mut self,
        flow: Flow,
        message: &Message<'_>,
        deadline: Option<u64>,
    ) -> Result<Observation, StateError> {
        if self.phase == Phase::TransportClosed {
            return Err(StateError::WrongPhase);
        }
        match message {
            Message::Request { id, method, .. } => self.request(
                flow,
                id,
                method,
                deadline.ok_or(StateError::MissingDeadline)?,
            ),
            Message::Notification { method, .. } => {
                no_deadline(deadline)?;
                self.notification(flow, method)
            }
            Message::Response { id, outcome } => {
                no_deadline(deadline)?;
                Ok(self.response(flow, id, outcome))
            }
            Message::UncorrelatedError(_) => {
                no_deadline(deadline)?;
                Ok(Observation::UncorrelatedError)
            }
        }
    }
    fn request(
        &mut self,
        origin: Flow,
        id: &Id,
        method: &str,
        deadline: u64,
    ) -> Result<Observation, StateError> {
        if deadline <= self.now {
            return Err(StateError::ExpiredDeadline);
        }
        if matches!(id, Id::String(value) if value.len() > MAX_ID_BYTES) {
            return Err(StateError::IdTooLarge);
        }
        let kind = match method {
            "initialize" => {
                if origin != Flow::ClientToServer {
                    return Err(StateError::WrongDirection);
                }
                if self.phase != Phase::New {
                    return Err(StateError::WrongPhase);
                }
                RequestKind::Initialize
            }
            "shutdown" => {
                if origin != Flow::ClientToServer {
                    return Err(StateError::WrongDirection);
                }
                if self.phase != Phase::Ready || !self.pending.is_empty() {
                    return Err(StateError::WrongPhase);
                }
                RequestKind::Shutdown
            }
            "initialized" | "exit" => return Err(StateError::InvalidLifecycleShape),
            _ => {
                // First private slice: startup server requests are unsupported until
                // typed handling exists; no method is authorized merely by bookkeeping.
                if self.phase != Phase::Ready {
                    return Err(StateError::WrongPhase);
                }
                RequestKind::Ordinary
            }
        };
        let key = Key {
            origin,
            id: id.clone(),
        };
        if self.seen.contains(&key) {
            return Err(StateError::DuplicateId);
        }
        if self.pending.len() >= MAX_PENDING {
            return Err(StateError::PendingLimit);
        }
        let cap = if kind == RequestKind::Shutdown {
            MAX_CONNECTION_REQUESTS
        } else {
            MAX_CONNECTION_REQUESTS - 1
        };
        if self.seen.len() >= cap {
            return Err(StateError::ConnectionLimit);
        }
        self.seen.insert(key.clone());
        self.pending.insert(
            key,
            Pending {
                kind,
                deadline,
                order: self.seen.len(),
            },
        );
        match kind {
            RequestKind::Initialize => self.phase = Phase::Initializing,
            RequestKind::Shutdown => self.phase = Phase::ShuttingDown,
            RequestKind::Ordinary => {}
        }
        Ok(Observation::Admitted(kind))
    }
    fn notification(&mut self, flow: Flow, method: &str) -> Result<Observation, StateError> {
        match method {
            "initialize" | "shutdown" => Err(StateError::InvalidLifecycleShape),
            "initialized" => {
                if flow != Flow::ClientToServer {
                    return Err(StateError::WrongDirection);
                }
                if self.phase != Phase::AwaitInitialized {
                    return Err(StateError::WrongPhase);
                }
                self.phase = Phase::Ready;
                Ok(Observation::Initialized)
            }
            "exit" => {
                if flow != Flow::ClientToServer {
                    return Err(StateError::WrongDirection);
                }
                if self.phase == Phase::Exited {
                    return Err(StateError::WrongPhase);
                }
                let clean = self.phase == Phase::AwaitExit && self.pending.is_empty();
                self.phase = Phase::Exited;
                let abandoned = collect(self.pending.drain());
                Ok(Observation::Exit { clean, abandoned })
            }
            _ => {
                let startup_notice = flow == Flow::ServerToClient
                    && matches!(self.phase, Phase::Initializing | Phase::AwaitInitialized)
                    && matches!(
                        method,
                        "window/showMessage"
                            | "window/logMessage"
                            | "telemetry/event"
                            | "$/progress"
                    );
                if self.phase != Phase::Ready && !startup_notice {
                    return Err(StateError::WrongPhase);
                }
                // A cancel notification is only classified here. A later typed params
                // adapter can call cancel with the correct origin and exact ID.
                Ok(Observation::Notification)
            }
        }
    }
    fn response(&mut self, flow: Flow, id: &Id, outcome: &Outcome<'_>) -> Observation {
        // Reverse the wire direction to find the originating request ledger.
        if matches!(id, Id::String(value) if value.len() > MAX_ID_BYTES) {
            return Observation::UnknownResponse;
        }
        let key = Key {
            origin: flow.reverse(),
            id: id.clone(),
        };
        let Some(pending) = self.pending.remove(&key) else {
            return if self.seen.contains(&key) {
                Observation::LateResponse
            } else {
                Observation::UnknownResponse
            };
        };
        let reply = match outcome {
            Outcome::Failure(_) => Reply::Error,
            Outcome::Success(raw) => match pending.kind {
                RequestKind::Initialize => match parse_initialize_result(raw) {
                    Ok(encoding) => {
                        self.encoding = Some(encoding);
                        Reply::Success
                    }
                    Err(_) => {
                        self.encoding = None;
                        Reply::InvalidLifecycleResult
                    }
                },
                RequestKind::Shutdown if raw.get() != "null" => Reply::InvalidLifecycleResult,
                _ => Reply::Success,
            },
        };
        match pending.kind {
            // Selected capability schema validated, not authority to use unvalidated capabilities.
            RequestKind::Initialize => {
                self.phase = if reply == Reply::Success {
                    Phase::AwaitInitialized
                } else {
                    Phase::Failed
                }
            }
            RequestKind::Shutdown => {
                self.phase = if reply == Reply::Success {
                    Phase::AwaitExit
                } else {
                    Phase::Failed
                }
            }
            RequestKind::Ordinary => {}
        }
        Observation::Matched {
            kind: pending.kind,
            reply,
        }
    }

    /// Local abandonment only. Does not imply that a peer accepted cancellation.
    /// Exact ID remains retired on this connection, preventing late-response aliasing.
    pub fn cancel(&mut self, origin: Flow, id: &Id) -> Cancel {
        if matches!(id, Id::String(value) if value.len() > MAX_ID_BYTES) {
            return Cancel::Unknown;
        }
        let key = Key {
            origin,
            id: id.clone(),
        };
        if let Some(pending) = self.pending.remove(&key) {
            self.abandon_kind(pending.kind);
            Cancel::Abandoned(pending.kind)
        } else if self.seen.contains(&key) {
            Cancel::AlreadyRetired
        } else {
            Cancel::Unknown
        }
    }
    /// Observe actual transport closure, without inventing a protocol exit or remote cancellation.
    pub fn transport_closed(&mut self) -> TransportClosure {
        let after_protocol_exit = self.phase == Phase::Exited;
        if !after_protocol_exit {
            self.phase = Phase::TransportClosed;
        }
        TransportClosure {
            after_protocol_exit,
            abandoned: collect(self.pending.drain()),
        }
    }
    /// Advance an explicit caller clock; expires at deadline <= tick. Deterministic
    /// admission-order output, independent of hash iteration. No timers/tasks started.
    pub fn advance(&mut self, tick: u64) -> Result<Vec<Abandonment>, StateError> {
        if tick < self.now {
            return Err(StateError::ClockReversed);
        }
        self.now = tick;
        let keys: Vec<Key> = self
            .pending
            .iter()
            .filter(|(_, p)| p.deadline <= tick)
            .map(|(key, _)| key.clone())
            .collect();
        let mut expired = Vec::with_capacity(keys.len());
        for key in keys {
            if let Some(pending) = self.pending.remove(&key) {
                self.abandon_kind(pending.kind);
                expired.push((key, pending));
            }
        }
        Ok(collect(expired.into_iter()))
    }
    fn abandon_kind(&mut self, kind: RequestKind) {
        if kind != RequestKind::Ordinary {
            self.phase = Phase::Failed;
        }
    }
}
fn no_deadline(deadline: Option<u64>) -> Result<(), StateError> {
    if deadline.is_some() {
        Err(StateError::UnexpectedDeadline)
    } else {
        Ok(())
    }
}
fn collect(iter: impl Iterator<Item = (Key, Pending)>) -> Vec<Abandonment> {
    let mut entries: Vec<_> = iter.collect();
    entries.sort_unstable_by_key(|(_, pending)| pending.order);
    entries
        .into_iter()
        .map(|(key, pending)| Abandonment {
            origin: key.origin,
            id: key.id,
            kind: pending.kind,
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::jsonrpc::parse;
    const C: Flow = Flow::ClientToServer;
    const S: Flow = Flow::ServerToClient;
    fn observe(
        tracker: &mut Tracker,
        flow: Flow,
        body: &str,
        deadline: Option<u64>,
    ) -> Result<Observation, StateError> {
        tracker.observe(flow, &parse(body).unwrap(), deadline)
    }
    fn request(
        tracker: &mut Tracker,
        flow: Flow,
        id: &str,
        method: &str,
        deadline: u64,
    ) -> Result<Observation, StateError> {
        observe(
            tracker,
            flow,
            &format!(r#"{{"jsonrpc":"2.0","id":{id},"method":"{method}"}}"#),
            Some(deadline),
        )
    }
    fn response(
        tracker: &mut Tracker,
        flow: Flow,
        id: &str,
        result: &str,
    ) -> Result<Observation, StateError> {
        observe(
            tracker,
            flow,
            &format!(r#"{{"jsonrpc":"2.0","id":{id},"result":{result}}}"#),
            None,
        )
    }
    fn notify(tracker: &mut Tracker, flow: Flow, method: &str) -> Result<Observation, StateError> {
        observe(
            tracker,
            flow,
            &format!(r#"{{"jsonrpc":"2.0","method":"{method}"}}"#),
            None,
        )
    }
    fn ready() -> Tracker {
        let mut t = Tracker::new();
        assert!(matches!(
            request(&mut t, C, "0", "initialize", 10),
            Ok(Observation::Admitted(RequestKind::Initialize))
        ));
        assert!(matches!(
            response(&mut t, S, "0", r#"{"capabilities":{}}"#),
            Ok(Observation::Matched {
                kind: RequestKind::Initialize,
                reply: Reply::Success
            })
        ));
        assert!(matches!(
            notify(&mut t, C, "initialized"),
            Ok(Observation::Initialized)
        ));
        assert_eq!(t.phase(), Phase::Ready);
        t
    }
    #[test]
    fn lifecycle_and_quiescent_shutdown() {
        let mut t = Tracker::new();
        assert_eq!(t.phase(), Phase::New);
        assert!(matches!(
            request(&mut t, C, "1", "hover", 10),
            Err(StateError::WrongPhase)
        ));
        assert!(matches!(
            request(&mut t, S, "0", "initialize", 10),
            Err(StateError::WrongDirection)
        ));
        assert!(matches!(
            notify(&mut t, C, "initialized"),
            Err(StateError::WrongPhase)
        ));
        request(&mut t, C, "0", "initialize", 10).unwrap();
        assert_eq!(t.phase(), Phase::Initializing);
        assert!(matches!(
            notify(&mut t, S, "window/logMessage"),
            Ok(Observation::Notification)
        ));
        assert_eq!(t.pending_count(), 1);
        response(&mut t, S, "0", r#"{"capabilities":{}}"#).unwrap();
        assert_eq!(t.phase(), Phase::AwaitInitialized);
        assert!(matches!(
            request(&mut t, C, "1", "hover", 10),
            Err(StateError::WrongPhase)
        ));
        notify(&mut t, C, "initialized").unwrap();
        request(&mut t, C, "1", "hover", 10).unwrap();
        assert!(matches!(
            request(&mut t, C, "2", "shutdown", 10),
            Err(StateError::WrongPhase)
        ));
        response(&mut t, S, "1", "null").unwrap();
        request(&mut t, C, "2", "shutdown", 10).unwrap();
        assert_eq!(t.phase(), Phase::ShuttingDown);
        assert!(matches!(
            request(&mut t, C, "3", "hover", 10),
            Err(StateError::WrongPhase)
        ));
        response(&mut t, S, "2", "null").unwrap();
        assert_eq!(t.phase(), Phase::AwaitExit);
        assert!(
            matches!(notify(&mut t,C,"exit"),Ok(Observation::Exit{clean:true,abandoned}) if abandoned.is_empty())
        );
        assert_eq!(t.phase(), Phase::Exited);
    }
    #[test]
    fn direction_exact_id_and_non_consuming_messages() {
        let mut t = ready();
        request(&mut t, C, "1", "hover", 10).unwrap();
        request(&mut t, S, "1", "workspace/configuration", 10).unwrap();
        request(&mut t, C, "\"1\"", "references", 10).unwrap();
        assert!(matches!(
            notify(&mut t, S, "$/unknown"),
            Ok(Observation::Notification)
        ));
        assert!(matches!(
            observe(
                &mut t,
                S,
                r#"{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"fixture"}}"#,
                None
            ),
            Ok(Observation::UncorrelatedError)
        ));
        assert!(matches!(
            response(&mut t, S, "2", "null"),
            Ok(Observation::UnknownResponse)
        ));
        assert_eq!(t.pending_count(), 3);
        assert!(matches!(
            response(&mut t, C, "1", "null"),
            Ok(Observation::Matched {
                kind: RequestKind::Ordinary,
                reply: Reply::Success
            })
        ));
        assert_eq!(t.pending_count(), 2);
        assert!(matches!(
            response(&mut t, C, "1", "null"),
            Ok(Observation::LateResponse)
        ));
        assert_eq!(t.pending_count(), 2);
        response(&mut t, S, "\"1\"", "null").unwrap();
        assert_eq!(t.pending_count(), 1);
        response(&mut t, S, "1", "null").unwrap();
        assert_eq!(t.pending_count(), 0);
    }
    #[test]
    fn cancellation_and_deadline_never_alias_new_request() {
        let mut t = ready();
        request(&mut t, C, "1", "hover", 5).unwrap();
        request(&mut t, C, "2", "hover", 7).unwrap();
        request(&mut t, C, "3", "hover", 7).unwrap();
        assert!(matches!(
            request(&mut t, C, "1", "hover", 6),
            Err(StateError::DuplicateId)
        ));
        assert_eq!(
            t.cancel(C, &Id::Number(1)),
            Cancel::Abandoned(RequestKind::Ordinary)
        );
        assert_eq!(t.cancel(C, &Id::Number(1)), Cancel::AlreadyRetired);
        assert!(matches!(
            request(&mut t, C, "1", "hover", 6),
            Err(StateError::DuplicateId)
        ));
        assert!(matches!(
            response(&mut t, S, "1", "null"),
            Ok(Observation::LateResponse)
        ));
        assert!(t.advance(6).unwrap().is_empty());
        assert!(matches!(t.advance(5), Err(StateError::ClockReversed)));
        let expired = t.advance(7).unwrap();
        assert_eq!(expired.len(), 2);
        assert!(expired[0].id == Id::Number(2));
        assert!(expired[1].id == Id::Number(3));
        assert!(matches!(
            request(&mut t, C, "2", "hover", 9),
            Err(StateError::DuplicateId)
        ));
        request(&mut t, C, "4", "hover", 9).unwrap();
        assert!(matches!(
            response(&mut t, S, "2", "null"),
            Ok(Observation::LateResponse)
        ));
        assert_eq!(t.pending_count(), 1);
        assert!(matches!(
            response(&mut t, S, "4", "null"),
            Ok(Observation::Matched {
                reply: Reply::Success,
                ..
            })
        ));
    }
    #[test]
    fn failed_abandoned_or_invalid_lifecycle_not_ready() {
        let mut t = Tracker::new();
        request(&mut t, C, "0", "initialize", 10).unwrap();
        assert!(matches!(
            response(&mut t, S, "0", "null"),
            Ok(Observation::Matched {
                reply: Reply::InvalidLifecycleResult,
                ..
            })
        ));
        assert_eq!(t.phase(), Phase::Failed);
        assert!(matches!(
            notify(&mut t, C, "initialized"),
            Err(StateError::WrongPhase)
        ));
        let mut t = Tracker::new();
        request(&mut t, C, "0", "initialize", 1).unwrap();
        assert_eq!(t.advance(1).unwrap().len(), 1);
        assert_eq!(t.phase(), Phase::Failed);
        assert!(matches!(
            response(&mut t, S, "0", r#"{"capabilities":{}}"#),
            Ok(Observation::LateResponse)
        ));
        assert_eq!(t.phase(), Phase::Failed);
        let mut t = ready();
        request(&mut t, C, "1", "shutdown", 10).unwrap();
        assert_eq!(
            t.cancel(C, &Id::Number(1)),
            Cancel::Abandoned(RequestKind::Shutdown)
        );
        assert_eq!(t.phase(), Phase::Failed);
        let mut t = ready();
        request(&mut t, C, "1", "shutdown", 10).unwrap();
        assert!(matches!(
            observe(
                &mut t,
                S,
                r#"{"jsonrpc":"2.0","id":1,"error":{"code":-32603,"message":"fixture"}}"#,
                None
            ),
            Ok(Observation::Matched {
                reply: Reply::Error,
                ..
            })
        ));
        assert_eq!(t.phase(), Phase::Failed);
    }
    #[test]
    fn early_exit_abandons_exact_pending_without_success() {
        let mut t = ready();
        request(&mut t, C, "1", "references", 10).unwrap();
        request(&mut t, S, "1", "workspace/configuration", 10).unwrap();
        assert!(matches!(
            notify(&mut t, S, "exit"),
            Err(StateError::WrongDirection)
        ));
        assert_eq!(t.pending_count(), 2);
        match notify(&mut t, C, "exit").unwrap() {
            Observation::Exit {
                clean: false,
                abandoned,
            } => {
                assert_eq!(abandoned.len(), 2);
                assert_eq!(abandoned[0].origin, C);
                assert!(abandoned[0].id == Id::Number(1));
                assert_eq!(abandoned[1].origin, S);
            }
            _ => panic!("not an early exit"),
        }
        assert_eq!(t.phase(), Phase::Exited);
        assert_eq!(t.pending_count(), 0);
        assert!(matches!(
            response(&mut t, S, "1", "null"),
            Ok(Observation::LateResponse)
        ));
    }
    #[test]
    fn bounded_pending_and_connection_ids() {
        let mut t = ready();
        for i in 1..=MAX_PENDING {
            request(&mut t, C, &i.to_string(), "hover", 10).unwrap();
        }
        assert_eq!(t.pending_count(), MAX_PENDING);
        assert!(matches!(
            request(&mut t, C, "99999", "hover", 10),
            Err(StateError::PendingLimit)
        ));
        assert_eq!(t.seen_count(), MAX_PENDING + 1);
        assert_eq!(t.advance(10).unwrap().len(), MAX_PENDING);
        for i in (MAX_PENDING + 1)..(MAX_CONNECTION_REQUESTS - 1) {
            request(&mut t, C, &i.to_string(), "hover", 11).unwrap();
            response(&mut t, S, &i.to_string(), "null").unwrap();
        }
        assert_eq!(t.seen_count(), MAX_CONNECTION_REQUESTS - 1);
        assert_eq!(t.pending_count(), 0);
        assert!(matches!(
            request(&mut t, C, "99999", "hover", 11),
            Err(StateError::ConnectionLimit)
        ));
        assert!(matches!(
            request(&mut t, C, "99999", "hover", 10),
            Err(StateError::ExpiredDeadline)
        ));
        request(&mut t, C, "99999", "shutdown", 11).unwrap();
        assert_eq!(t.seen_count(), MAX_CONNECTION_REQUESTS);
        response(&mut t, S, "99999", "null").unwrap();
        assert!(matches!(
            notify(&mut t, C, "exit"),
            Ok(Observation::Exit { clean: true, .. })
        ));
        assert_eq!(Tracker::new().seen_count(), 0);
    }
    #[test]
    fn transport_closure_never_fabricates_protocol_exit() {
        let mut t = ready();
        request(&mut t, C, "1", "hover", 10).unwrap();
        request(&mut t, S, "1", "workspace/configuration", 10).unwrap();
        let closed = t.transport_closed();
        assert!(!closed.after_protocol_exit);
        assert_eq!(closed.abandoned.len(), 2);
        assert_eq!(closed.abandoned[0].origin, C);
        assert!(closed.abandoned[0].id == Id::Number(1));
        assert_eq!(closed.abandoned[1].origin, S);
        assert_eq!(t.phase(), Phase::TransportClosed);
        assert_eq!(t.pending_count(), 0);
        assert!(matches!(
            notify(&mut t, C, "exit"),
            Err(StateError::WrongPhase)
        ));
        assert!(matches!(
            response(&mut t, S, "1", "null"),
            Err(StateError::WrongPhase)
        ));
        assert!(t.transport_closed().abandoned.is_empty());
        let mut t = ready();
        request(&mut t, C, "1", "shutdown", 10).unwrap();
        response(&mut t, S, "1", "null").unwrap();
        assert_eq!(t.phase(), Phase::AwaitExit);
        let closed = t.transport_closed();
        assert!(!closed.after_protocol_exit);
        assert!(closed.abandoned.is_empty());
        assert_eq!(t.phase(), Phase::TransportClosed);
        let mut t = ready();
        request(&mut t, C, "1", "shutdown", 10).unwrap();
        response(&mut t, S, "1", "null").unwrap();
        assert!(matches!(
            notify(&mut t, C, "exit"),
            Ok(Observation::Exit { clean: true, .. })
        ));
        let closed = t.transport_closed();
        assert!(closed.after_protocol_exit);
        assert!(closed.abandoned.is_empty());
        assert_eq!(t.phase(), Phase::Exited);
    }
    #[test]
    fn initialize_requires_capabilities_and_selects_encoding() {
        for result in [
            "{}",
            r#"{"capabilities":null}"#,
            r#"{"capabilities":{"positionEncoding":"other"}}"#,
        ] {
            let mut t = Tracker::new();
            request(&mut t, C, "0", "initialize", 10).unwrap();
            assert!(matches!(
                response(&mut t, S, "0", result),
                Ok(Observation::Matched {
                    reply: Reply::InvalidLifecycleResult,
                    ..
                })
            ));
            assert_eq!(t.phase(), Phase::Failed);
            assert_eq!(t.negotiated_encoding(), None);
        }
        let mut t = Tracker::new();
        request(&mut t, C, "0", "initialize", 10).unwrap();
        response(
            &mut t,
            S,
            "0",
            r#"{"capabilities":{"positionEncoding":"utf-8"}}"#,
        )
        .unwrap();
        assert_eq!(t.phase(), Phase::AwaitInitialized);
        assert_eq!(t.negotiated_encoding(), Some(PositionEncoding::Utf8));
        assert_eq!(ready().negotiated_encoding(), Some(PositionEncoding::Utf16));
    }
}
