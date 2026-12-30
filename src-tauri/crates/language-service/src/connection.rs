//! Owned client-side LSP protocol connection, not a transport launcher or dispatcher.
//! One exact caller-owned epoch, one admitted write at a time. Confirming a write is
//! only the caller's report of complete transport write, never peer acceptance.
//! Failed/partial writes or invalid input close the connection; no automatic replay.
use crate::{
    documents::{
        client_encoding_offer, validate_initialized_params, DocumentEvent, Documents,
        PositionEncoding, SchemaError,
    },
    encode,
    jsonrpc::{parse, Id, Message, Outcome, ParseError},
    lifecycle::{
        Abandonment, Cancel, Flow, Observation, Phase, Reply, RequestKind, StateError, Tracker,
        TransportClosure,
    },
    query::{self, QueryCapabilities, QueryContext, QueryDisposition, QueryError, QueryKind},
    Decoder, FrameError,
};
use std::{collections::HashMap, fmt, num::NonZeroU64};
pub const MAX_INGRESS_CHUNK: usize = 64 * 1024;
pub const MAX_INGRESS_EVENTS: usize = 128;
const C: Flow = Flow::ClientToServer;
const S: Flow = Flow::ServerToClient;
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionError {
    WrongEpoch,
    Closed,
    WritePending,
    WrongTicket,
    TicketExhausted,
    UnsupportedOutgoing,
    UnsupportedIncoming,
    InvalidParams,
    EncodingNotOffered,
    InvalidLifecycleReply,
    ChunkTooLarge,
    EventLimit,
    Frame(FrameError),
    Json(ParseError),
    Lifecycle(StateError),
    Document(SchemaError),
    Query(QueryError),
    QueryState,
}
/// No raw payload, IDs, method strings or document contents in diagnostics.
pub struct ClosedFailure {
    pub reason: SessionError,
    pub closure: TransportClosure,
}
impl fmt::Debug for ClosedFailure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ClosedFailure")
            .field("reason", &self.reason)
            .field("after_protocol_exit", &self.closure.after_protocol_exit)
            .field("unresolved_count", &self.closure.abandoned.len())
            .finish()
    }
}
pub enum Inbound {
    Response {
        id: Id,
        observation: Observation,
    },
    Query {
        id: Id,
        context: QueryContext,
        disposition: QueryDisposition,
    },
    Notification,
    Diagnostics(DocumentEvent),
    UncorrelatedError,
}
pub struct IngestBatch {
    pub events: Vec<Inbound>,
    pub terminal: Option<ClosedFailure>,
}
pub struct PreparedFrame {
    ticket: u64,
    bytes: Vec<u8>,
}
impl PreparedFrame {
    pub fn ticket(&self) -> u64 {
        self.ticket
    }
    pub fn bytes(&self) -> &[u8] {
        &self.bytes
    }
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WriteConfirmation {
    Recorded,
    Document(DocumentEvent),
    ExitRecorded,
}
struct PendingWrite {
    ticket: u64,
    confirmation: WriteConfirmation,
}
pub struct InputEnd {
    pub closure: TransportClosure,
    pub error: Option<SessionError>,
}

pub struct Connection {
    epoch: NonZeroU64,
    decoder: Decoder,
    tracker: Tracker,
    documents: Option<Documents>,
    offered: [bool; 3],
    hierarchical_symbols_offered: bool,
    capabilities: QueryCapabilities,
    queries: HashMap<Id, QueryContext>,
    pending: Option<PendingWrite>,
    next_ticket: u64,
    closed: bool,
}
impl Connection {
    pub fn new(epoch: NonZeroU64) -> Self {
        Self {
            epoch,
            decoder: Decoder::new(),
            tracker: Tracker::new(),
            documents: None,
            offered: [false; 3],
            hierarchical_symbols_offered: false,
            capabilities: QueryCapabilities::default(),
            queries: HashMap::new(),
            pending: None,
            next_ticket: 1,
            closed: false,
        }
    }
    fn check(&self, epoch: NonZeroU64) -> Result<(), SessionError> {
        if epoch != self.epoch {
            Err(SessionError::WrongEpoch)
        } else if self.closed {
            Err(SessionError::Closed)
        } else {
            Ok(())
        }
    }
    fn idle_write(&self) -> Result<(), SessionError> {
        if self.pending.is_some() {
            Err(SessionError::WritePending)
        } else {
            Ok(())
        }
    }
    /// Local admission state; during a pending write it is not a transport receipt.
    pub fn admitted_phase(&self) -> Phase {
        self.tracker.phase()
    }
    pub fn pending_request_count(&self) -> usize {
        self.tracker.pending_count()
    }
    pub fn pending_write(&self) -> bool {
        self.pending.is_some()
    }
    pub fn is_closed(&self) -> bool {
        self.closed
    }
    pub fn document_text(&self, epoch: NonZeroU64, uri: &str) -> Option<&str> {
        if self.check(epoch).is_err()
            || self.pending.is_some()
            || self.tracker.phase() != Phase::Ready
        {
            return None;
        }
        self.documents.as_ref()?.text(epoch, uri)
    }
    /// Explicit caller clock. While a write is outstanding the caller owns its
    /// write deadline and must report failure if incomplete; never auto-resend.
    pub fn advance(
        &mut self,
        epoch: NonZeroU64,
        tick: u64,
    ) -> Result<Vec<Abandonment>, SessionError> {
        self.check(epoch)?;
        self.idle_write()?;
        let expired = self
            .tracker
            .advance(tick)
            .map_err(SessionError::Lifecycle)?;
        for item in &expired {
            if item.origin == C {
                self.queries.remove(&item.id);
            }
        }
        Ok(expired)
    }
    /// Local abandonment only; no peer cancellation or effect inferred.
    pub fn cancel_query(&mut self, epoch: NonZeroU64, id: &Id) -> Result<Cancel, SessionError> {
        self.check(epoch)?;
        self.idle_write()?;
        if !self.queries.contains_key(id) {
            return Ok(Cancel::Unknown);
        }
        let outcome = self.tracker.cancel(C, id);
        if outcome != Cancel::Abandoned(RequestKind::Ordinary) {
            return Err(SessionError::QueryState);
        }
        self.queries.remove(id);
        Ok(outcome)
    }
    pub fn pending_query_count(&self) -> usize {
        self.queries.len()
    }
    /// Delayed consumers must recheck; never permission to open or render.
    pub fn query_is_current(&self, epoch: NonZeroU64, context: &QueryContext) -> bool {
        self.check(epoch).is_ok()
            && epoch == context.epoch()
            && self.pending.is_none()
            && self.tracker.phase() == Phase::Ready
            && self
                .documents
                .as_ref()
                .is_some_and(|docs| context.current(docs))
    }
    /// Admit only typed lifecycle, document sync and read-only query profile. No arbitrary
    /// application methods, tools, server requests or real transport are executed.
    /// Validation/encoding precedes admission; returned bytes are NOT sent here.
    pub fn prepare_outgoing(
        &mut self,
        epoch: NonZeroU64,
        body: &str,
        deadline: Option<u64>,
    ) -> Result<PreparedFrame, SessionError> {
        self.check(epoch)?;
        self.idle_write()?;
        let message = parse(body).map_err(SessionError::Json)?;
        let ticket = self.next_ticket;
        let next = ticket.checked_add(1).ok_or(SessionError::TicketExhausted)?;
        let bytes = encode(body).map_err(SessionError::Frame)?;
        let mut confirmation = WriteConfirmation::Recorded;
        match &message {
            Message::Request { id, method, params } => {
                let mut context = None;
                let mut hierarchy_offer = None;
                let offer = match method.as_str() {
                    "initialize" => {
                        let params = params.ok_or(SessionError::InvalidParams)?;
                        let encodings =
                            client_encoding_offer(params).map_err(SessionError::Document)?;
                        hierarchy_offer = Some(
                            query::client_hierarchy_offer(params).map_err(SessionError::Query)?,
                        );
                        Some(encodings)
                    }
                    "shutdown" => {
                        if params.is_some() {
                            return Err(SessionError::InvalidParams);
                        }
                        None
                    }
                    "textDocument/hover"
                    | "textDocument/definition"
                    | "textDocument/declaration"
                    | "textDocument/typeDefinition"
                    | "textDocument/implementation"
                    | "textDocument/references"
                    | "textDocument/documentHighlight"
                    | "textDocument/diagnostic"
                    | "textDocument/documentSymbol"
                    | "textDocument/prepareCallHierarchy"
                    | "callHierarchy/incomingCalls"
                    | "callHierarchy/outgoingCalls"
                    | "textDocument/prepareRename"
                    | "textDocument/foldingRange" => {
                        if self.tracker.phase() != Phase::Ready {
                            return Err(SessionError::Lifecycle(StateError::WrongPhase));
                        }
                        let kind = match method.as_str() {
                            "textDocument/hover" => QueryKind::Hover,
                            "textDocument/definition" => QueryKind::Definition,
                            "textDocument/declaration" => QueryKind::Declaration,
                            "textDocument/typeDefinition" => QueryKind::TypeDefinition,
                            "textDocument/implementation" => QueryKind::Implementation,
                            "textDocument/references" => QueryKind::References,
                            "textDocument/documentHighlight" => QueryKind::DocumentHighlight,
                            "textDocument/diagnostic" => QueryKind::Diagnostic,
                            "textDocument/prepareCallHierarchy" => QueryKind::PrepareCallHierarchy,
                            "callHierarchy/incomingCalls" => QueryKind::CallHierarchyIncomingCalls,
                            "callHierarchy/outgoingCalls" => QueryKind::CallHierarchyOutgoingCalls,
                            "textDocument/prepareRename" => QueryKind::PrepareRename,
                            "textDocument/foldingRange" => QueryKind::FoldingRange,
                            _ => QueryKind::DocumentSymbol,
                        };
                        if !self.capabilities.supports(kind)
                            || (kind == QueryKind::DocumentSymbol
                                && !self.hierarchical_symbols_offered)
                        {
                            return Err(SessionError::UnsupportedOutgoing);
                        }
                        let docs = self.documents.as_ref().ok_or(SessionError::QueryState)?;
                        let encoding = self
                            .tracker
                            .negotiated_encoding()
                            .ok_or(SessionError::QueryState)?;
                        context = Some(
                            query::admit(
                                kind,
                                self.epoch,
                                encoding,
                                docs,
                                params.ok_or(SessionError::InvalidParams)?,
                            )
                            .map_err(SessionError::Query)?,
                        );
                        None
                    }
                    _ => return Err(SessionError::UnsupportedOutgoing),
                };
                self.tracker
                    .observe(C, &message, deadline)
                    .map_err(SessionError::Lifecycle)?;
                if let Some(offer) = offer {
                    self.offered = offer;
                }
                if let Some(value) = hierarchy_offer {
                    self.hierarchical_symbols_offered = value;
                }
                if let Some(context) = context {
                    self.queries.insert(id.clone(), context);
                }
            }
            Message::Notification { method, params } => match method.as_str() {
                "initialized" => {
                    validate_initialized_params(params.ok_or(SessionError::InvalidParams)?)
                        .map_err(SessionError::Document)?;
                    self.tracker
                        .observe(C, &message, deadline)
                        .map_err(SessionError::Lifecycle)?;
                }
                "textDocument/didOpen" | "textDocument/didChange" | "textDocument/didClose" => {
                    // Tracker observes ordinary Ready notification without mutating
                    // request/lifecycle state. The document operation independently
                    // validates/commits atomically. Rejection creates no write ticket.
                    self.tracker
                        .observe(C, &message, deadline)
                        .map_err(SessionError::Lifecycle)?;
                    let docs = self
                        .documents
                        .as_mut()
                        .ok_or(SessionError::InvalidLifecycleReply)?;
                    confirmation = WriteConfirmation::Document(
                        docs.observe(self.epoch, C, &message)
                            .map_err(SessionError::Document)?,
                    );
                }
                "exit" => {
                    if params.is_some() || deadline.is_some() {
                        return Err(SessionError::InvalidParams);
                    }
                    if self.tracker.phase() != Phase::AwaitExit || self.tracker.pending_count() != 0
                    {
                        return Err(SessionError::Lifecycle(StateError::WrongPhase));
                    }
                    // No Tracker Exit until actual transport write is confirmed.
                    confirmation = WriteConfirmation::ExitRecorded;
                }
                _ => return Err(SessionError::UnsupportedOutgoing),
            },
            _ => return Err(SessionError::UnsupportedOutgoing),
        }
        self.next_ticket = next;
        self.pending = Some(PendingWrite {
            ticket,
            confirmation,
        });
        Ok(PreparedFrame { ticket, bytes })
    }
    /// Caller reports that the exact prepared frame was written completely. No
    /// peer acknowledgment inferred. Wrong epoch/ticket cannot advance admission.
    pub fn confirm_written(
        &mut self,
        epoch: NonZeroU64,
        ticket: u64,
    ) -> Result<WriteConfirmation, SessionError> {
        self.check(epoch)?;
        let pending = self
            .pending
            .as_ref()
            .filter(|p| p.ticket == ticket)
            .ok_or(SessionError::WrongTicket)?;
        let confirmation = pending.confirmation;
        if confirmation == WriteConfirmation::ExitRecorded {
            // No input/advance/new admission permitted while this ticket was pending.
            let message = Message::Notification {
                method: "exit".into(),
                params: None,
            };
            self.tracker
                .observe(C, &message, None)
                .map_err(SessionError::Lifecycle)?;
            debug_assert_eq!(self.tracker.phase(), Phase::Exited);
        }
        self.pending = None;
        Ok(confirmation)
    }
    /// Exact prepared write failed, including partial/uncertain transport effect.
    /// Pending requests are unresolved and local document state is discarded.
    pub fn write_failed(
        &mut self,
        epoch: NonZeroU64,
        ticket: u64,
    ) -> Result<TransportClosure, SessionError> {
        self.check(epoch)?;
        if !self.pending.as_ref().is_some_and(|p| p.ticket == ticket) {
            return Err(SessionError::WrongTicket);
        }
        Ok(self.close())
    }
    fn close(&mut self) -> TransportClosure {
        self.closed = true;
        self.pending = None;
        self.documents = None;
        self.queries.clear();
        self.capabilities = QueryCapabilities::default();
        self.hierarchical_symbols_offered = false;
        // Release buffered input; closed connection can never be reused.
        self.decoder = Decoder::new();
        self.tracker.transport_closed()
    }
    pub fn transport_lost(&mut self, epoch: NonZeroU64) -> Result<TransportClosure, SessionError> {
        self.check(epoch)?;
        Ok(self.close())
    }
    /// Actual input EOF. Even clean framing is not a protocol exit unless an
    /// exit write was reported complete; a partial frame is explicitly flagged.
    pub fn finish_input(&mut self, epoch: NonZeroU64) -> Result<InputEnd, SessionError> {
        self.check(epoch)?;
        let error = self.decoder.finish().err().map(SessionError::Frame);
        let closure = self.close();
        Ok(InputEnd { closure, error })
    }
    /// Consume bounded actual incoming S→C bytes. Oversize chunk is refused before
    /// consuming (caller may split). A malformed frame/envelope/type or unsupported
    /// server request terminates; validated prefix observations are returned, but
    /// no later frame is semantically delivered. Typed bounded query results only.
    pub fn ingest(&mut self, epoch: NonZeroU64, bytes: &[u8]) -> Result<IngestBatch, SessionError> {
        self.check(epoch)?;
        self.idle_write()?;
        if bytes.len() > MAX_INGRESS_CHUNK {
            return Err(SessionError::ChunkTooLarge);
        }
        let mut events = Vec::new();
        let mut failed = None;
        let tracker = &mut self.tracker;
        let documents = &mut self.documents;
        let offered = self.offered;
        let capabilities = &mut self.capabilities;
        let queries = &mut self.queries;
        let framed = self.decoder.push(bytes, |body| {
            if failed.is_some() {
                return;
            }
            if events.len() >= MAX_INGRESS_EVENTS {
                failed = Some(SessionError::EventLimit);
                return;
            }
            match incoming(
                epoch,
                tracker,
                documents,
                offered,
                capabilities,
                queries,
                body,
            ) {
                Ok(event) => events.push(event),
                Err(error) => failed = Some(error),
            }
        });
        let reason = failed.or_else(|| framed.err().map(SessionError::Frame));
        let terminal = reason.map(|reason| ClosedFailure {
            reason,
            closure: self.close(),
        });
        Ok(IngestBatch { events, terminal })
    }
}
fn incoming(
    epoch: NonZeroU64,
    tracker: &mut Tracker,
    documents: &mut Option<Documents>,
    offered: [bool; 3],
    capabilities: &mut QueryCapabilities,
    queries: &mut HashMap<Id, QueryContext>,
    body: &str,
) -> Result<Inbound, SessionError> {
    if tracker.phase() == Phase::Exited {
        return Err(SessionError::UnsupportedIncoming);
    }
    let message = parse(body).map_err(SessionError::Json)?;
    match &message {
        // No server-request handling or automatic responses in initial profile.
        Message::Request { .. } => Err(SessionError::UnsupportedIncoming),
        Message::Response { id, outcome } => {
            let observation = tracker
                .observe(S, &message, None)
                .map_err(SessionError::Lifecycle)?;
            if matches!(
                &observation,
                Observation::Matched {
                    reply: Reply::InvalidLifecycleResult,
                    ..
                }
            ) {
                return Err(SessionError::InvalidLifecycleReply);
            }
            if matches!(
                &observation,
                Observation::Matched {
                    kind: RequestKind::Initialize,
                    reply: Reply::Success
                }
            ) {
                let encoding = tracker
                    .negotiated_encoding()
                    .ok_or(SessionError::InvalidLifecycleReply)?;
                let index = match encoding {
                    PositionEncoding::Utf8 => 0,
                    PositionEncoding::Utf16 => 1,
                    PositionEncoding::Utf32 => 2,
                };
                if !offered[index] {
                    return Err(SessionError::EncodingNotOffered);
                }
                let Outcome::Success(raw) = outcome else {
                    return Err(SessionError::InvalidLifecycleReply);
                };
                *capabilities = QueryCapabilities::parse(raw).map_err(SessionError::Query)?;
                *documents = Some(Documents::with_encoding(epoch, encoding));
            }
            if matches!(
                &observation,
                Observation::Matched {
                    kind: RequestKind::Ordinary,
                    ..
                }
            ) {
                let context = queries.remove(id).ok_or(SessionError::QueryState)?;
                let docs = documents.as_ref().ok_or(SessionError::QueryState)?;
                if context.epoch() != epoch {
                    return Err(SessionError::QueryState);
                }
                let disposition = if !context.current(docs) {
                    QueryDisposition::Stale
                } else {
                    match outcome {
                        Outcome::Failure(_) => QueryDisposition::RemoteError,
                        Outcome::Success(raw) => {
                            match query::validate_result(&context, raw, docs) {
                                Ok(result) => QueryDisposition::Fresh(result),
                                Err(error) => QueryDisposition::InvalidResult(error),
                            }
                        }
                    }
                };
                return Ok(Inbound::Query {
                    id: id.clone(),
                    context,
                    disposition,
                });
            }
            Ok(Inbound::Response {
                id: id.clone(),
                observation,
            })
        }
        Message::Notification { method, .. } => {
            if matches!(
                method.as_str(),
                "textDocument/didOpen" | "textDocument/didChange" | "textDocument/didClose"
            ) {
                return Err(SessionError::UnsupportedIncoming);
            }
            tracker
                .observe(S, &message, None)
                .map_err(SessionError::Lifecycle)?;
            if method == "textDocument/publishDiagnostics" {
                let docs = documents
                    .as_mut()
                    .ok_or(SessionError::InvalidLifecycleReply)?;
                return docs
                    .observe(epoch, S, &message)
                    .map(Inbound::Diagnostics)
                    .map_err(SessionError::Document);
            }
            Ok(Inbound::Notification)
        }
        Message::UncorrelatedError(_) => {
            tracker
                .observe(S, &message, None)
                .map_err(SessionError::Lifecycle)?;
            Ok(Inbound::UncorrelatedError)
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::documents::DiagnosticObservation;
    const URI: &str = "fixture:///a";
    const INIT: &str = r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"capabilities":{"general":{"positionEncodings":["utf-16","utf-8"]}}}}"#;
    const REPLY: &str =
        r#"{"jsonrpc":"2.0","id":1,"result":{"capabilities":{"positionEncoding":"utf-16"}}}"#;
    const INITIALIZED: &str = r#"{"jsonrpc":"2.0","method":"initialized","params":{}}"#;
    const OPEN: &str = r#"{"jsonrpc":"2.0","method":"textDocument/didOpen","params":{"textDocument":{"uri":"fixture:///a","languageId":"fixture","version":1,"text":"a😀b\r\nc"}}}"#;
    const CHANGE: &str = r#"{"jsonrpc":"2.0","method":"textDocument/didChange","params":{"textDocument":{"uri":"fixture:///a","version":2},"contentChanges":[{"range":{"start":{"line":0,"character":1},"end":{"line":0,"character":3}},"rangeLength":2,"text":"界"}]}}"#;
    const DIAG1: &str = r#"{"jsonrpc":"2.0","method":"textDocument/publishDiagnostics","params":{"uri":"fixture:///a","version":1,"diagnostics":[]}}"#;
    const DIAG2: &str = r#"{"jsonrpc":"2.0","method":"textDocument/publishDiagnostics","params":{"uri":"fixture:///a","version":2,"diagnostics":[]}}"#;
    const SHUTDOWN: &str = r#"{"jsonrpc":"2.0","id":4,"method":"shutdown"}"#;
    const SHUT_REPLY: &str = r#"{"jsonrpc":"2.0","id":4,"result":null}"#;
    const EXIT: &str = r#"{"jsonrpc":"2.0","method":"exit"}"#;
    fn e(n: u64) -> NonZeroU64 {
        NonZeroU64::new(n).unwrap()
    }
    fn write(c: &mut Connection, body: &str, deadline: Option<u64>) -> WriteConfirmation {
        let frame = c.prepare_outgoing(e(1), body, deadline).unwrap();
        assert!(frame.bytes() == encode(body).unwrap().as_slice());
        c.confirm_written(e(1), frame.ticket()).unwrap()
    }
    fn feed(c: &mut Connection, body: &str) -> IngestBatch {
        c.ingest(e(1), &encode(body).unwrap()).unwrap()
    }
    fn ready() -> Connection {
        let mut c = Connection::new(e(1));
        assert_eq!(write(&mut c, INIT, Some(10)), WriteConfirmation::Recorded);
        assert_eq!(c.pending_request_count(), 1);
        let mut events = Vec::new();
        for chunk in encode(REPLY).unwrap().chunks(3) {
            let batch = c.ingest(e(1), chunk).unwrap();
            assert!(batch.terminal.is_none());
            events.extend(batch.events);
        }
        assert!(matches!(
            events.as_slice(),
            [Inbound::Response {
                id: Id::Number(1),
                observation: Observation::Matched {
                    kind: RequestKind::Initialize,
                    reply: Reply::Success
                }
            }]
        ));
        assert_eq!(c.admitted_phase(), Phase::AwaitInitialized);
        write(&mut c, INITIALIZED, None);
        assert_eq!(c.admitted_phase(), Phase::Ready);
        c
    }
    fn await_exit() -> Connection {
        let mut c = ready();
        write(&mut c, SHUTDOWN, Some(10));
        let batch = feed(&mut c, SHUT_REPLY);
        assert!(batch.terminal.is_none());
        assert!(matches!(
            batch.events.as_slice(),
            [Inbound::Response {
                id: Id::Number(4),
                observation: Observation::Matched {
                    kind: RequestKind::Shutdown,
                    reply: Reply::Success
                }
            }]
        ));
        assert_eq!(c.admitted_phase(), Phase::AwaitExit);
        c
    }
    #[test]
    fn framed_lifecycle_document_and_diagnostics() {
        let mut c = ready();
        let open = c.prepare_outgoing(e(1), OPEN, None).unwrap();
        assert_eq!(c.document_text(e(1), URI), None);
        assert_eq!(
            c.confirm_written(e(1), open.ticket()).unwrap(),
            WriteConfirmation::Document(DocumentEvent::Opened)
        );
        assert_eq!(c.document_text(e(1), URI), Some("a😀b\r\nc"));
        let initial = feed(&mut c, DIAG1);
        assert!(matches!(
            initial.events.as_slice(),
            [Inbound::Diagnostics(DocumentEvent::Diagnostics(
                DiagnosticObservation::ObservedCurrent
            ))]
        ));
        let changed = c.prepare_outgoing(e(1), CHANGE, None).unwrap();
        assert_eq!(c.document_text(e(1), URI), None);
        assert_eq!(
            c.confirm_written(e(1), changed.ticket()).unwrap(),
            WriteConfirmation::Document(DocumentEvent::Changed)
        );
        assert_eq!(c.document_text(e(1), URI), Some("a界b\r\nc"));
        let mut wire = encode(DIAG1).unwrap();
        wire.extend(encode(DIAG2).unwrap());
        wire.extend(encode(DIAG2).unwrap());
        let batch = c.ingest(e(1), &wire).unwrap();
        assert!(batch.terminal.is_none());
        assert!(matches!(
            batch.events.as_slice(),
            [
                Inbound::Diagnostics(DocumentEvent::Diagnostics(DiagnosticObservation::Obsolete)),
                Inbound::Diagnostics(DocumentEvent::Diagnostics(
                    DiagnosticObservation::ObservedCurrent
                )),
                Inbound::Diagnostics(DocumentEvent::Diagnostics(DiagnosticObservation::Duplicate))
            ]
        ));
    }
    #[test]
    fn exact_epoch_and_single_ticket_failed_write_unresolved() {
        let mut c = Connection::new(e(1));
        assert!(matches!(
            c.prepare_outgoing(e(2), INIT, Some(10)),
            Err(SessionError::WrongEpoch)
        ));
        let prepared = c.prepare_outgoing(e(1), INIT, Some(10)).unwrap();
        assert!(c.pending_write());
        assert_eq!(c.pending_request_count(), 1);
        assert!(matches!(
            c.prepare_outgoing(e(1), INIT, Some(10)),
            Err(SessionError::WritePending)
        ));
        assert!(matches!(
            c.ingest(e(1), &encode(REPLY).unwrap()),
            Err(SessionError::WritePending)
        ));
        assert!(matches!(
            c.advance(e(1), 10),
            Err(SessionError::WritePending)
        ));
        assert_eq!(
            c.confirm_written(e(2), prepared.ticket()),
            Err(SessionError::WrongEpoch)
        );
        assert_eq!(
            c.confirm_written(e(1), prepared.ticket() + 1),
            Err(SessionError::WrongTicket)
        );
        assert!(matches!(
            c.write_failed(e(1), prepared.ticket() + 1),
            Err(SessionError::WrongTicket)
        ));
        let closed = c.write_failed(e(1), prepared.ticket()).unwrap();
        assert!(!closed.after_protocol_exit);
        assert_eq!(closed.abandoned.len(), 1);
        assert!(closed.abandoned[0].id == Id::Number(1));
        assert_eq!(closed.abandoned[0].origin, C);
        assert!(c.is_closed());
        assert!(matches!(
            c.prepare_outgoing(e(1), INIT, Some(10)),
            Err(SessionError::Closed)
        ));
    }
    #[test]
    fn exit_only_after_write_confirmation_and_actual_eof() {
        let mut c = await_exit();
        let exit = c.prepare_outgoing(e(1), EXIT, None).unwrap();
        assert_eq!(c.admitted_phase(), Phase::AwaitExit);
        let failed = c.write_failed(e(1), exit.ticket()).unwrap();
        assert!(!failed.after_protocol_exit);
        assert_eq!(c.admitted_phase(), Phase::TransportClosed);
        let mut c = await_exit();
        let exit = c.prepare_outgoing(e(1), EXIT, None).unwrap();
        assert_eq!(c.admitted_phase(), Phase::AwaitExit);
        assert_eq!(
            c.confirm_written(e(1), exit.ticket()),
            Ok(WriteConfirmation::ExitRecorded)
        );
        assert_eq!(c.admitted_phase(), Phase::Exited);
        let end = c.finish_input(e(1)).unwrap();
        assert!(end.error.is_none());
        assert!(end.closure.after_protocol_exit);
        assert!(end.closure.abandoned.is_empty());
        let mut c = await_exit();
        let end = c.finish_input(e(1)).unwrap();
        assert!(!end.closure.after_protocol_exit);
        assert!(end.error.is_none());
    }
    #[test]
    fn invalid_local_document_admission_never_changes_revision_or_receipt() {
        let mut c = ready();
        write(&mut c, OPEN, None);
        feed(&mut c, DIAG1);
        let bad = r#"{"jsonrpc":"2.0","method":"textDocument/didChange","params":{"textDocument":{"uri":"fixture:///a","version":2},"contentChanges":[{"range":{"start":{"line":0,"character":1},"end":{"line":0,"character":3}},"text":"x"},{"range":{"start":{"line":0,"character":0},"end":{"line":99,"character":0}},"text":"y"}]}}"#;
        assert!(matches!(
            c.prepare_outgoing(e(1), bad, None),
            Err(SessionError::Document(SchemaError::InvalidRange))
        ));
        assert!(!c.pending_write());
        assert_eq!(c.document_text(e(1), URI), Some("a😀b\r\nc"));
        let batch = feed(&mut c, DIAG1);
        assert!(matches!(
            batch.events.as_slice(),
            [Inbound::Diagnostics(DocumentEvent::Diagnostics(
                DiagnosticObservation::Duplicate
            ))]
        ));
        assert!(matches!(
            c.prepare_outgoing(
                e(1),
                r#"{"jsonrpc":"2.0","id":3,"method":"textDocument/hover","params":{}}"#,
                Some(10)
            ),
            Err(SessionError::UnsupportedOutgoing)
        ));
        assert_eq!(c.pending_request_count(), 0);
        let prepared = c.prepare_outgoing(e(1), CHANGE, None).unwrap();
        let closed = c.write_failed(e(1), prepared.ticket()).unwrap();
        assert!(!closed.after_protocol_exit);
        assert_eq!(c.document_text(e(1), URI), None);
    }
    #[test]
    fn invalid_suffix_only_validated_prefix_and_terminal_no_later_events() {
        let mut c = ready();
        write(&mut c, OPEN, None);
        let mut wire = encode(DIAG1).unwrap();
        wire.extend(encode("{").unwrap());
        wire.extend(encode(DIAG1).unwrap());
        let batch = c.ingest(e(1), &wire).unwrap();
        assert!(matches!(
            batch.events.as_slice(),
            [Inbound::Diagnostics(DocumentEvent::Diagnostics(
                DiagnosticObservation::ObservedCurrent
            ))]
        ));
        let terminal = batch.terminal.unwrap();
        assert_eq!(
            terminal.reason,
            SessionError::Json(ParseError::InvalidObject)
        );
        assert!(!terminal.closure.after_protocol_exit);
        assert!(c.is_closed());
        assert_eq!(c.document_text(e(1), URI), None);
        assert!(matches!(
            c.ingest(e(1), &encode(DIAG1).unwrap()),
            Err(SessionError::Closed)
        ));
    }
    #[test]
    fn timeout_late_unknown_uncorrelated_do_not_complete_new_request() {
        let mut c = Connection::new(e(1));
        write(&mut c, INIT, Some(10));
        let expired = c.advance(e(1), 10).unwrap();
        assert_eq!(expired.len(), 1);
        assert!(expired[0].id == Id::Number(1));
        assert_eq!(c.admitted_phase(), Phase::Failed);
        let batch = feed(&mut c, REPLY);
        assert!(batch.terminal.is_none());
        assert!(matches!(
            batch.events.as_slice(),
            [Inbound::Response {
                id: Id::Number(1),
                observation: Observation::LateResponse
            }]
        ));
        let batch = feed(&mut c, r#"{"jsonrpc":"2.0","id":99,"result":null}"#);
        assert!(matches!(
            batch.events.as_slice(),
            [Inbound::Response {
                id: Id::Number(99),
                observation: Observation::UnknownResponse
            }]
        ));
        let batch = feed(
            &mut c,
            r#"{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"fixture"}}"#,
        );
        assert!(matches!(
            batch.events.as_slice(),
            [Inbound::UncorrelatedError]
        ));
        assert_eq!(c.pending_request_count(), 0);
        assert_eq!(c.admitted_phase(), Phase::Failed);
    }
    #[test]
    fn offered_encoding_and_server_request_closed_without_dispatch() {
        let mut c = Connection::new(e(1));
        let invalid = r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"capabilities":{"general":{"positionEncodings":["utf-8","utf-8"]}}}}"#;
        assert!(matches!(
            c.prepare_outgoing(e(1), invalid, Some(10)),
            Err(SessionError::Document(SchemaError::UnsupportedEncoding))
        ));
        assert_eq!(c.admitted_phase(), Phase::New);
        assert_eq!(c.pending_request_count(), 0);
        let default =
            r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"capabilities":{}}}"#;
        write(&mut c, default, Some(10));
        let batch = feed(
            &mut c,
            r#"{"jsonrpc":"2.0","id":1,"result":{"capabilities":{"positionEncoding":"utf-8"}}}"#,
        );
        assert!(batch.events.is_empty());
        assert_eq!(
            batch.terminal.unwrap().reason,
            SessionError::EncodingNotOffered
        );
        assert!(c.is_closed());
        let mut c = Connection::new(e(1));
        write(&mut c, INIT, Some(10));
        let batch = feed(&mut c, r#"{"jsonrpc":"2.0","id":1,"result":{}}"#);
        assert_eq!(
            batch.terminal.unwrap().reason,
            SessionError::InvalidLifecycleReply
        );
        let mut c = Connection::new(e(1));
        write(&mut c, INIT, Some(10));
        let batch = feed(
            &mut c,
            r#"{"jsonrpc":"2.0","id":99,"method":"workspace/configuration","params":{}}"#,
        );
        let failed = batch.terminal.unwrap();
        assert_eq!(failed.reason, SessionError::UnsupportedIncoming);
        assert_eq!(failed.closure.abandoned.len(), 1);
        assert!(failed.closure.abandoned[0].id == Id::Number(1));
        assert!(batch.events.is_empty());
        let mut c = ready();
        let batch = feed(&mut c, OPEN);
        assert_eq!(
            batch.terminal.unwrap().reason,
            SessionError::UnsupportedIncoming
        );
    }
    #[test]
    fn bounded_input_events_and_truncated_eof() {
        let mut c = ready();
        assert!(matches!(
            c.ingest(e(1), &vec![0; MAX_INGRESS_CHUNK + 1]),
            Err(SessionError::ChunkTooLarge)
        ));
        assert!(!c.is_closed());
        let frame = encode(r#"{"jsonrpc":"2.0","method":"$/unknown"}"#).unwrap();
        let mut wire = Vec::new();
        for _ in 0..=MAX_INGRESS_EVENTS {
            wire.extend_from_slice(&frame);
        }
        assert!(wire.len() <= MAX_INGRESS_CHUNK);
        let batch = c.ingest(e(1), &wire).unwrap();
        assert_eq!(batch.events.len(), MAX_INGRESS_EVENTS);
        assert!(batch
            .events
            .iter()
            .all(|event| matches!(event, Inbound::Notification)));
        assert_eq!(batch.terminal.unwrap().reason, SessionError::EventLimit);
        let mut c = Connection::new(e(1));
        write(&mut c, INIT, Some(10));
        let partial = c.ingest(e(1), b"Content-Length: 10\r\n\r\n{").unwrap();
        assert!(partial.events.is_empty());
        assert!(partial.terminal.is_none());
        let end = c.finish_input(e(1)).unwrap();
        assert_eq!(end.error, Some(SessionError::Frame(FrameError::Truncated)));
        assert!(!end.closure.after_protocol_exit);
        assert_eq!(end.closure.abandoned.len(), 1);
        assert!(end.closure.abandoned[0].id == Id::Number(1));
    }
    #[test]
    fn offered_utf8_is_actually_used_for_incremental_offsets() {
        let mut c = Connection::new(e(1));
        write(&mut c, INIT, Some(10));
        let batch = feed(
            &mut c,
            r#"{"jsonrpc":"2.0","id":1,"result":{"capabilities":{"positionEncoding":"utf-8"}}}"#,
        );
        assert!(batch.terminal.is_none());
        assert!(matches!(
            batch.events.as_slice(),
            [Inbound::Response {
                id: Id::Number(1),
                observation: Observation::Matched {
                    reply: Reply::Success,
                    ..
                }
            }]
        ));
        write(&mut c, INITIALIZED, None);
        write(&mut c, OPEN, None);
        let wire = r#"{"jsonrpc":"2.0","method":"textDocument/didChange","params":{"textDocument":{"uri":"fixture:///a","version":2},"contentChanges":[{"range":{"start":{"line":0,"character":1},"end":{"line":0,"character":5}},"rangeLength":4,"text":"Q"}]}}"#;
        assert_eq!(
            write(&mut c, wire, None),
            WriteConfirmation::Document(DocumentEvent::Changed)
        );
        assert_eq!(c.document_text(e(1), URI), Some("aQb\r\nc"));
    }
    fn query_ready() -> Connection {
        let mut c = Connection::new(e(1));
        write(&mut c, INIT, Some(10));
        let batch = feed(
            &mut c,
            r#"{"jsonrpc":"2.0","id":1,"result":{"capabilities":{"positionEncoding":"utf-16","hoverProvider":true,"definitionProvider":{"workDoneProgress":false}}}}"#,
        );
        assert!(batch.terminal.is_none());
        write(&mut c, INITIALIZED, None);
        write(&mut c, OPEN, None);
        c
    }
    fn prepare_query(
        c: &mut Connection,
        id: &str,
        method: &str,
        uri: &str,
        character: u32,
        deadline: u64,
    ) -> Result<PreparedFrame, SessionError> {
        let body = format!(
            r#"{{"jsonrpc":"2.0","id":{id},"method":"{method}","params":{{"textDocument":{{"uri":"{uri}"}},"position":{{"line":0,"character":{character}}}}}}}"#
        );
        c.prepare_outgoing(e(1), &body, Some(deadline))
    }
    fn start_query(c: &mut Connection, id: &str, method: &str, deadline: u64) {
        let frame = prepare_query(c, id, method, URI, 1, deadline).unwrap();
        assert_eq!(
            c.confirm_written(e(1), frame.ticket()),
            Ok(WriteConfirmation::Recorded)
        );
    }
    fn query_reply(c: &mut Connection, id: &str, result: &str) -> IngestBatch {
        feed(
            c,
            &format!(r#"{{"jsonrpc":"2.0","id":{id},"result":{result}}}"#),
        )
    }
    #[test]
    fn typed_hover_definition_exact_ids_and_consumer_recheck() {
        use crate::query::{HoverTextKind, QueryResult};
        let mut c = query_ready();
        start_query(&mut c, "2", "textDocument/hover", 10);
        start_query(&mut c, "\"2\"", "textDocument/definition", 10);
        assert_eq!(c.pending_query_count(), 2);
        let orphan = query_reply(&mut c, "99", "null");
        assert!(matches!(
            orphan.events.as_slice(),
            [Inbound::Response {
                observation: Observation::UnknownResponse,
                ..
            }]
        ));
        let result = r#"{"contents":{"kind":"markdown","value":"fixture **hover**"},"range":{"start":{"line":0,"character":1},"end":{"line":0,"character":3}}}"#;
        let mut batch = query_reply(&mut c, "2", result);
        assert!(batch.terminal.is_none());
        let context = match batch.events.pop().unwrap() {
            Inbound::Query {
                id: Id::Number(2),
                context,
                disposition: QueryDisposition::Fresh(QueryResult::Hover(hover)),
            } => {
                assert_eq!(hover.kind, HoverTextKind::Markdown);
                assert_eq!(hover.text, "fixture **hover**");
                assert_eq!(hover.range.unwrap().end.character, 3);
                assert_eq!(context.revision(), 1);
                context
            }
            _ => panic!("expected typed hover"),
        };
        assert!(c.query_is_current(e(1), &context));
        assert!(!c.query_is_current(e(2), &context));
        assert_eq!(c.pending_query_count(), 1);
        let result = r#"[{"uri":"fixture:///a","range":{"start":{"line":0,"character":1},"end":{"line":0,"character":3}}},{"uri":"fixture:///other","range":{"start":{"line":10,"character":0},"end":{"line":10,"character":1}}}]"#;
        let batch = query_reply(&mut c, "\"2\"", result);
        match batch.events.as_slice() {
            [Inbound::Query {
                id: Id::String(id),
                context,
                disposition: QueryDisposition::Fresh(QueryResult::Definitions(locations)),
            }] => {
                assert_eq!(id, "2");
                assert_eq!(context.kind(), QueryKind::Definition);
                assert_eq!(locations.len(), 2);
                assert!(locations[0].source_range_verified);
                assert!(!locations[1].source_range_verified);
            }
            _ => panic!("expected typed locations"),
        }
        assert_eq!(c.pending_query_count(), 0);
        write(&mut c, CHANGE, None);
        assert!(!c.query_is_current(e(1), &context));
    }
    #[test]
    fn query_stale_changed_and_closed_reopened_discards_content() {
        let mut c = query_ready();
        start_query(&mut c, "2", "textDocument/hover", 10);
        write(&mut c, CHANGE, None);
        let stale = query_reply(
            &mut c,
            "2",
            r#"{"contents":{"kind":"unrecognized","value":"must not surface"}}"#,
        );
        assert!(stale.terminal.is_none());
        assert!(
            matches!(stale.events.as_slice(),[Inbound::Query{context,disposition:QueryDisposition::Stale,..}]if context.revision()==1)
        );
        start_query(&mut c, "3", "textDocument/definition", 10);
        write(
            &mut c,
            r#"{"jsonrpc":"2.0","method":"textDocument/didClose","params":{"textDocument":{"uri":"fixture:///a"}}}"#,
            None,
        );
        write(
            &mut c,
            &OPEN.replace("\"version\":1", "\"version\":3"),
            None,
        );
        let stale = query_reply(&mut c, "3", "null");
        assert!(
            matches!(stale.events.as_slice(),[Inbound::Query{context,disposition:QueryDisposition::Stale,..}]if context.revision()==2)
        );
        assert_eq!(c.pending_query_count(), 0);
    }
    #[test]
    fn query_capability_position_and_open_scope_refuse_before_admission() {
        let mut c = ready();
        write(&mut c, OPEN, None);
        assert!(matches!(
            prepare_query(&mut c, "2", "textDocument/hover", URI, 1, 10),
            Err(SessionError::UnsupportedOutgoing)
        ));
        let mut c = query_ready();
        assert!(matches!(
            prepare_query(&mut c, "2", "textDocument/hover", "fixture:///A", 1, 10),
            Err(SessionError::Query(QueryError::DocumentNotOpen))
        ));
        assert!(matches!(
            prepare_query(&mut c, "2", "textDocument/hover", URI, 2, 10),
            Err(SessionError::Query(QueryError::Position(
                crate::positions::EditError::SplitScalar
            )))
        ));
        let duplicate = r#"{"jsonrpc":"2.0","id":2,"method":"textDocument/hover","params":{"textDocument":{"uri":"fixture:///a"},"position":{"line":0,"character":1,"characte\u0072":2}}}"#;
        assert!(matches!(
            c.prepare_outgoing(e(1), duplicate, Some(10)),
            Err(SessionError::Query(QueryError::Schema(
                SchemaError::InvalidObject
            )))
        ));
        assert!(!c.pending_write());
        assert_eq!(c.pending_query_count(), 0);
        assert_eq!(c.pending_request_count(), 0);
        let mut c = Connection::new(e(1));
        write(&mut c, INIT, Some(10));
        let batch = feed(
            &mut c,
            r#"{"jsonrpc":"2.0","id":1,"result":{"capabilities":{"hoverProvider":null}}}"#,
        );
        assert!(batch.events.is_empty());
        assert_eq!(
            batch.terminal.unwrap().reason,
            SessionError::Query(QueryError::InvalidCapabilities)
        );
    }
    #[test]
    fn query_null_empty_remote_error_and_invalid_results() {
        use crate::query::{QueryResult, MAX_HOVER_BYTES, MAX_LOCATIONS};
        let mut c = query_ready();
        start_query(&mut c, "2", "textDocument/hover", 10);
        let batch = query_reply(&mut c, "2", "null");
        assert!(matches!(
            batch.events.as_slice(),
            [Inbound::Query {
                disposition: QueryDisposition::Fresh(QueryResult::NoResult),
                ..
            }]
        ));
        start_query(&mut c, "3", "textDocument/definition", 10);
        let batch = query_reply(&mut c, "3", "[]");
        assert!(
            matches!(batch.events.as_slice(),[Inbound::Query{disposition:QueryDisposition::Fresh(QueryResult::Definitions(values)),..}]if values.is_empty())
        );
        start_query(&mut c, "4", "textDocument/hover", 10);
        let batch = feed(
            &mut c,
            r#"{"jsonrpc":"2.0","id":4,"error":{"code":-32603,"message":"fixture"}}"#,
        );
        assert!(matches!(
            batch.events.as_slice(),
            [Inbound::Query {
                disposition: QueryDisposition::RemoteError,
                ..
            }]
        ));
        let cases=[
 ("textDocument/hover",r#"{"contents":{"kind":"other","value":"x"}}"#.to_owned()),
 ("textDocument/hover",r#"{"contents":"x","range":{"start":{"line":0,"character":2},"end":{"line":0,"character":3}}}"#.to_owned()),
 ("textDocument/hover",format!(r#"{{"contents":"{}"}}"#,"x".repeat(MAX_HOVER_BYTES+1))),
 ("textDocument/hover",r#"{"contents":{"language":"fixture","value":"x"}}"#.to_owned()),
 ("textDocument/definition",r#"{"uri":"no-scheme","range":{"start":{"line":0,"character":0},"end":{"line":0,"character":1}}}"#.to_owned()),
 ("textDocument/definition",r#"{"uri":"fixture:///other","range":{"start":{"line":1,"character":0},"end":{"line":0,"character":1}}}"#.to_owned()),
 ("textDocument/definition",r#"[{"targetUri":"fixture:///other","targetRange":{"start":{"line":0,"character":0},"end":{"line":0,"character":1}}}]"#.to_owned()),
 ("textDocument/definition",format!("[{}]",vec![r#"{"uri":"fixture:///other","range":{"start":{"line":0,"character":0},"end":{"line":0,"character":1}}}"#;MAX_LOCATIONS+1].join(","))),
 ];
        for (i, (method, result)) in cases.into_iter().enumerate() {
            let id = (i + 5).to_string();
            start_query(&mut c, &id, method, 10);
            let batch = query_reply(&mut c, &id, &result);
            assert!(batch.terminal.is_none());
            assert!(matches!(
                batch.events.as_slice(),
                [Inbound::Query {
                    disposition: QueryDisposition::InvalidResult(_),
                    ..
                }]
            ));
            assert_eq!(c.pending_query_count(), 0);
            assert_eq!(c.admitted_phase(), Phase::Ready);
        }
    }
    #[test]
    fn query_cancel_expiry_late_response_never_completes_another() {
        use crate::query::QueryResult;
        let mut c = query_ready();
        start_query(&mut c, "2", "textDocument/hover", 5);
        start_query(&mut c, "\"2\"", "textDocument/definition", 7);
        assert_eq!(
            c.cancel_query(e(2), &Id::Number(2)),
            Err(SessionError::WrongEpoch)
        );
        assert_eq!(
            c.cancel_query(e(1), &Id::Number(2)),
            Ok(Cancel::Abandoned(RequestKind::Ordinary))
        );
        let late = query_reply(&mut c, "2", "null");
        assert!(matches!(
            late.events.as_slice(),
            [Inbound::Response {
                observation: Observation::LateResponse,
                ..
            }]
        ));
        assert_eq!(c.pending_query_count(), 1);
        assert!(matches!(
            prepare_query(&mut c, "2", "textDocument/hover", URI, 1, 9),
            Err(SessionError::Lifecycle(StateError::DuplicateId))
        ));
        let expired = c.advance(e(1), 7).unwrap();
        assert_eq!(expired.len(), 1);
        assert!(expired[0].id == Id::String("2".into()));
        assert_eq!(c.pending_query_count(), 0);
        start_query(&mut c, "3", "textDocument/hover", 9);
        let late = query_reply(&mut c, "\"2\"", "null");
        assert!(matches!(
            late.events.as_slice(),
            [Inbound::Response {
                observation: Observation::LateResponse,
                ..
            }]
        ));
        assert_eq!(c.pending_query_count(), 1);
        let exact = query_reply(&mut c, "3", "null");
        assert!(matches!(
            exact.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(3),
                disposition: QueryDisposition::Fresh(QueryResult::NoResult),
                ..
            }]
        ));
        assert_eq!(c.pending_query_count(), 0);
    }
    #[test]
    fn query_failed_write_drains_exact_unresolved_and_contexts() {
        let mut c = query_ready();
        start_query(&mut c, "2", "textDocument/hover", 10);
        let frame = prepare_query(&mut c, "3", "textDocument/definition", URI, 1, 10).unwrap();
        assert_eq!(c.pending_query_count(), 2);
        assert_eq!(
            c.cancel_query(e(1), &Id::Number(2)),
            Err(SessionError::WritePending)
        );
        let closure = c.write_failed(e(1), frame.ticket()).unwrap();
        assert!(!closure.after_protocol_exit);
        assert_eq!(closure.abandoned.len(), 2);
        assert!(closure.abandoned[0].id == Id::Number(2));
        assert!(closure.abandoned[1].id == Id::Number(3));
        assert_eq!(c.pending_query_count(), 0);
        assert!(c.is_closed());
    }
    const SYMBOL_INIT: &str = r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"capabilities":{"general":{"positionEncodings":["utf-16"]},"textDocument":{"documentSymbol":{"hierarchicalDocumentSymbolSupport":true}}}}}"#;
    fn symbol_ready(offer: bool, advertised: bool) -> Connection {
        let mut c = Connection::new(e(1));
        write(&mut c, if offer { SYMBOL_INIT } else { INIT }, Some(10));
        let reply = if advertised {
            r#"{"jsonrpc":"2.0","id":1,"result":{"capabilities":{"positionEncoding":"utf-16","documentSymbolProvider":{"label":"fixture"}}}}"#
        } else {
            r#"{"jsonrpc":"2.0","id":1,"result":{"capabilities":{"positionEncoding":"utf-16","documentSymbolProvider":false}}}"#
        };
        let batch = feed(&mut c, reply);
        assert!(batch.terminal.is_none());
        write(&mut c, INITIALIZED, None);
        write(&mut c, OPEN, None);
        c
    }
    fn prepare_symbol(
        c: &mut Connection,
        id: i32,
        uri: &str,
        deadline: u64,
    ) -> Result<PreparedFrame, SessionError> {
        let body=serde_json::json!({"jsonrpc":"2.0","id":id,"method":"textDocument/documentSymbol","params":{"textDocument":{"uri":uri}}}).to_string();
        c.prepare_outgoing(e(1), &body, Some(deadline))
    }
    fn start_symbol(c: &mut Connection, id: i32, deadline: u64) {
        let frame = prepare_symbol(c, id, URI, deadline).unwrap();
        assert_eq!(
            c.confirm_written(e(1), frame.ticket()),
            Ok(WriteConfirmation::Recorded)
        );
    }
    #[test]
    fn exact_document_wide_hierarchical_symbols_utf16_crlf() {
        use crate::query::{QueryResult, QueryTarget, SymbolTag};
        let mut c = symbol_ready(true, true);
        start_symbol(&mut c, 2, 10);
        let result = r#"[{"name":"fixture parent","detail":"fixture detail","kind":5,"tags":[1],"deprecated":false,"range":{"start":{"line":0,"character":0},"end":{"line":1,"character":1}},"selectionRange":{"start":{"line":0,"character":1},"end":{"line":0,"character":3}},"children":[{"name":"fixture child","kind":6,"range":{"start":{"line":0,"character":1},"end":{"line":0,"character":3}},"selectionRange":{"start":{"line":0,"character":1},"end":{"line":0,"character":3}}}]}]"#;
        let batch = query_reply(&mut c, "2", result);
        assert!(batch.terminal.is_none());
        match batch.events.as_slice() {
            [Inbound::Query {
                id: Id::Number(2),
                context,
                disposition: QueryDisposition::Fresh(QueryResult::DocumentSymbols(symbols)),
            }] => {
                assert_eq!(context.kind(), QueryKind::DocumentSymbol);
                assert_eq!(context.target(), QueryTarget::WholeDocument);
                assert_eq!(context.position(), None);
                assert_eq!(context.epoch(), e(1));
                assert_eq!(context.uri(), URI);
                assert_eq!(context.revision(), 1);
                assert_eq!(context.encoding(), PositionEncoding::Utf16);
                assert!(c.query_is_current(e(1), context));
                assert_eq!(symbols.len(), 1);
                let parent = &symbols[0];
                assert_eq!(parent.name, "fixture parent");
                assert_eq!(parent.detail.as_deref(), Some("fixture detail"));
                assert_eq!(parent.kind, 5);
                assert_eq!(parent.tags, [SymbolTag::Deprecated]);
                assert_eq!(parent.deprecated, Some(false));
                assert_eq!(parent.range.end.line, 1);
                assert_eq!(parent.selection_range.end.character, 3);
                assert_eq!(parent.children.len(), 1);
                assert_eq!(parent.children[0].name, "fixture child");
                assert_eq!(parent.children[0].kind, 6);
            }
            _ => panic!("expected exact typed document hierarchy"),
        }
        assert_eq!(c.pending_query_count(), 0);
        assert_eq!(c.pending_request_count(), 0);
    }
    #[test]
    fn document_symbol_requires_exact_capability_and_whole_document_params() {
        let mut c = symbol_ready(false, true);
        assert!(matches!(
            prepare_symbol(&mut c, 2, URI, 10),
            Err(SessionError::UnsupportedOutgoing)
        ));
        let mut c = symbol_ready(true, false);
        assert!(matches!(
            prepare_symbol(&mut c, 2, URI, 10),
            Err(SessionError::UnsupportedOutgoing)
        ));
        let mut c = symbol_ready(true, true);
        assert!(matches!(
            prepare_symbol(&mut c, 2, "fixture:///A", 10),
            Err(SessionError::Query(QueryError::DocumentNotOpen))
        ));
        let positional = r#"{"jsonrpc":"2.0","id":2,"method":"textDocument/documentSymbol","params":{"textDocument":{"uri":"fixture:///a"},"position":{"line":0,"character":1}}}"#;
        assert!(matches!(
            c.prepare_outgoing(e(1), positional, Some(10)),
            Err(SessionError::Query(QueryError::Schema(
                SchemaError::UnknownField
            )))
        ));
        assert_eq!(c.pending_query_count(), 0);
        assert_eq!(c.pending_request_count(), 0);
        assert!(!c.pending_write());
        let mut c = Connection::new(e(1));
        let invalid = SYMBOL_INIT.replace("true", "\"true\"");
        assert!(matches!(
            c.prepare_outgoing(e(1), &invalid, Some(10)),
            Err(SessionError::Query(QueryError::InvalidCapabilities))
        ));
        assert_eq!(c.admitted_phase(), Phase::New);
    }
    fn fixture_symbol(name: &str) -> serde_json::Value {
        serde_json::json!({"name":name,"kind":5,"range":{"start":{"line":0,"character":0},"end":{"line":0,"character":0}},"selectionRange":{"start":{"line":0,"character":0},"end":{"line":0,"character":0}}})
    }
    #[test]
    fn document_symbol_null_empty_and_invalid_shapes_never_fake_hierarchy() {
        use crate::query::QueryResult;
        let mut c = symbol_ready(true, true);
        start_symbol(&mut c, 2, 10);
        let batch = query_reply(&mut c, "2", "null");
        assert!(matches!(
            batch.events.as_slice(),
            [Inbound::Query {
                disposition: QueryDisposition::Fresh(QueryResult::NoResult),
                ..
            }]
        ));
        start_symbol(&mut c, 3, 10);
        let batch = query_reply(&mut c, "3", "[]");
        assert!(
            matches!(batch.events.as_slice(),[Inbound::Query{disposition:QueryDisposition::Fresh(QueryResult::DocumentSymbols(symbols)),..}]if symbols.is_empty())
        );
        let mut invalid = Vec::new();
        invalid.push((r#"[{"name":"flat","kind":5,"location":{"uri":"fixture:///a","range":{"start":{"line":0,"character":0},"end":{"line":0,"character":1}}}}]"#.to_owned(),QueryError::UnsupportedResult));
        let mut symbol = fixture_symbol("reversed");
        symbol["range"]["start"]["character"] = serde_json::json!(1);
        invalid.push((
            serde_json::json!([symbol]).to_string(),
            QueryError::ReversedRange,
        ));
        let mut symbol = fixture_symbol("selection-outside");
        symbol["selectionRange"]["end"]["character"] = serde_json::json!(1);
        invalid.push((
            serde_json::json!([symbol]).to_string(),
            QueryError::RangeOutsideContainer,
        ));
        let mut child = fixture_symbol("child-outside");
        child["range"]["end"]["character"] = serde_json::json!(1);
        let mut symbol = fixture_symbol("parent");
        symbol["children"] = serde_json::json!([child]);
        invalid.push((
            serde_json::json!([symbol]).to_string(),
            QueryError::RangeOutsideContainer,
        ));
        let mut symbol = fixture_symbol("half-surrogate");
        symbol["range"]["end"]["character"] = serde_json::json!(2);
        invalid.push((
            serde_json::json!([symbol]).to_string(),
            QueryError::Position(crate::positions::EditError::SplitScalar),
        ));
        let mut symbol = fixture_symbol("kind");
        symbol["kind"] = serde_json::json!(27);
        invalid.push((
            serde_json::json!([symbol]).to_string(),
            QueryError::UnsupportedResult,
        ));
        let mut symbol = fixture_symbol("tags");
        symbol["tags"] = serde_json::json!([1, 1]);
        invalid.push((
            serde_json::json!([symbol]).to_string(),
            QueryError::UnsupportedResult,
        ));
        let duplicate = serde_json::json!([fixture_symbol("duplicate")])
            .to_string()
            .replace(
                "\"name\":\"duplicate\"",
                "\"name\":\"duplicate\",\"nam\\u0065\":\"other\"",
            );
        invalid.push((duplicate, QueryError::Schema(SchemaError::InvalidObject)));
        for (index, (result, expected)) in invalid.into_iter().enumerate() {
            let id = (index + 4) as i32;
            start_symbol(&mut c, id, 10);
            let batch = query_reply(&mut c, &id.to_string(), &result);
            assert!(batch.terminal.is_none());
            assert!(
                matches!(batch.events.as_slice(),[Inbound::Query{disposition:QueryDisposition::InvalidResult(error),..}]if *error==expected)
            );
            assert_eq!(c.pending_query_count(), 0);
            assert_eq!(c.admitted_phase(), Phase::Ready);
        }
    }
    #[test]
    fn document_symbol_depth_global_count_and_raw_result_limits() {
        use crate::query::{MAX_QUERY_RESULT_BYTES, MAX_SYMBOLS, MAX_SYMBOL_DEPTH};
        let mut c = symbol_ready(true, true);
        let mut nested = fixture_symbol("leaf");
        for _ in 0..MAX_SYMBOL_DEPTH {
            let mut parent = fixture_symbol("parent");
            parent["children"] = serde_json::json!([nested]);
            nested = parent;
        }
        start_symbol(&mut c, 2, 10);
        let batch = query_reply(&mut c, "2", &serde_json::json!([nested]).to_string());
        assert!(matches!(
            batch.events.as_slice(),
            [Inbound::Query {
                disposition: QueryDisposition::InvalidResult(QueryError::SymbolDepth),
                ..
            }]
        ));
        let mut root = fixture_symbol("root");
        root["children"] =
            serde_json::Value::Array((0..MAX_SYMBOLS).map(|_| fixture_symbol("child")).collect());
        start_symbol(&mut c, 3, 10);
        let result = serde_json::json!([root]).to_string();
        assert!(result.len() < MAX_INGRESS_CHUNK - 256);
        let batch = query_reply(&mut c, "3", &result);
        assert!(matches!(
            batch.events.as_slice(),
            [Inbound::Query {
                disposition: QueryDisposition::InvalidResult(QueryError::TooManySymbols),
                ..
            }]
        ));
        start_symbol(&mut c, 4, 10);
        let mut huge = fixture_symbol("huge");
        huge["detail"] = serde_json::json!("x".repeat(MAX_QUERY_RESULT_BYTES + 1));
        let response = serde_json::json!({"jsonrpc":"2.0","id":4,"result":[huge]}).to_string();
        let wire = encode(&response).unwrap();
        let mut events = Vec::new();
        for chunk in wire.chunks(4096) {
            let batch = c.ingest(e(1), chunk).unwrap();
            assert!(batch.terminal.is_none());
            events.extend(batch.events);
        }
        assert!(matches!(
            events.as_slice(),
            [Inbound::Query {
                disposition: QueryDisposition::InvalidResult(QueryError::TooLarge),
                ..
            }]
        ));
        assert_eq!(c.pending_query_count(), 0);
    }
    #[test]
    fn document_symbol_stale_reopen_and_cancelled_or_expired_ids_never_complete_new_query() {
        use crate::query::QueryResult;
        let mut c = symbol_ready(true, true);
        start_symbol(&mut c, 2, 5);
        write(&mut c, CHANGE, None);
        let batch = query_reply(&mut c, "2", r#"[{"name":"invalid stale"}]"#);
        assert!(
            matches!(batch.events.as_slice(),[Inbound::Query{context,disposition:QueryDisposition::Stale,..}]if context.revision()==1)
        );
        start_symbol(&mut c, 3, 5);
        write(
            &mut c,
            r#"{"jsonrpc":"2.0","method":"textDocument/didClose","params":{"textDocument":{"uri":"fixture:///a"}}}"#,
            None,
        );
        write(
            &mut c,
            &OPEN.replace("\"version\":1", "\"version\":3"),
            None,
        );
        let batch = query_reply(&mut c, "3", "null");
        assert!(
            matches!(batch.events.as_slice(),[Inbound::Query{context,disposition:QueryDisposition::Stale,..}]if context.revision()==2)
        );
        start_symbol(&mut c, 4, 5);
        assert_eq!(
            c.cancel_query(e(1), &Id::Number(4)),
            Ok(Cancel::Abandoned(RequestKind::Ordinary))
        );
        start_symbol(&mut c, 5, 7);
        let late = query_reply(&mut c, "4", "null");
        assert!(matches!(
            late.events.as_slice(),
            [Inbound::Response {
                observation: Observation::LateResponse,
                ..
            }]
        ));
        assert_eq!(c.pending_query_count(), 1);
        let expired = c.advance(e(1), 7).unwrap();
        assert_eq!(expired.len(), 1);
        assert!(expired[0].id == Id::Number(5));
        start_symbol(&mut c, 6, 10);
        let late = query_reply(&mut c, "5", "[]");
        assert!(matches!(
            late.events.as_slice(),
            [Inbound::Response {
                observation: Observation::LateResponse,
                ..
            }]
        ));
        let orphan = query_reply(&mut c, "99", "null");
        assert!(matches!(
            orphan.events.as_slice(),
            [Inbound::Response {
                observation: Observation::UnknownResponse,
                ..
            }]
        ));
        assert_eq!(c.pending_query_count(), 1);
        let batch = query_reply(&mut c, "6", "[]");
        assert!(
            matches!(batch.events.as_slice(),[Inbound::Query{id:Id::Number(6),context,disposition:QueryDisposition::Fresh(QueryResult::DocumentSymbols(symbols))}]if context.position().is_none()&&context.revision()==3&&symbols.is_empty())
        );
        assert_eq!(c.pending_query_count(), 0);
        assert_eq!(c.admitted_phase(), Phase::Ready);
    }
    #[test]
    fn invalid_current_diagnostic_range_closes_with_valid_prefix_only() {
        let mut c = ready();
        write(&mut c, OPEN, None);
        let invalid = r#"{"jsonrpc":"2.0","method":"textDocument/publishDiagnostics","params":{"uri":"fixture:///a","version":1,"diagnostics":[{"range":{"start":{"line":0,"character":2},"end":{"line":0,"character":3}},"message":"fixture"}]}}"#;
        let mut wire = encode(DIAG1).unwrap();
        wire.extend(encode(invalid).unwrap());
        wire.extend(encode(DIAG1).unwrap());
        let batch = c.ingest(e(1), &wire).unwrap();
        assert!(matches!(
            batch.events.as_slice(),
            [Inbound::Diagnostics(DocumentEvent::Diagnostics(
                DiagnosticObservation::ObservedCurrent
            ))]
        ));
        let terminal = batch.terminal.unwrap();
        assert_eq!(
            terminal.reason,
            SessionError::Document(SchemaError::InvalidDiagnostics)
        );
        assert!(!terminal.closure.after_protocol_exit);
        assert!(c.is_closed());
        assert_eq!(c.document_text(e(1), URI), None);
    }
    fn references_ready(advertised: bool) -> Connection {
        let mut c = Connection::new(e(1));
        write(&mut c, INIT, Some(10));
        let reply = if advertised {
            r#"{"jsonrpc":"2.0","id":1,"result":{"capabilities":{"positionEncoding":"utf-16","referencesProvider":true}}}"#
        } else {
            r#"{"jsonrpc":"2.0","id":1,"result":{"capabilities":{"positionEncoding":"utf-16","referencesProvider":false}}}"#
        };
        let batch = feed(&mut c, reply);
        assert!(batch.terminal.is_none());
        write(&mut c, INITIALIZED, None);
        write(&mut c, OPEN, None);
        c
    }
    fn prepare_references(
        c: &mut Connection,
        id: i32,
        include_decl: serde_json::Value,
        deadline: u64,
    ) -> Result<PreparedFrame, SessionError> {
        let body = serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "textDocument/references",
            "params": {
                "textDocument": { "uri": URI },
                "position": { "line": 0, "character": 1 },
                "context": { "includeDeclaration": include_decl }
            }
        })
        .to_string();
        c.prepare_outgoing(e(1), &body, Some(deadline))
    }
    fn start_references(c: &mut Connection, id: i32, include_decl: bool, deadline: u64) {
        let frame = prepare_references(c, id, serde_json::json!(include_decl), deadline).unwrap();
        assert_eq!(
            c.confirm_written(e(1), frame.ticket()),
            Ok(WriteConfirmation::Recorded)
        );
    }
    #[test]
    fn references_requires_advertised_capability_and_strict_boolean_context() {
        let mut unadvertised = references_ready(false);
        assert_eq!(
            prepare_references(&mut unadvertised, 2, serde_json::json!(true), 10).err(),
            Some(SessionError::UnsupportedOutgoing)
        );
        let mut c = references_ready(true);
        assert!(matches!(
            prepare_references(&mut c, 2, serde_json::json!("true"), 10).err(),
            Some(SessionError::Query(QueryError::Schema(
                SchemaError::InvalidObject
            )))
        ));
        let missing_ctx = r#"{"jsonrpc":"2.0","id":2,"method":"textDocument/references","params":{"textDocument":{"uri":"fixture:///a"},"position":{"line":0,"character":1}}}"#;
        assert!(matches!(
            c.prepare_outgoing(e(1), missing_ctx, Some(10)).err(),
            Some(SessionError::Query(QueryError::Schema(
                SchemaError::MissingField
            )))
        ));
        let extra_ctx = r#"{"jsonrpc":"2.0","id":2,"method":"textDocument/references","params":{"textDocument":{"uri":"fixture:///a"},"position":{"line":0,"character":1},"context":{"includeDeclaration":false,"extra":1}}}"#;
        assert!(matches!(
            c.prepare_outgoing(e(1), extra_ctx, Some(10)).err(),
            Some(SessionError::Query(QueryError::Schema(
                SchemaError::UnknownField
            )))
        ));
        assert_eq!(c.pending_query_count(), 0);
    }
    #[test]
    fn references_validates_array_results_null_and_source_ranges() {
        use crate::query::{QueryResult, MAX_LOCATIONS};
        let mut c = references_ready(true);
        start_references(&mut c, 2, true, 10);
        let batch = query_reply(
            &mut c,
            "2",
            r#"[{"uri":"fixture:///a","range":{"start":{"line":0,"character":1},"end":{"line":0,"character":3}}},{"uri":"fixture:///other","range":{"start":{"line":10,"character":0},"end":{"line":10,"character":4}}}]"#,
        );
        assert!(batch.terminal.is_none());
        match batch.events.as_slice() {
            [Inbound::Query {
                id: Id::Number(2),
                context,
                disposition: QueryDisposition::Fresh(QueryResult::References(locs)),
            }] => {
                assert_eq!(context.kind(), QueryKind::References);
                assert_eq!(context.include_declaration(), Some(true));
                assert_eq!(locs.len(), 2);
                assert!(locs[0].source_range_verified);
                assert!(!locs[1].source_range_verified);
                assert!(c.query_is_current(e(1), context));
            }
            _ => panic!("expected fresh references array"),
        }
        start_references(&mut c, 3, false, 10);
        let null_batch = query_reply(&mut c, "3", "null");
        assert!(matches!(
            null_batch.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(3),
                context,
                disposition: QueryDisposition::Fresh(QueryResult::NoResult),
            }] if context.include_declaration() == Some(false)
        ));
        // Bare object is invalid for LSP 3.17 references (Location[] | null).
        start_references(&mut c, 4, true, 10);
        let obj_batch = query_reply(
            &mut c,
            "4",
            r#"{"uri":"fixture:///a","range":{"start":{"line":0,"character":1},"end":{"line":0,"character":3}}}"#,
        );
        assert!(matches!(
            obj_batch.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(4),
                disposition: QueryDisposition::InvalidResult(QueryError::InvalidResult),
                ..
            }]
        ));
        // > MAX_LOCATIONS rejected.
        start_references(&mut c, 5, true, 10);
        let too_many = format!(
            "[{}]",
            vec![
                r#"{"uri":"fixture:///other","range":{"start":{"line":0,"character":0},"end":{"line":0,"character":1}}}"#;
                MAX_LOCATIONS + 1
            ]
            .join(",")
        );
        let cap_batch = query_reply(&mut c, "5", &too_many);
        assert!(matches!(
            cap_batch.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(5),
                disposition: QueryDisposition::InvalidResult(QueryError::InvalidResult),
                ..
            }]
        ));
        // Reversed and out-of-bounds same-source ranges rejected.
        start_references(&mut c, 6, true, 10);
        let bad_range = query_reply(
            &mut c,
            "6",
            r#"[{"uri":"fixture:///a","range":{"start":{"line":0,"character":2},"end":{"line":0,"character":3}}}]"#,
        );
        assert!(matches!(
            bad_range.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(6),
                disposition: QueryDisposition::InvalidResult(QueryError::Position(_)),
                ..
            }]
        ));
        start_references(&mut c, 7, true, 10);
        let reversed = query_reply(
            &mut c,
            "7",
            r#"[{"uri":"fixture:///other","range":{"start":{"line":1,"character":0},"end":{"line":0,"character":1}}}]"#,
        );
        assert!(matches!(
            reversed.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(7),
                disposition: QueryDisposition::InvalidResult(QueryError::ReversedRange),
                ..
            }]
        ));
        // Edit makes pending references reply stale.
        start_references(&mut c, 8, true, 10);
        write(&mut c, CHANGE, None);
        let stale = query_reply(
            &mut c,
            "8",
            r#"[{"uri":"fixture:///a","range":{"start":{"line":0,"character":1},"end":{"line":0,"character":2}}}]"#,
        );
        assert!(matches!(
            stale.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(8),
                disposition: QueryDisposition::Stale,
                ..
            }]
        ));
        assert_eq!(c.pending_query_count(), 0);
    }
    fn nav_ready(capability_json: &str, encoding: &str) -> Connection {
        let mut c = Connection::new(e(1));
        write(&mut c, INIT, Some(10));
        let reply = format!(
            r#"{{"jsonrpc":"2.0","id":1,"result":{{"capabilities":{{"positionEncoding":"{encoding}",{capability_json}}}}}}}"#
        );
        let batch = feed(&mut c, &reply);
        assert!(batch.terminal.is_none());
        write(&mut c, INITIALIZED, None);
        write(&mut c, OPEN, None);
        c
    }
    fn prepare_nav(
        c: &mut Connection,
        method: &str,
        id: i32,
        line: u32,
        character: u32,
        deadline: u64,
    ) -> Result<PreparedFrame, SessionError> {
        let body = serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": {
                "textDocument": { "uri": URI },
                "position": { "line": line, "character": character }
            }
        })
        .to_string();
        c.prepare_outgoing(e(1), &body, Some(deadline))
    }
    fn start_nav(c: &mut Connection, method: &str, id: i32, deadline: u64) {
        let frame = prepare_nav(c, method, id, 0, 1, deadline).unwrap();
        assert_eq!(
            c.confirm_written(e(1), frame.ticket()),
            Ok(WriteConfirmation::Recorded)
        );
    }
    #[test]
    fn type_definition_and_implementation_require_explicit_capabilities_and_strict_params() {
        for (method, cap_key) in [
            ("textDocument/declaration", "declarationProvider"),
            ("textDocument/typeDefinition", "typeDefinitionProvider"),
            ("textDocument/implementation", "implementationProvider"),
        ] {
            let mut omitted = nav_ready(r#""definitionProvider":true"#, "utf-16");
            assert_eq!(
                prepare_nav(&mut omitted, method, 2, 0, 1, 10).err(),
                Some(SessionError::UnsupportedOutgoing)
            );
            let mut disabled = nav_ready(&format!(r#""{cap_key}":false"#), "utf-16");
            assert_eq!(
                prepare_nav(&mut disabled, method, 2, 0, 1, 10).err(),
                Some(SessionError::UnsupportedOutgoing)
            );
            // Options object advertises capability.
            let mut options_advertised = nav_ready(&format!(r#""{cap_key}":{{}}"#), "utf-16");
            let frame = prepare_nav(&mut options_advertised, method, 2, 0, 1, 10).unwrap();
            assert_eq!(
                options_advertised.confirm_written(e(1), frame.ticket()),
                Ok(WriteConfirmation::Recorded)
            );
            assert_eq!(options_advertised.pending_query_count(), 1);

            let mut c = nav_ready(&format!(r#""{cap_key}":true"#), "utf-16");
            let extra = serde_json::json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": method,
                "params": {
                    "textDocument": { "uri": URI },
                    "position": { "line": 0, "character": 1 },
                    "context": { "includeDeclaration": true }
                }
            })
            .to_string();
            assert!(matches!(
                c.prepare_outgoing(e(1), &extra, Some(10)).err(),
                Some(SessionError::Query(QueryError::Schema(
                    SchemaError::UnknownField
                )))
            ));
            assert!(matches!(
                prepare_nav(&mut c, method, 3, 0, 99, 10).err(),
                Some(SessionError::Query(QueryError::Position(_)))
            ));
            assert_eq!(c.pending_query_count(), 0);
        }
    }
    #[test]
    fn type_definition_and_implementation_validate_single_array_null_link_cap_and_stale() {
        use crate::query::{QueryResult, MAX_LOCATIONS};
        for (method, cap_key, expected_kind) in [
            (
                "textDocument/declaration",
                "declarationProvider",
                QueryKind::Declaration,
            ),
            (
                "textDocument/typeDefinition",
                "typeDefinitionProvider",
                QueryKind::TypeDefinition,
            ),
            (
                "textDocument/implementation",
                "implementationProvider",
                QueryKind::Implementation,
            ),
        ] {
            let mut c = nav_ready(&format!(r#""{cap_key}":true"#), "utf-16");
            // Single Location object.
            start_nav(&mut c, method, 2, 10);
            let single = query_reply(
                &mut c,
                "2",
                r#"{"uri":"fixture:///a","range":{"start":{"line":0,"character":0},"end":{"line":0,"character":3}}}"#,
            );
            match single.events.as_slice() {
                [Inbound::Query {
                    id: Id::Number(2),
                    context,
                    disposition: QueryDisposition::Fresh(result),
                }] => {
                    assert_eq!(context.kind(), expected_kind);
                    assert_eq!(context.include_declaration(), None);
                    let locs = match (expected_kind, result) {
                        (QueryKind::Declaration, QueryResult::Declarations(locs)) => locs,
                        (QueryKind::TypeDefinition, QueryResult::TypeDefinitions(locs)) => locs,
                        (QueryKind::Implementation, QueryResult::Implementations(locs)) => locs,
                        _ => panic!("unexpected QueryResult variant"),
                    };
                    assert_eq!(locs.len(), 1);
                    assert!(locs[0].source_range_verified);
                }
                _ => panic!("expected fresh single location result"),
            }
            // Array mixing verified same-source range + opaque foreign URI.
            start_nav(&mut c, method, 3, 10);
            let arr = query_reply(
                &mut c,
                "3",
                r#"[{"uri":"fixture:///a","range":{"start":{"line":0,"character":0},"end":{"line":0,"character":1}}},{"uri":"fixture:///other","range":{"start":{"line":10,"character":0},"end":{"line":10,"character":4}}}]"#,
            );
            match arr.events.as_slice() {
                [Inbound::Query {
                    id: Id::Number(3),
                    context,
                    disposition: QueryDisposition::Fresh(result),
                }] => {
                    assert_eq!(context.kind(), expected_kind);
                    let locs = match (expected_kind, result) {
                        (QueryKind::Declaration, QueryResult::Declarations(locs)) => locs,
                        (QueryKind::TypeDefinition, QueryResult::TypeDefinitions(locs)) => locs,
                        (QueryKind::Implementation, QueryResult::Implementations(locs)) => locs,
                        _ => panic!("unexpected QueryResult variant"),
                    };
                    assert_eq!(locs.len(), 2);
                    assert!(locs[0].source_range_verified);
                    assert!(!locs[1].source_range_verified);
                }
                _ => panic!("expected fresh location array result"),
            }
            // null -> NoResult.
            start_nav(&mut c, method, 4, 10);
            let null_batch = query_reply(&mut c, "4", "null");
            assert!(matches!(
                null_batch.events.as_slice(),
                [Inbound::Query {
                    id: Id::Number(4),
                    disposition: QueryDisposition::Fresh(QueryResult::NoResult),
                    ..
                }]
            ));
            // LocationLink object and array are rejected.
            start_nav(&mut c, method, 5, 10);
            let link_obj = query_reply(
                &mut c,
                "5",
                r#"{"targetUri":"fixture:///other","targetRange":{"start":{"line":0,"character":0},"end":{"line":0,"character":1}},"targetSelectionRange":{"start":{"line":0,"character":0},"end":{"line":0,"character":1}}}"#,
            );
            assert!(matches!(
                link_obj.events.as_slice(),
                [Inbound::Query {
                    id: Id::Number(5),
                    disposition: QueryDisposition::InvalidResult(QueryError::UnsupportedResult),
                    ..
                }]
            ));
            start_nav(&mut c, method, 6, 10);
            let link_arr = query_reply(
                &mut c,
                "6",
                r#"[{"targetUri":"fixture:///other","targetRange":{"start":{"line":0,"character":0},"end":{"line":0,"character":1}},"targetSelectionRange":{"start":{"line":0,"character":0},"end":{"line":0,"character":1}}}]"#,
            );
            assert!(matches!(
                link_arr.events.as_slice(),
                [Inbound::Query {
                    id: Id::Number(6),
                    disposition: QueryDisposition::InvalidResult(QueryError::UnsupportedResult),
                    ..
                }]
            ));
            // > MAX_LOCATIONS rejected.
            start_nav(&mut c, method, 7, 10);
            let too_many = format!(
                "[{}]",
                vec![
                    r#"{"uri":"fixture:///other","range":{"start":{"line":0,"character":0},"end":{"line":0,"character":1}}}"#;
                    MAX_LOCATIONS + 1
                ]
                .join(",")
            );
            let cap_batch = query_reply(&mut c, "7", &too_many);
            assert!(matches!(
                cap_batch.events.as_slice(),
                [Inbound::Query {
                    id: Id::Number(7),
                    disposition: QueryDisposition::InvalidResult(QueryError::InvalidResult),
                    ..
                }]
            ));
            // Document edit makes pending reply stale.
            start_nav(&mut c, method, 8, 10);
            write(&mut c, CHANGE, None);
            let stale = query_reply(
                &mut c,
                "8",
                r#"{"uri":"fixture:///a","range":{"start":{"line":0,"character":0},"end":{"line":0,"character":1}}}"#,
            );
            assert!(matches!(
                stale.events.as_slice(),
                [Inbound::Query {
                    id: Id::Number(8),
                    disposition: QueryDisposition::Stale,
                    ..
                }]
            ));
            assert_eq!(c.pending_query_count(), 0);
        }
    }
    #[test]
    fn document_highlight_requires_explicit_capability_and_strict_params() {
        let mut omitted = nav_ready(r#""hoverProvider":true"#, "utf-16");
        assert_eq!(
            prepare_nav(&mut omitted, "textDocument/documentHighlight", 2, 0, 1, 10).err(),
            Some(SessionError::UnsupportedOutgoing)
        );
        let mut disabled = nav_ready(r#""documentHighlightProvider":false"#, "utf-16");
        assert_eq!(
            prepare_nav(&mut disabled, "textDocument/documentHighlight", 2, 0, 1, 10).err(),
            Some(SessionError::UnsupportedOutgoing)
        );
        let mut options = nav_ready(r#""documentHighlightProvider":{}"#, "utf-16");
        let frame =
            prepare_nav(&mut options, "textDocument/documentHighlight", 2, 0, 1, 10).unwrap();
        assert_eq!(
            options.confirm_written(e(1), frame.ticket()),
            Ok(WriteConfirmation::Recorded)
        );
        assert_eq!(options.pending_query_count(), 1);

        let mut c = nav_ready(r#""documentHighlightProvider":true"#, "utf-16");
        let extra = serde_json::json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "textDocument/documentHighlight",
            "params": {
                "textDocument": { "uri": URI },
                "position": { "line": 0, "character": 1 },
                "extra": true
            }
        })
        .to_string();
        assert!(matches!(
            c.prepare_outgoing(e(1), &extra, Some(10)).err(),
            Some(SessionError::Query(QueryError::Schema(
                SchemaError::UnknownField
            )))
        ));
        assert!(matches!(
            prepare_nav(&mut c, "textDocument/documentHighlight", 3, 0, 99, 10).err(),
            Some(SessionError::Query(QueryError::Position(_)))
        ));
        assert_eq!(c.pending_query_count(), 0);
    }
    #[test]
    fn document_highlight_validates_kinds_ranges_bounds_and_staleness() {
        use crate::query::{DocumentHighlightKind, QueryResult, MAX_LOCATIONS};
        let mut c = nav_ready(r#""documentHighlightProvider":true"#, "utf-16");
        start_nav(&mut c, "textDocument/documentHighlight", 2, 10);
        let null_batch = query_reply(&mut c, "2", "null");
        assert!(matches!(
            null_batch.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(2),
                disposition: QueryDisposition::Fresh(QueryResult::NoResult),
                ..
            }]
        ));
        start_nav(&mut c, "textDocument/documentHighlight", 3, 10);
        let empty = query_reply(&mut c, "3", "[]");
        assert!(matches!(
            empty.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(3),
                disposition: QueryDisposition::Fresh(QueryResult::DocumentHighlights(items)),
                ..
            }] if items.is_empty()
        ));
        start_nav(&mut c, "textDocument/documentHighlight", 4, 10);
        let valid = query_reply(
            &mut c,
            "4",
            r#"[{"range":{"start":{"line":0,"character":0},"end":{"line":0,"character":1}},"kind":1},{"range":{"start":{"line":0,"character":1},"end":{"line":0,"character":3}},"kind":2},{"range":{"start":{"line":0,"character":3},"end":{"line":1,"character":1}},"kind":3},{"range":{"start":{"line":1,"character":0},"end":{"line":1,"character":1}}}]"#,
        );
        match valid.events.as_slice() {
            [Inbound::Query {
                id: Id::Number(4),
                context,
                disposition: QueryDisposition::Fresh(QueryResult::DocumentHighlights(items)),
            }] => {
                assert_eq!(context.kind(), QueryKind::DocumentHighlight);
                assert_eq!(items.len(), 4);
                assert_eq!(items[0].kind, Some(DocumentHighlightKind::Text));
                assert_eq!(items[1].kind, Some(DocumentHighlightKind::Read));
                assert_eq!(items[2].kind, Some(DocumentHighlightKind::Write));
                assert_eq!(items[3].kind, None);
            }
            _ => panic!("expected fresh document highlights"),
        }
        // Bare object rejected.
        start_nav(&mut c, "textDocument/documentHighlight", 5, 10);
        let bare = query_reply(
            &mut c,
            "5",
            r#"{"range":{"start":{"line":0,"character":0},"end":{"line":0,"character":1}},"kind":1}"#,
        );
        assert!(matches!(
            bare.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(5),
                disposition: QueryDisposition::InvalidResult(QueryError::InvalidResult),
                ..
            }]
        ));
        // Invalid kind values rejected.
        for (idx, bad_kind) in ["0", "4", r#""read""#, "null", "1.0"]
            .into_iter()
            .enumerate()
        {
            let id = 6 + idx as i32;
            start_nav(&mut c, "textDocument/documentHighlight", id, 10);
            let reply = format!(
                r#"[{{"range":{{"start":{{"line":0,"character":0}},"end":{{"line":0,"character":1}}}},"kind":{bad_kind}}}]"#
            );
            let batch = query_reply(&mut c, &id.to_string(), &reply);
            assert!(matches!(
                batch.events.as_slice(),
                [Inbound::Query {
                    id: Id::Number(actual),
                    disposition: QueryDisposition::InvalidResult(QueryError::InvalidResult),
                    ..
                }] if *actual == id
            ));
        }
        // > MAX_LOCATIONS rejected.
        start_nav(&mut c, "textDocument/documentHighlight", 12, 10);
        let too_many = format!(
            "[{}]",
            vec![
                r#"{"range":{"start":{"line":0,"character":0},"end":{"line":0,"character":1}}}"#;
                MAX_LOCATIONS + 1
            ]
            .join(",")
        );
        let cap = query_reply(&mut c, "12", &too_many);
        assert!(matches!(
            cap.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(12),
                disposition: QueryDisposition::InvalidResult(QueryError::InvalidResult),
                ..
            }]
        ));
        // Reversed range rejected.
        start_nav(&mut c, "textDocument/documentHighlight", 13, 10);
        let reversed = query_reply(
            &mut c,
            "13",
            r#"[{"range":{"start":{"line":1,"character":0},"end":{"line":0,"character":1}}}]"#,
        );
        assert!(matches!(
            reversed.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(13),
                disposition: QueryDisposition::InvalidResult(QueryError::ReversedRange),
                ..
            }]
        ));
        // Half-surrogate range rejected.
        start_nav(&mut c, "textDocument/documentHighlight", 14, 10);
        let half = query_reply(
            &mut c,
            "14",
            r#"[{"range":{"start":{"line":0,"character":2},"end":{"line":0,"character":3}}}]"#,
        );
        assert!(matches!(
            half.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(14),
                disposition: QueryDisposition::InvalidResult(QueryError::Position(_)),
                ..
            }]
        ));
        // Edit makes pending reply stale.
        start_nav(&mut c, "textDocument/documentHighlight", 15, 10);
        write(&mut c, CHANGE, None);
        let stale = query_reply(
            &mut c,
            "15",
            r#"[{"range":{"start":{"line":0,"character":0},"end":{"line":0,"character":1}}}]"#,
        );
        assert!(matches!(
            stale.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(15),
                disposition: QueryDisposition::Stale,
                ..
            }]
        ));
        assert_eq!(c.pending_query_count(), 0);
    }
    fn prepare_diagnostic(
        c: &mut Connection,
        id: i32,
        params: serde_json::Value,
        deadline: u64,
    ) -> Result<PreparedFrame, SessionError> {
        let body = serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "textDocument/diagnostic",
            "params": params
        })
        .to_string();
        c.prepare_outgoing(e(1), &body, Some(deadline))
    }
    fn start_diagnostic(c: &mut Connection, id: i32, deadline: u64) {
        let frame = prepare_diagnostic(
            c,
            id,
            serde_json::json!({ "textDocument": { "uri": URI }, "identifier": "pull" }),
            deadline,
        )
        .unwrap();
        assert_eq!(
            c.confirm_written(e(1), frame.ticket()),
            Ok(WriteConfirmation::Recorded)
        );
    }
    #[test]
    fn pull_diagnostic_requires_explicit_capability_and_strict_params() {
        let params = serde_json::json!({ "textDocument": { "uri": URI } });
        let mut omitted = nav_ready(r#""hoverProvider":true"#, "utf-16");
        assert_eq!(
            prepare_diagnostic(&mut omitted, 2, params.clone(), 10).err(),
            Some(SessionError::UnsupportedOutgoing)
        );
        let mut disabled = nav_ready(r#""diagnosticProvider":false"#, "utf-16");
        assert_eq!(
            prepare_diagnostic(&mut disabled, 2, params.clone(), 10).err(),
            Some(SessionError::UnsupportedOutgoing)
        );
        let mut options = nav_ready(r#""diagnosticProvider":{}"#, "utf-16");
        let frame = prepare_diagnostic(&mut options, 2, params, 10).unwrap();
        assert_eq!(
            options.confirm_written(e(1), frame.ticket()),
            Ok(WriteConfirmation::Recorded)
        );
        assert_eq!(options.pending_query_count(), 1);

        let mut c = nav_ready(r#""diagnosticProvider":true"#, "utf-16");
        let frame = prepare_diagnostic(
            &mut c,
            2,
            serde_json::json!({
                "textDocument": { "uri": URI },
                "identifier": "lint",
                "previousResultId": "rev-1"
            }),
            10,
        )
        .unwrap();
        assert_eq!(
            c.confirm_written(e(1), frame.ticket()),
            Ok(WriteConfirmation::Recorded)
        );
        assert!(matches!(
            prepare_diagnostic(
                &mut c,
                3,
                serde_json::json!({ "textDocument": { "uri": URI }, "position": { "line": 0, "character": 0 } }),
                10
            )
            .err(),
            Some(SessionError::Query(QueryError::Schema(
                SchemaError::UnknownField
            )))
        ));
        assert!(matches!(
            prepare_diagnostic(
                &mut c,
                4,
                serde_json::json!({ "textDocument": { "uri": URI }, "identifier": 123 }),
                10
            )
            .err(),
            Some(SessionError::Query(QueryError::Schema(
                SchemaError::InvalidString
            )))
        ));
        assert!(matches!(
            prepare_diagnostic(
                &mut c,
                5,
                serde_json::json!({ "textDocument": { "uri": URI }, "previousResultId": "x".repeat(257) }),
                10
            )
            .err(),
            Some(SessionError::Query(QueryError::Schema(SchemaError::TooLarge)))
        ));
        assert_eq!(c.pending_query_count(), 1);
    }
    #[test]
    fn pull_diagnostic_validates_full_unchanged_refuses_null_and_checks_ranges() {
        use crate::query::{DocumentDiagnosticReport, QueryResult, QueryTarget};
        let mut c = nav_ready(r#""diagnosticProvider":true"#, "utf-16");
        // Full report with optional resultId and valid cross-CRLF ranges.
        start_diagnostic(&mut c, 2, 10);
        let full = query_reply(
            &mut c,
            "2",
            r#"{"kind":"full","resultId":"rev-1","items":[{"range":{"start":{"line":0,"character":1},"end":{"line":0,"character":3}},"message":"emoji"},{"range":{"start":{"line":0,"character":3},"end":{"line":1,"character":1}},"message":"cross-crlf"}]}"#,
        );
        match full.events.as_slice() {
            [Inbound::Query {
                id: Id::Number(2),
                context,
                disposition:
                    QueryDisposition::Fresh(QueryResult::DiagnosticReport(
                        DocumentDiagnosticReport::Full {
                            result_id,
                            item_count,
                        },
                    )),
            }] => {
                assert_eq!(context.kind(), QueryKind::Diagnostic);
                assert_eq!(context.target(), QueryTarget::WholeDocument);
                assert_eq!(context.position(), None);
                assert_eq!(result_id.as_deref(), Some("rev-1"));
                assert_eq!(*item_count, 2);
            }
            _ => panic!("expected fresh full diagnostic report"),
        }
        // Full report without resultId and empty items.
        start_diagnostic(&mut c, 3, 10);
        let empty = query_reply(&mut c, "3", r#"{"kind":"full","items":[]}"#);
        assert!(matches!(
            empty.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(3),
                disposition: QueryDisposition::Fresh(QueryResult::DiagnosticReport(
                    DocumentDiagnosticReport::Full {
                        result_id: None,
                        item_count: 0,
                    }
                )),
                ..
            }]
        ));
        // Unchanged report with non-empty resultId.
        start_diagnostic(&mut c, 4, 10);
        let unchanged = query_reply(&mut c, "4", r#"{"kind":"unchanged","resultId":"rev-1"}"#);
        assert!(matches!(
            unchanged.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(4),
                disposition: QueryDisposition::Fresh(QueryResult::DiagnosticReport(
                    DocumentDiagnosticReport::Unchanged { result_id }
                )),
                ..
            }] if result_id == "rev-1"
        ));
        // null is invalid for LSP 3.17 textDocument/diagnostic.
        start_diagnostic(&mut c, 5, 10);
        let null_reply = query_reply(&mut c, "5", "null");
        assert!(matches!(
            null_reply.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(5),
                disposition: QueryDisposition::InvalidResult(QueryError::InvalidResult),
                ..
            }]
        ));
        // Unknown kind rejected.
        start_diagnostic(&mut c, 6, 10);
        let unknown_kind = query_reply(&mut c, "6", r#"{"kind":"partial","items":[]}"#);
        assert!(matches!(
            unknown_kind.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(6),
                disposition: QueryDisposition::InvalidResult(QueryError::InvalidResult),
                ..
            }]
        ));
        // Full report missing items rejected.
        start_diagnostic(&mut c, 7, 10);
        let missing_items = query_reply(&mut c, "7", r#"{"kind":"full","resultId":"r"}"#);
        assert!(matches!(
            missing_items.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(7),
                disposition: QueryDisposition::InvalidResult(QueryError::Schema(
                    SchemaError::MissingField
                )),
                ..
            }]
        ));
        // Unchanged report carrying items rejected.
        start_diagnostic(&mut c, 8, 10);
        let extra_items = query_reply(
            &mut c,
            "8",
            r#"{"kind":"unchanged","resultId":"r","items":[]}"#,
        );
        assert!(matches!(
            extra_items.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(8),
                disposition: QueryDisposition::InvalidResult(QueryError::Schema(
                    SchemaError::UnknownField
                )),
                ..
            }]
        ));
        // Empty resultId rejected.
        start_diagnostic(&mut c, 9, 10);
        let empty_id = query_reply(&mut c, "9", r#"{"kind":"unchanged","resultId":""}"#);
        assert!(matches!(
            empty_id.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(9),
                disposition: QueryDisposition::InvalidResult(QueryError::InvalidResult),
                ..
            }]
        ));
        // Half-surrogate range rejected.
        start_diagnostic(&mut c, 10, 10);
        let half = query_reply(
            &mut c,
            "10",
            r#"{"kind":"full","items":[{"range":{"start":{"line":0,"character":2},"end":{"line":0,"character":3}},"message":"bad"}]}"#,
        );
        assert!(matches!(
            half.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(10),
                disposition: QueryDisposition::InvalidResult(QueryError::Schema(
                    SchemaError::InvalidDiagnostics
                )),
                ..
            }]
        ));
        // Edit makes pending pull diagnostic report stale.
        start_diagnostic(&mut c, 11, 10);
        write(&mut c, CHANGE, None);
        let stale = query_reply(&mut c, "11", r#"{"kind":"full","items":[]}"#);
        assert!(matches!(
            stale.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(11),
                disposition: QueryDisposition::Stale,
                ..
            }]
        ));
        assert_eq!(c.pending_query_count(), 0);
    }

    #[test]
    fn prepare_call_hierarchy_capability_validation_and_staleness() {
        use crate::{
            positions::EditError,
            query::{QueryResult, SymbolTag},
        };
        let mut unsupported = nav_ready(r#""hoverProvider":true"#, "utf-16");
        let req = |id: u32| {
            format!(
                r#"{{"jsonrpc":"2.0","id":{id},"method":"textDocument/prepareCallHierarchy","params":{{"textDocument":{{"uri":"{URI}"}},"position":{{"line":0,"character":1}}}}}}"#
            )
        };
        assert_eq!(
            unsupported.prepare_outgoing(e(1), &req(2), Some(10)).err(),
            Some(SessionError::UnsupportedOutgoing)
        );
        // Options object enables callHierarchyProvider.
        let mut c = nav_ready(
            r#""callHierarchyProvider":{"workDoneProgress":true}"#,
            "utf-16",
        );
        let start = |conn: &mut Connection, id: u32| {
            assert_eq!(write(conn, &req(id), Some(10)), WriteConfirmation::Recorded);
        };
        // Null result is valid (no call hierarchy item at position).
        start(&mut c, 2);
        let null_reply = query_reply(&mut c, "2", "null");
        assert!(matches!(
            null_reply.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(2),
                context,
                disposition: QueryDisposition::Fresh(QueryResult::NoResult),
            }] if context.kind() == QueryKind::PrepareCallHierarchy
        ));
        // Mixed same-source verified item + opaque foreign item.
        start(&mut c, 3);
        let ok = query_reply(
            &mut c,
            "3",
            r#"[{"name":"a","kind":12,"detail":"fn a()","uri":"fixture:///a","range":{"start":{"line":0,"character":0},"end":{"line":0,"character":3}},"selectionRange":{"start":{"line":0,"character":1},"end":{"line":0,"character":3}},"data":{"k":1}},{"name":"b","kind":6,"tags":[1],"uri":"file:///other.rs","range":{"start":{"line":5,"character":0},"end":{"line":5,"character":4}},"selectionRange":{"start":{"line":5,"character":0},"end":{"line":5,"character":2}}}]"#,
        );
        match ok.events.as_slice() {
            [Inbound::Query {
                id: Id::Number(3),
                context,
                disposition: QueryDisposition::Fresh(QueryResult::CallHierarchyItems(items)),
            }] => {
                assert_eq!(context.kind(), QueryKind::PrepareCallHierarchy);
                assert_eq!(items.len(), 2);
                assert_eq!(items[0].name, "a");
                assert_eq!(items[0].kind, 12);
                assert_eq!(items[0].detail.as_deref(), Some("fn a()"));
                assert!(items[0].tags.is_empty());
                assert!(items[0].source_range_verified);
                assert_eq!(items[1].name, "b");
                assert_eq!(items[1].kind, 6);
                assert_eq!(items[1].tags, vec![SymbolTag::Deprecated]);
                assert!(!items[1].source_range_verified);
            }
            _ => panic!("expected CallHierarchyItems"),
        }
        // Bare object (non-array) rejected.
        start(&mut c, 4);
        let bare = query_reply(
            &mut c,
            "4",
            r#"{"name":"a","kind":12,"uri":"fixture:///a","range":{"start":{"line":0,"character":0},"end":{"line":0,"character":1}},"selectionRange":{"start":{"line":0,"character":0},"end":{"line":0,"character":1}}}"#,
        );
        assert!(matches!(
            bare.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(4),
                disposition: QueryDisposition::InvalidResult(QueryError::InvalidResult),
                ..
            }]
        ));
        // selectionRange outside range rejected.
        start(&mut c, 5);
        let outside = query_reply(
            &mut c,
            "5",
            r#"[{"name":"a","kind":12,"uri":"fixture:///a","range":{"start":{"line":0,"character":1},"end":{"line":0,"character":3}},"selectionRange":{"start":{"line":0,"character":0},"end":{"line":0,"character":3}}}]"#,
        );
        assert!(matches!(
            outside.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(5),
                disposition: QueryDisposition::InvalidResult(QueryError::RangeOutsideContainer),
                ..
            }]
        ));
        // Out-of-range SymbolKind rejected.
        start(&mut c, 6);
        let bad_kind = query_reply(
            &mut c,
            "6",
            r#"[{"name":"a","kind":27,"uri":"fixture:///a","range":{"start":{"line":0,"character":0},"end":{"line":0,"character":1}},"selectionRange":{"start":{"line":0,"character":0},"end":{"line":0,"character":1}}}]"#,
        );
        assert!(matches!(
            bad_kind.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(6),
                disposition: QueryDisposition::InvalidResult(QueryError::UnsupportedResult),
                ..
            }]
        ));
        // Unknown field rejected.
        start(&mut c, 7);
        let extra = query_reply(
            &mut c,
            "7",
            r#"[{"name":"a","kind":12,"uri":"fixture:///a","range":{"start":{"line":0,"character":0},"end":{"line":0,"character":1}},"selectionRange":{"start":{"line":0,"character":0},"end":{"line":0,"character":1}},"extra":true}]"#,
        );
        assert!(matches!(
            extra.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(7),
                disposition: QueryDisposition::InvalidResult(QueryError::Schema(
                    SchemaError::UnknownField
                )),
                ..
            }]
        ));
        // Half-surrogate same-source range rejected.
        start(&mut c, 8);
        let half = query_reply(
            &mut c,
            "8",
            r#"[{"name":"a","kind":12,"uri":"fixture:///a","range":{"start":{"line":0,"character":2},"end":{"line":0,"character":3}},"selectionRange":{"start":{"line":0,"character":2},"end":{"line":0,"character":3}}}]"#,
        );
        assert!(matches!(
            half.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(8),
                disposition: QueryDisposition::InvalidResult(QueryError::Position(
                    EditError::SplitScalar
                )),
                ..
            }]
        ));
        // Edit makes pending prepareCallHierarchy query stale.
        start(&mut c, 9);
        write(&mut c, CHANGE, None);
        let stale = query_reply(&mut c, "9", "[]");
        assert!(matches!(
            stale.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(9),
                disposition: QueryDisposition::Stale,
                ..
            }]
        ));
        assert_eq!(c.pending_query_count(), 0);
    }

    #[test]
    fn prepare_rename_capability_validation_and_staleness() {
        use crate::{
            positions::{EditError, Position, Range},
            query::{PrepareRenameResult, QueryResult},
        };
        let req = |id: u32| {
            format!(
                r#"{{"jsonrpc":"2.0","id":{id},"method":"textDocument/prepareRename","params":{{"textDocument":{{"uri":"{URI}"}},"position":{{"line":0,"character":1}}}}}}"#
            )
        };
        // Bare `renameProvider: true` does NOT advertise prepareRename per LSP 3.17.
        let mut bare_rename = nav_ready(r#""renameProvider":true"#, "utf-16");
        assert_eq!(
            bare_rename.prepare_outgoing(e(1), &req(2), Some(10)).err(),
            Some(SessionError::UnsupportedOutgoing)
        );
        // `prepareProvider: false` also refuses prepareRename.
        let mut disabled = nav_ready(r#""renameProvider":{"prepareProvider":false}"#, "utf-16");
        assert_eq!(
            disabled.prepare_outgoing(e(1), &req(2), Some(10)).err(),
            Some(SessionError::UnsupportedOutgoing)
        );
        // `prepareProvider: true` enables prepareRename.
        let mut c = nav_ready(r#""renameProvider":{"prepareProvider":true}"#, "utf-16");
        let start = |conn: &mut Connection, id: u32| {
            assert_eq!(write(conn, &req(id), Some(10)), WriteConfirmation::Recorded);
        };
        // Null result is valid (position cannot be renamed).
        start(&mut c, 2);
        let null_reply = query_reply(&mut c, "2", "null");
        assert!(matches!(
            null_reply.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(2),
                context,
                disposition: QueryDisposition::Fresh(QueryResult::NoResult),
            }] if context.kind() == QueryKind::PrepareRename
        ));
        // Bare Range result verified against current source.
        start(&mut c, 3);
        let range_reply = query_reply(
            &mut c,
            "3",
            r#"{"start":{"line":0,"character":1},"end":{"line":0,"character":3}}"#,
        );
        assert!(matches!(
            range_reply.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(3),
                disposition: QueryDisposition::Fresh(QueryResult::PrepareRename(
                    PrepareRenameResult::Range(Range {
                        start: Position {
                            line: 0,
                            character: 1
                        },
                        end: Position {
                            line: 0,
                            character: 3
                        },
                    })
                )),
                ..
            }]
        ));
        // Range + placeholder result.
        start(&mut c, 4);
        let placeholder_reply = query_reply(
            &mut c,
            "4",
            r#"{"range":{"start":{"line":0,"character":1},"end":{"line":0,"character":3}},"placeholder":"😀"}"#,
        );
        assert!(matches!(
            placeholder_reply.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(4),
                disposition: QueryDisposition::Fresh(QueryResult::PrepareRename(
                    PrepareRenameResult::RangeWithPlaceholder { ref placeholder, .. }
                )),
                ..
            }] if placeholder == "😀"
        ));
        // DefaultBehavior result.
        start(&mut c, 5);
        let default_reply = query_reply(&mut c, "5", r#"{"defaultBehavior":true}"#);
        assert!(matches!(
            default_reply.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(5),
                disposition: QueryDisposition::Fresh(QueryResult::PrepareRename(
                    PrepareRenameResult::DefaultBehavior(true)
                )),
                ..
            }]
        ));
        // Empty placeholder rejected.
        start(&mut c, 6);
        let empty_ph = query_reply(
            &mut c,
            "6",
            r#"{"range":{"start":{"line":0,"character":1},"end":{"line":0,"character":3}},"placeholder":""}"#,
        );
        assert!(matches!(
            empty_ph.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(6),
                disposition: QueryDisposition::InvalidResult(QueryError::InvalidResult),
                ..
            }]
        ));
        // Unknown field rejected.
        start(&mut c, 7);
        let extra = query_reply(&mut c, "7", r#"{"defaultBehavior":true,"extra":1}"#);
        assert!(matches!(
            extra.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(7),
                disposition: QueryDisposition::InvalidResult(QueryError::Schema(
                    SchemaError::UnknownField
                )),
                ..
            }]
        ));
        // Half-surrogate range rejected.
        start(&mut c, 8);
        let half = query_reply(
            &mut c,
            "8",
            r#"{"start":{"line":0,"character":2},"end":{"line":0,"character":3}}"#,
        );
        assert!(matches!(
            half.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(8),
                disposition: QueryDisposition::InvalidResult(QueryError::Position(
                    EditError::SplitScalar
                )),
                ..
            }]
        ));
        // Edit makes pending prepareRename query stale.
        start(&mut c, 9);
        write(&mut c, CHANGE, None);
        let stale = query_reply(&mut c, "9", r#"{"defaultBehavior":true}"#);
        assert!(matches!(
            stale.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(9),
                disposition: QueryDisposition::Stale,
                ..
            }]
        ));
        assert_eq!(c.pending_query_count(), 0);
    }

    #[test]
    fn folding_range_capability_validation_and_staleness() {
        use crate::{
            positions::EditError,
            query::{FoldingRange, FoldingRangeKind, QueryResult, QueryTarget},
        };
        let req = |id: u32| {
            format!(
                r#"{{"jsonrpc":"2.0","id":{id},"method":"textDocument/foldingRange","params":{{"textDocument":{{"uri":"{URI}"}}}}}}"#
            )
        };
        // Refused without foldingRangeProvider capability.
        let mut unsupported = nav_ready(r#""hoverProvider":true"#, "utf-16");
        assert_eq!(
            unsupported.prepare_outgoing(e(1), &req(2), Some(10)).err(),
            Some(SessionError::UnsupportedOutgoing)
        );
        // Enabled when foldingRangeProvider is advertised (boolean or options object).
        let mut c = nav_ready(r#""foldingRangeProvider":{}"#, "utf-16");
        let start = |conn: &mut Connection, id: u32| {
            assert_eq!(write(conn, &req(id), Some(10)), WriteConfirmation::Recorded);
        };
        // Rejects extra position field in params.
        assert_eq!(
            c.prepare_outgoing(
                e(1),
                &format!(
                    r#"{{"jsonrpc":"2.0","id":2,"method":"textDocument/foldingRange","params":{{"textDocument":{{"uri":"{URI}"}},"position":{{"line":0,"character":0}}}}}}"#
                ),
                Some(10),
            )
            .err(),
            Some(SessionError::Query(QueryError::Schema(
                SchemaError::UnknownField
            )))
        );
        // Null result is valid (no folding ranges).
        start(&mut c, 2);
        let null_reply = query_reply(&mut c, "2", "null");
        assert!(matches!(
            null_reply.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(2),
                context,
                disposition: QueryDisposition::Fresh(QueryResult::NoResult),
            }] if context.kind() == QueryKind::FoldingRange
                && context.target() == QueryTarget::WholeDocument
                && context.position().is_none()
        ));
        // Valid array with optional kind, character endpoints, and collapsedText.
        start(&mut c, 3);
        let valid = query_reply(
            &mut c,
            "3",
            r#"[{"startLine":0,"startCharacter":1,"endLine":1,"endCharacter":1,"kind":"region","collapsedText":"..."},{"startLine":0,"endLine":0,"kind":"comment"}]"#,
        );
        assert!(matches!(
            valid.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(3),
                disposition: QueryDisposition::Fresh(QueryResult::FoldingRanges(ref items)),
                ..
            }] if items.as_slice() == [
                FoldingRange {
                    start_line: 0,
                    start_character: Some(1),
                    end_line: 1,
                    end_character: Some(1),
                    kind: Some(FoldingRangeKind::Region),
                    collapsed_text: Some("...".to_string()),
                },
                FoldingRange {
                    start_line: 0,
                    start_character: None,
                    end_line: 0,
                    end_character: None,
                    kind: Some(FoldingRangeKind::Comment),
                    collapsed_text: None,
                },
            ]
        ));
        // Bare object rejected.
        start(&mut c, 4);
        let bare = query_reply(&mut c, "4", r#"{"startLine":0,"endLine":1}"#);
        assert!(matches!(
            bare.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(4),
                disposition: QueryDisposition::InvalidResult(QueryError::InvalidResult),
                ..
            }]
        ));
        // Reversed lines rejected.
        start(&mut c, 5);
        let rev = query_reply(&mut c, "5", r#"[{"startLine":1,"endLine":0}]"#);
        assert!(matches!(
            rev.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(5),
                disposition: QueryDisposition::InvalidResult(QueryError::ReversedRange),
                ..
            }]
        ));
        // Unknown kind rejected.
        start(&mut c, 6);
        let bad_kind = query_reply(
            &mut c,
            "6",
            r#"[{"startLine":0,"endLine":1,"kind":"custom"}]"#,
        );
        assert!(matches!(
            bad_kind.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(6),
                disposition: QueryDisposition::InvalidResult(QueryError::UnsupportedResult),
                ..
            }]
        ));
        // Half-surrogate character endpoint rejected.
        start(&mut c, 7);
        let split = query_reply(
            &mut c,
            "7",
            r#"[{"startLine":0,"startCharacter":2,"endLine":1}]"#,
        );
        assert!(matches!(
            split.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(7),
                disposition: QueryDisposition::InvalidResult(QueryError::Position(
                    EditError::SplitScalar
                )),
                ..
            }]
        ));
        // Unknown field rejected.
        start(&mut c, 8);
        let extra = query_reply(&mut c, "8", r#"[{"startLine":0,"endLine":1,"extra":true}]"#);
        assert!(matches!(
            extra.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(8),
                disposition: QueryDisposition::InvalidResult(QueryError::Schema(
                    SchemaError::UnknownField
                )),
                ..
            }]
        ));
        // Edit makes pending foldingRange query stale.
        start(&mut c, 9);
        write(&mut c, CHANGE, None);
        let stale = query_reply(&mut c, "9", r#"[{"startLine":0,"endLine":1}]"#);
        assert!(matches!(
            stale.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(9),
                disposition: QueryDisposition::Stale,
                ..
            }]
        ));
        assert_eq!(c.pending_query_count(), 0);
    }

    #[test]
    fn call_hierarchy_incoming_and_outgoing_calls_enforce_bounds_and_staleness() {
        use crate::{positions::EditError, query::QueryResult};
        let valid_item = r#"{"name":"a","kind":12,"uri":"fixture:///a","range":{"start":{"line":0,"character":0},"end":{"line":0,"character":4}},"selectionRange":{"start":{"line":0,"character":1},"end":{"line":0,"character":3}}}"#;
        let incoming = |id: u32, params: &str| {
            format!(
                r#"{{"jsonrpc":"2.0","id":{id},"method":"callHierarchy/incomingCalls","params":{params}}}"#
            )
        };
        let outgoing = |id: u32, params: &str| {
            format!(
                r#"{{"jsonrpc":"2.0","id":{id},"method":"callHierarchy/outgoingCalls","params":{params}}}"#
            )
        };

        // Capability gating: false rejects both.
        let mut disabled = nav_ready(r#""callHierarchyProvider":false"#, "utf-16");
        assert_eq!(
            disabled
                .prepare_outgoing(
                    e(1),
                    &incoming(2, &format!(r#"{{"item":{valid_item}}}"#)),
                    Some(10),
                )
                .err(),
            Some(SessionError::UnsupportedOutgoing)
        );
        assert_eq!(
            disabled
                .prepare_outgoing(
                    e(1),
                    &outgoing(2, &format!(r#"{{"item":{valid_item}}}"#)),
                    Some(10),
                )
                .err(),
            Some(SessionError::UnsupportedOutgoing)
        );

        let mut c = nav_ready(r#""callHierarchyProvider":true"#, "utf-16");
        // Admission validation.
        assert_eq!(
            c.prepare_outgoing(e(1), &incoming(2, r#"{}"#), Some(10))
                .err(),
            Some(SessionError::Query(QueryError::Schema(
                SchemaError::MissingField
            )))
        );
        assert_eq!(
            c.prepare_outgoing(
                e(1),
                &incoming(2, &format!(r#"{{"item":{valid_item},"extra":true}}"#)),
                Some(10),
            )
            .err(),
            Some(SessionError::Query(QueryError::Schema(
                SchemaError::UnknownField
            )))
        );
        let foreign_item = r#"{"name":"f","kind":12,"uri":"fixture:///other.rs","range":{"start":{"line":0,"character":0},"end":{"line":0,"character":1}},"selectionRange":{"start":{"line":0,"character":0},"end":{"line":0,"character":1}}}"#;
        assert_eq!(
            c.prepare_outgoing(
                e(1),
                &incoming(2, &format!(r#"{{"item":{foreign_item}}}"#)),
                Some(10),
            )
            .err(),
            Some(SessionError::Query(QueryError::DocumentNotOpen))
        );
        let oob_item = r#"{"name":"a","kind":12,"uri":"fixture:///a","range":{"start":{"line":0,"character":0},"end":{"line":9,"character":0}},"selectionRange":{"start":{"line":0,"character":0},"end":{"line":0,"character":1}}}"#;
        assert_eq!(
            c.prepare_outgoing(
                e(1),
                &outgoing(2, &format!(r#"{{"item":{oob_item}}}"#)),
                Some(10),
            )
            .err(),
            Some(SessionError::Query(QueryError::Position(
                EditError::LineOutside
            )))
        );
        let reversed_item = r#"{"name":"a","kind":12,"uri":"fixture:///a","range":{"start":{"line":0,"character":3},"end":{"line":0,"character":1}},"selectionRange":{"start":{"line":0,"character":1},"end":{"line":0,"character":1}}}"#;
        assert_eq!(
            c.prepare_outgoing(
                e(1),
                &incoming(2, &format!(r#"{{"item":{reversed_item}}}"#)),
                Some(10),
            )
            .err(),
            Some(SessionError::Query(QueryError::ReversedRange))
        );
        let outside_sel_item = r#"{"name":"a","kind":12,"uri":"fixture:///a","range":{"start":{"line":0,"character":0},"end":{"line":0,"character":2}},"selectionRange":{"start":{"line":0,"character":1},"end":{"line":0,"character":3}}}"#;
        assert_eq!(
            c.prepare_outgoing(
                e(1),
                &incoming(2, &format!(r#"{{"item":{outside_sel_item}}}"#)),
                Some(10),
            )
            .err(),
            Some(SessionError::Query(QueryError::RangeOutsideContainer))
        );
        let bad_kind_item = r#"{"name":"a","kind":99,"uri":"fixture:///a","range":{"start":{"line":0,"character":0},"end":{"line":0,"character":1}},"selectionRange":{"start":{"line":0,"character":0},"end":{"line":0,"character":1}}}"#;
        assert_eq!(
            c.prepare_outgoing(
                e(1),
                &incoming(2, &format!(r#"{{"item":{bad_kind_item}}}"#)),
                Some(10),
            )
            .err(),
            Some(SessionError::Query(QueryError::UnsupportedResult))
        );

        let params = format!(r#"{{"item":{valid_item}}}"#);
        let start_in = |conn: &mut Connection, id: u32| {
            assert_eq!(
                write(conn, &incoming(id, &params), Some(10)),
                WriteConfirmation::Recorded
            );
        };
        let start_out = |conn: &mut Connection, id: u32| {
            assert_eq!(
                write(conn, &outgoing(id, &params), Some(10)),
                WriteConfirmation::Recorded
            );
        };

        // incomingCalls: null is valid.
        start_in(&mut c, 2);
        let null_in = query_reply(&mut c, "2", "null");
        assert!(matches!(
            null_in.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(2),
                context,
                disposition: QueryDisposition::Fresh(QueryResult::NoResult),
            }] if context.kind() == QueryKind::CallHierarchyIncomingCalls
        ));

        // incomingCalls: local verified + foreign unverified.
        start_in(&mut c, 3);
        let ok_in = query_reply(
            &mut c,
            "3",
            r#"[{"from":{"name":"local_caller","kind":12,"uri":"fixture:///a","range":{"start":{"line":0,"character":0},"end":{"line":1,"character":1}},"selectionRange":{"start":{"line":0,"character":1},"end":{"line":0,"character":3}}},"fromRanges":[{"start":{"line":0,"character":1},"end":{"line":0,"character":3}}]},{"from":{"name":"foreign_caller","kind":12,"uri":"fixture:///caller.rs","range":{"start":{"line":2,"character":0},"end":{"line":2,"character":8}},"selectionRange":{"start":{"line":2,"character":0},"end":{"line":2,"character":6}}},"fromRanges":[{"start":{"line":99,"character":0},"end":{"line":99,"character":4}}]}]"#,
        );
        match ok_in.events.as_slice() {
            [Inbound::Query {
                id: Id::Number(3),
                context,
                disposition: QueryDisposition::Fresh(QueryResult::CallHierarchyIncomingCalls(calls)),
            }] => {
                assert_eq!(context.kind(), QueryKind::CallHierarchyIncomingCalls);
                assert_eq!(calls.len(), 2);
                assert_eq!(calls[0].from.name, "local_caller");
                assert!(calls[0].from_ranges_verified);
                assert!(calls[0].from.source_range_verified);
                assert_eq!(calls[1].from.name, "foreign_caller");
                assert!(!calls[1].from_ranges_verified);
                assert!(!calls[1].from.source_range_verified);
            }
            _ => panic!("expected fresh incomingCalls"),
        }

        // incomingCalls: out-of-bounds local fromRange rejected.
        start_in(&mut c, 4);
        let bad_local = query_reply(
            &mut c,
            "4",
            r#"[{"from":{"name":"local_caller","kind":12,"uri":"fixture:///a","range":{"start":{"line":0,"character":0},"end":{"line":0,"character":4}},"selectionRange":{"start":{"line":0,"character":0},"end":{"line":0,"character":1}}},"fromRanges":[{"start":{"line":5,"character":0},"end":{"line":5,"character":1}}]}]"#,
        );
        assert!(matches!(
            bad_local.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(4),
                disposition: QueryDisposition::InvalidResult(QueryError::Position(
                    EditError::LineOutside
                )),
                ..
            }]
        ));

        // incomingCalls: reversed foreign fromRange rejected.
        start_in(&mut c, 5);
        let rev_foreign = query_reply(
            &mut c,
            "5",
            r#"[{"from":{"name":"foreign_caller","kind":12,"uri":"fixture:///caller.rs","range":{"start":{"line":2,"character":0},"end":{"line":2,"character":8}},"selectionRange":{"start":{"line":2,"character":0},"end":{"line":2,"character":6}}},"fromRanges":[{"start":{"line":3,"character":0},"end":{"line":2,"character":0}}]}]"#,
        );
        assert!(matches!(
            rev_foreign.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(5),
                disposition: QueryDisposition::InvalidResult(QueryError::ReversedRange),
                ..
            }]
        ));

        // incomingCalls: unknown field rejected.
        start_in(&mut c, 6);
        let extra_in = query_reply(
            &mut c,
            "6",
            r#"[{"from":{"name":"local_caller","kind":12,"uri":"fixture:///a","range":{"start":{"line":0,"character":0},"end":{"line":0,"character":4}},"selectionRange":{"start":{"line":0,"character":0},"end":{"line":0,"character":1}}},"fromRanges":[],"extra":1}]"#,
        );
        assert!(matches!(
            extra_in.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(6),
                disposition: QueryDisposition::InvalidResult(QueryError::Schema(
                    SchemaError::UnknownField
                )),
                ..
            }]
        ));

        // outgoingCalls: null is valid.
        start_out(&mut c, 7);
        let null_out = query_reply(&mut c, "7", "null");
        assert!(matches!(
            null_out.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(7),
                context,
                disposition: QueryDisposition::Fresh(QueryResult::NoResult),
            }] if context.kind() == QueryKind::CallHierarchyOutgoingCalls
        ));

        // outgoingCalls: foreign callee accepted when caller fromRanges are verified on open doc.
        start_out(&mut c, 8);
        let ok_out = query_reply(
            &mut c,
            "8",
            r#"[{"to":{"name":"callee","kind":12,"uri":"fixture:///callee.rs","range":{"start":{"line":10,"character":0},"end":{"line":10,"character":9}},"selectionRange":{"start":{"line":10,"character":0},"end":{"line":10,"character":6}}},"fromRanges":[{"start":{"line":0,"character":1},"end":{"line":0,"character":3}}]}]"#,
        );
        match ok_out.events.as_slice() {
            [Inbound::Query {
                id: Id::Number(8),
                context,
                disposition: QueryDisposition::Fresh(QueryResult::CallHierarchyOutgoingCalls(calls)),
            }] => {
                assert_eq!(context.kind(), QueryKind::CallHierarchyOutgoingCalls);
                assert_eq!(calls.len(), 1);
                assert_eq!(calls[0].to.name, "callee");
                assert!(!calls[0].to.source_range_verified);
                assert_eq!(calls[0].from_ranges.len(), 1);
            }
            _ => panic!("expected fresh outgoingCalls"),
        }

        // outgoingCalls: out-of-bounds fromRanges rejected even when `to` is foreign.
        start_out(&mut c, 9);
        let bad_out = query_reply(
            &mut c,
            "9",
            r#"[{"to":{"name":"callee","kind":12,"uri":"fixture:///callee.rs","range":{"start":{"line":10,"character":0},"end":{"line":10,"character":9}},"selectionRange":{"start":{"line":10,"character":0},"end":{"line":10,"character":6}}},"fromRanges":[{"start":{"line":10,"character":0},"end":{"line":10,"character":1}}]}]"#,
        );
        assert!(matches!(
            bad_out.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(9),
                disposition: QueryDisposition::InvalidResult(QueryError::Position(
                    EditError::LineOutside
                )),
                ..
            }]
        ));

        // Edit makes pending incomingCalls and outgoingCalls stale.
        start_in(&mut c, 10);
        start_out(&mut c, 11);
        write(&mut c, CHANGE, None);
        let stale_in = query_reply(&mut c, "10", "[]");
        let stale_out = query_reply(&mut c, "11", "[]");
        assert!(matches!(
            stale_in.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(10),
                disposition: QueryDisposition::Stale,
                ..
            }]
        ));
        assert!(matches!(
            stale_out.events.as_slice(),
            [Inbound::Query {
                id: Id::Number(11),
                disposition: QueryDisposition::Stale,
                ..
            }]
        ));
        assert_eq!(c.pending_query_count(), 0);
    }
}
