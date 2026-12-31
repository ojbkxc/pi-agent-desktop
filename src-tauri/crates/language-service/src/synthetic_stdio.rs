//! Fixed, finite synthetic stdio fixture. No filesystem, command dispatch,
//! server installation, networking, real project/model or arbitrary method handling.
//! Only built under explicit development/test feature; NOT a shipped LSP server.
use crate::{
    documents::{DiagnosticObservation, DocumentEvent, Documents, PositionEncoding, SchemaError},
    encode,
    jsonrpc::{parse, Message},
    lifecycle::{Flow, Observation, Phase, Reply, RequestKind, Tracker},
    positions::{byte_offset, Position},
    Decoder,
};
use std::{
    io::{Read, Write},
    num::NonZeroU64,
};

pub const MAX_FIXTURE_BYTES: usize = 16 * 1024;
pub const MAX_FIXTURE_FRAME: usize = 4096;
pub const URI: &str = "fixture:///note.rs";
pub const OPEN_TEXT: &str = "a😀b\r\nc";
pub const CHANGED_TEXT: &str = "a界X\r\nc";
pub const CLIENT: [&str; 20] = [
    r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"processId":null,"rootUri":null,"capabilities":{"general":{"positionEncodings":["utf-16"]},"textDocument":{"documentSymbol":{"hierarchicalDocumentSymbolSupport":true}}}}}"#,
    r#"{"jsonrpc":"2.0","method":"initialized","params":{}}"#,
    r#"{"jsonrpc":"2.0","method":"textDocument/didOpen","params":{"textDocument":{"uri":"fixture:///note.rs","languageId":"fixture","version":1,"text":"a😀b\r\nc"}}}"#,
    r#"{"jsonrpc":"2.0","method":"textDocument/didChange","params":{"textDocument":{"uri":"fixture:///note.rs","version":2},"contentChanges":[{"range":{"start":{"line":0,"character":1},"end":{"line":0,"character":3}},"rangeLength":2,"text":"界"},{"range":{"start":{"line":0,"character":2},"end":{"line":0,"character":3}},"rangeLength":1,"text":"X"}]}}"#,
    r#"{"jsonrpc":"2.0","id":2,"method":"textDocument/hover","params":{"textDocument":{"uri":"fixture:///note.rs"},"position":{"line":0,"character":1}}}"#,
    r#"{"jsonrpc":"2.0","id":3,"method":"textDocument/definition","params":{"textDocument":{"uri":"fixture:///note.rs"},"position":{"line":0,"character":1}}}"#,
    r#"{"jsonrpc":"2.0","id":4,"method":"textDocument/documentSymbol","params":{"textDocument":{"uri":"fixture:///note.rs"}}}"#,
    r#"{"jsonrpc":"2.0","id":5,"method":"textDocument/references","params":{"textDocument":{"uri":"fixture:///note.rs"},"position":{"line":0,"character":1},"context":{"includeDeclaration":true}}}"#,
    r#"{"jsonrpc":"2.0","id":6,"method":"textDocument/declaration","params":{"textDocument":{"uri":"fixture:///note.rs"},"position":{"line":0,"character":1}}}"#,
    r#"{"jsonrpc":"2.0","id":7,"method":"textDocument/typeDefinition","params":{"textDocument":{"uri":"fixture:///note.rs"},"position":{"line":0,"character":1}}}"#,
    r#"{"jsonrpc":"2.0","id":8,"method":"textDocument/implementation","params":{"textDocument":{"uri":"fixture:///note.rs"},"position":{"line":0,"character":1}}}"#,
    r#"{"jsonrpc":"2.0","id":9,"method":"textDocument/documentHighlight","params":{"textDocument":{"uri":"fixture:///note.rs"},"position":{"line":0,"character":1}}}"#,
    r#"{"jsonrpc":"2.0","id":10,"method":"textDocument/diagnostic","params":{"textDocument":{"uri":"fixture:///note.rs"},"identifier":"fixture-pull"}}"#,
    r#"{"jsonrpc":"2.0","id":11,"method":"textDocument/prepareCallHierarchy","params":{"textDocument":{"uri":"fixture:///note.rs"},"position":{"line":0,"character":1}}}"#,
    r#"{"jsonrpc":"2.0","id":12,"method":"textDocument/prepareRename","params":{"textDocument":{"uri":"fixture:///note.rs"},"position":{"line":0,"character":1}}}"#,
    r#"{"jsonrpc":"2.0","id":13,"method":"textDocument/foldingRange","params":{"textDocument":{"uri":"fixture:///note.rs"}}}"#,
    r#"{"jsonrpc":"2.0","id":14,"method":"callHierarchy/incomingCalls","params":{"item":{"name":"fixture_fn","kind":12,"detail":"fn()","uri":"fixture:///note.rs","range":{"start":{"line":0,"character":0},"end":{"line":1,"character":1}},"selectionRange":{"start":{"line":0,"character":1},"end":{"line":0,"character":2}},"data":{"token":1}}}}"#,
    r#"{"jsonrpc":"2.0","id":15,"method":"callHierarchy/outgoingCalls","params":{"item":{"name":"fixture_fn","kind":12,"detail":"fn()","uri":"fixture:///note.rs","range":{"start":{"line":0,"character":0},"end":{"line":1,"character":1}},"selectionRange":{"start":{"line":0,"character":1},"end":{"line":0,"character":2}},"data":{"token":1}}}}"#,
    r#"{"jsonrpc":"2.0","id":16,"method":"shutdown"}"#,
    r#"{"jsonrpc":"2.0","method":"exit"}"#,
];
pub const SERVER: [&str; 18] = [
    r#"{"jsonrpc":"2.0","id":1,"result":{"capabilities":{"positionEncoding":"utf-16","textDocumentSync":2,"hoverProvider":true,"definitionProvider":true,"declarationProvider":true,"typeDefinitionProvider":true,"implementationProvider":true,"referencesProvider":true,"documentHighlightProvider":true,"diagnosticProvider":true,"documentSymbolProvider":true,"callHierarchyProvider":true,"renameProvider":{"prepareProvider":true},"foldingRangeProvider":true}}}"#,
    r#"{"jsonrpc":"2.0","method":"textDocument/publishDiagnostics","params":{"uri":"fixture:///note.rs","version":1,"diagnostics":[{"range":{"start":{"line":0,"character":1},"end":{"line":0,"character":3}},"message":"fixture initial"}]}}"#,
    r#"{"jsonrpc":"2.0","method":"textDocument/publishDiagnostics","params":{"uri":"fixture:///note.rs","version":2,"diagnostics":[{"range":{"start":{"line":0,"character":1},"end":{"line":0,"character":2}},"message":"fixture changed"},{"range":{"start":{"line":0,"character":3},"end":{"line":1,"character":1}},"message":"fixture cross CRLF"}]}}"#,
    r#"{"jsonrpc":"2.0","id":2,"result":{"contents":{"kind":"plaintext","value":"fixture hover"}}}"#,
    r#"{"jsonrpc":"2.0","id":3,"result":{"uri":"fixture:///note.rs","range":{"start":{"line":0,"character":1},"end":{"line":0,"character":2}}}}"#,
    r#"{"jsonrpc":"2.0","id":4,"result":[{"name":"fixture parent","kind":5,"range":{"start":{"line":0,"character":0},"end":{"line":1,"character":1}},"selectionRange":{"start":{"line":0,"character":1},"end":{"line":0,"character":2}},"children":[{"name":"fixture child","kind":6,"range":{"start":{"line":0,"character":1},"end":{"line":0,"character":2}},"selectionRange":{"start":{"line":0,"character":1},"end":{"line":0,"character":2}}}]}]}"#,
    r#"{"jsonrpc":"2.0","id":5,"result":[{"uri":"fixture:///note.rs","range":{"start":{"line":0,"character":1},"end":{"line":0,"character":2}}},{"uri":"fixture:///other.rs","range":{"start":{"line":4,"character":0},"end":{"line":4,"character":3}}}]}"#,
    r#"{"jsonrpc":"2.0","id":6,"result":{"uri":"fixture:///note.rs","range":{"start":{"line":0,"character":1},"end":{"line":0,"character":2}}}}"#,
    r#"{"jsonrpc":"2.0","id":7,"result":[{"uri":"fixture:///note.rs","range":{"start":{"line":0,"character":0},"end":{"line":0,"character":2}}},{"uri":"fixture:///types.rs","range":{"start":{"line":2,"character":0},"end":{"line":2,"character":5}}}]}"#,
    r#"{"jsonrpc":"2.0","id":8,"result":[{"uri":"fixture:///impl.rs","range":{"start":{"line":7,"character":2},"end":{"line":7,"character":10}}}]}"#,
    r#"{"jsonrpc":"2.0","id":9,"result":[{"range":{"start":{"line":0,"character":1},"end":{"line":0,"character":2}},"kind":2},{"range":{"start":{"line":0,"character":3},"end":{"line":1,"character":1}},"kind":3}]}"#,
    r#"{"jsonrpc":"2.0","id":10,"result":{"kind":"full","resultId":"rev-2","items":[{"range":{"start":{"line":0,"character":1},"end":{"line":0,"character":2}},"message":"fixture pull"},{"range":{"start":{"line":0,"character":3},"end":{"line":1,"character":1}},"message":"fixture pull cross CRLF"}]}}"#,
    r#"{"jsonrpc":"2.0","id":11,"result":[{"name":"fixture_fn","kind":12,"detail":"fn()","uri":"fixture:///note.rs","range":{"start":{"line":0,"character":0},"end":{"line":1,"character":1}},"selectionRange":{"start":{"line":0,"character":1},"end":{"line":0,"character":2}},"data":{"token":1}},{"name":"remote_fn","kind":12,"tags":[1],"uri":"fixture:///caller.rs","range":{"start":{"line":2,"character":0},"end":{"line":2,"character":9}},"selectionRange":{"start":{"line":2,"character":0},"end":{"line":2,"character":5}}}]}"#,
    r#"{"jsonrpc":"2.0","id":12,"result":{"range":{"start":{"line":0,"character":1},"end":{"line":0,"character":2}},"placeholder":"界"}}"#,
    r#"{"jsonrpc":"2.0","id":13,"result":[{"startLine":0,"startCharacter":1,"endLine":1,"endCharacter":1,"kind":"region","collapsedText":"..."}]}"#,
    r#"{"jsonrpc":"2.0","id":14,"result":[{"from":{"name":"fixture_caller","kind":12,"uri":"fixture:///note.rs","range":{"start":{"line":0,"character":0},"end":{"line":1,"character":1}},"selectionRange":{"start":{"line":0,"character":1},"end":{"line":0,"character":2}}},"fromRanges":[{"start":{"line":0,"character":1},"end":{"line":0,"character":2}}]},{"from":{"name":"remote_caller","kind":12,"uri":"fixture:///caller.rs","range":{"start":{"line":2,"character":0},"end":{"line":2,"character":9}},"selectionRange":{"start":{"line":2,"character":0},"end":{"line":2,"character":5}}},"fromRanges":[{"start":{"line":2,"character":1},"end":{"line":2,"character":4}}]}]}"#,
    r#"{"jsonrpc":"2.0","id":15,"result":[{"to":{"name":"remote_callee","kind":12,"uri":"fixture:///callee.rs","range":{"start":{"line":4,"character":0},"end":{"line":4,"character":9}},"selectionRange":{"start":{"line":4,"character":0},"end":{"line":4,"character":6}}},"fromRanges":[{"start":{"line":0,"character":1},"end":{"line":0,"character":2}}]}]}"#,
    r#"{"jsonrpc":"2.0","id":16,"result":null}"#,
];
/// One exact finite alternative for an invalid current diagnostic.
pub const BAD_DIAGNOSTIC_INIT: &str = r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"processId":null,"rootUri":null,"clientInfo":{"name":"fixture-invalid-diagnostic"},"capabilities":{"general":{"positionEncodings":["utf-16"]},"textDocument":{"documentSymbol":{"hierarchicalDocumentSymbolSupport":true}}}}}"#;
pub const BAD_DIAGNOSTIC: &str = r#"{"jsonrpc":"2.0","method":"textDocument/publishDiagnostics","params":{"uri":"fixture:///note.rs","version":1,"diagnostics":[{"range":{"start":{"line":0,"character":2},"end":{"line":0,"character":3}},"message":"fixture half surrogate"}]}}"#;
const C: Flow = Flow::ClientToServer;
const S: Flow = Flow::ServerToClient;
fn epoch() -> NonZeroU64 {
    NonZeroU64::new(1).expect("fixed synthetic epoch")
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FixtureError {
    Read,
    Write,
    Bounds,
    Frame,
    Unexpected,
    State,
    Incomplete,
    IntentionalInvalidDiagnostic,
}
struct Fixture {
    tracker: Tracker,
    documents: Option<Documents>,
    step: usize,
    bad_diagnostic: bool,
}
impl Fixture {
    fn new() -> Self {
        Self {
            tracker: Tracker::new(),
            documents: None,
            step: 0,
            bad_diagnostic: false,
        }
    }
    fn send(
        &mut self,
        index: usize,
        expected: Option<RequestKind>,
        out: &mut impl Write,
    ) -> Result<(), FixtureError> {
        let body = SERVER[index];
        let message = parse(body).map_err(|_| FixtureError::State)?;
        let observed = self
            .tracker
            .observe(S, &message, None)
            .map_err(|_| FixtureError::State)?;
        let valid = match expected {
            Some(kind) => {
                matches!(observed,Observation::Matched{kind:actual,reply:Reply::Success}if actual==kind)
            }
            None => matches!(observed, Observation::Notification),
        };
        if !valid {
            return Err(FixtureError::State);
        }
        if expected.is_none() {
            let docs = self.documents.as_mut().ok_or(FixtureError::State)?;
            if docs
                .observe(epoch(), S, &message)
                .map_err(|_| FixtureError::State)?
                != DocumentEvent::Diagnostics(DiagnosticObservation::ObservedCurrent)
            {
                return Err(FixtureError::State);
            }
        }
        let frame = encode(body).map_err(|_| FixtureError::State)?;
        out.write_all(&frame)
            .and_then(|_| out.flush())
            .map_err(|_| FixtureError::Write)
    }
    fn receive(&mut self, body: &str, out: &mut impl Write) -> Result<(), FixtureError> {
        if self.step == 0 && body == BAD_DIAGNOSTIC_INIT {
            self.bad_diagnostic = true;
        }
        let expected = if self.bad_diagnostic {
            match self.step {
                0 => Some(BAD_DIAGNOSTIC_INIT),
                1 | 2 => CLIENT.get(self.step).copied(),
                _ => None,
            }
        } else {
            CLIENT.get(self.step).copied()
        };
        if body.len() > MAX_FIXTURE_FRAME || expected != Some(body) {
            return Err(FixtureError::Unexpected);
        }
        let message = parse(body).map_err(|_| FixtureError::State)?;
        self.tracker
            .advance(self.step as u64)
            .map_err(|_| FixtureError::State)?;
        let deadline = matches!(&message, Message::Request { .. }).then_some(100);
        let observed = self
            .tracker
            .observe(C, &message, deadline)
            .map_err(|_| FixtureError::State)?;
        match self.step {
            0 => {
                if !matches!(observed, Observation::Admitted(RequestKind::Initialize)) {
                    return Err(FixtureError::State);
                }
                self.send(0, Some(RequestKind::Initialize), out)?;
                let encoding = self
                    .tracker
                    .negotiated_encoding()
                    .ok_or(FixtureError::State)?;
                if encoding != PositionEncoding::Utf16
                    || self.tracker.phase() != Phase::AwaitInitialized
                {
                    return Err(FixtureError::State);
                }
                self.documents = Some(Documents::with_encoding(epoch(), encoding));
            }
            1 => {
                if !matches!(observed, Observation::Initialized)
                    || self.tracker.phase() != Phase::Ready
                {
                    return Err(FixtureError::State);
                }
            }
            2 | 3 => {
                if !matches!(observed, Observation::Notification) {
                    return Err(FixtureError::State);
                }
                let docs = self.documents.as_mut().ok_or(FixtureError::State)?;
                let expected = if self.step == 2 {
                    (DocumentEvent::Opened, OPEN_TEXT, 1, 1)
                } else {
                    (DocumentEvent::Changed, CHANGED_TEXT, 2, 2)
                };
                if docs
                    .observe(epoch(), C, &message)
                    .map_err(|_| FixtureError::State)?
                    != expected.0
                    || docs.text(epoch(), URI) != Some(expected.1)
                    || docs.revision(epoch(), URI) != Some(expected.2)
                {
                    return Err(FixtureError::State);
                }
                if self.bad_diagnostic && self.step == 2 {
                    // Fixed negative peer: local validation must refuse the exact
                    // invalid range; emit only this constant and terminate nonzero.
                    let invalid = parse(BAD_DIAGNOSTIC).map_err(|_| FixtureError::State)?;
                    if docs.observe(epoch(), S, &invalid) != Err(SchemaError::InvalidDiagnostics) {
                        return Err(FixtureError::State);
                    }
                    if !matches!(
                        self.tracker.observe(S, &invalid, None),
                        Ok(Observation::Notification)
                    ) {
                        return Err(FixtureError::State);
                    }
                    let frame = encode(BAD_DIAGNOSTIC).map_err(|_| FixtureError::State)?;
                    out.write_all(&frame)
                        .and_then(|_| out.flush())
                        .map_err(|_| FixtureError::Write)?;
                    return Err(FixtureError::IntentionalInvalidDiagnostic);
                }
                self.send(expected.3, None, out)?;
            }
            4..=17 => {
                if !matches!(observed, Observation::Admitted(RequestKind::Ordinary)) {
                    return Err(FixtureError::State);
                }
                let docs = self.documents.as_ref().ok_or(FixtureError::State)?;
                let text = docs.text(epoch(), URI).ok_or(FixtureError::State)?;
                let encoding = self
                    .tracker
                    .negotiated_encoding()
                    .ok_or(FixtureError::State)?;
                if text != CHANGED_TEXT
                    || docs.revision(epoch(), URI) != Some(2)
                    || byte_offset(
                        text,
                        Position {
                            line: 0,
                            character: 1,
                        },
                        encoding,
                    )
                    .map_err(|_| FixtureError::State)?
                        != 1
                {
                    return Err(FixtureError::State);
                }
                // Fixed result for the exact synthetic request only; no dynamic method handler.
                self.send(self.step - 1, Some(RequestKind::Ordinary), out)?;
            }
            18 => {
                if !matches!(observed, Observation::Admitted(RequestKind::Shutdown)) {
                    return Err(FixtureError::State);
                }
                self.send(17, Some(RequestKind::Shutdown), out)?;
                if self.tracker.phase() != Phase::AwaitExit {
                    return Err(FixtureError::State);
                }
            }
            19 => {
                if !matches!(observed,Observation::Exit{clean:true,abandoned}if abandoned.is_empty())
                {
                    return Err(FixtureError::State);
                }
            }
            _ => return Err(FixtureError::Unexpected),
        }
        self.step += 1;
        Ok(())
    }
}
/// Fifteen fixed positive input frames, actual EOF after clean exit; one exact
/// three-frame adversarial alternative emits the invalid diagnostic and terminates nonzero.
/// Intermediate frames are consumed by the original production-independent decoder.
pub fn run(mut input: impl Read, mut output: impl Write) -> Result<(), FixtureError> {
    let mut state = Fixture::new();
    let mut decoder = Decoder::new();
    let mut bytes = 0usize;
    let mut chunk = [0u8; 257];
    loop {
        let n = input.read(&mut chunk).map_err(|_| FixtureError::Read)?;
        if n == 0 {
            break;
        }
        bytes = bytes.checked_add(n).ok_or(FixtureError::Bounds)?;
        if bytes > MAX_FIXTURE_BYTES {
            return Err(FixtureError::Bounds);
        }
        let mut rejected = None;
        decoder
            .push(&chunk[..n], |body| {
                if rejected.is_none() {
                    rejected = state.receive(body, &mut output).err();
                }
            })
            .map_err(|_| FixtureError::Frame)?;
        if let Some(error) = rejected {
            return Err(error);
        }
    }
    decoder.finish().map_err(|_| FixtureError::Frame)?;
    if state.step != CLIENT.len()
        || state.tracker.phase() != Phase::Exited
        || state.tracker.pending_count() != 0
    {
        return Err(FixtureError::Incomplete);
    }
    Ok(())
}
