//! Original LSP 3.17 capability selection and in-memory document revision evidence.
//! https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/
//! This validates selected payload schemas, not permission to execute. No filesystem,
//! process, provider or actual user document integration.
use crate::positions::{
    apply_changes, validate_positions, Change, EditError, Position, Range, MAX_CONTENT_CHANGES,
};
use crate::{jsonrpc::Message, lifecycle::Flow, MAX_BODY_BYTES};
use serde::de::{self, MapAccess, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer};
use serde_json::value::RawValue;
use std::{collections::BTreeMap, fmt, num::NonZeroU64};

// Explicit private profile limits, not protocol-mandated.
pub const MAX_OPEN_DOCUMENTS: usize = 32;
pub const MAX_DOCUMENT_IDENTITIES: usize = 512;
pub const MAX_TEXT_BYTES: usize = 1024 * 1024;
pub const MAX_DIAGNOSTIC_BYTES: usize = 128 * 1024;
const MAX_DIAGNOSTICS: usize = 1024;
const MAX_URI_BYTES: usize = 4096;
const MAX_FIELDS: usize = 128;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PositionEncoding {
    Utf8,
    Utf16,
    Utf32,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SchemaError {
    TooLarge,
    InvalidObject,
    UnknownField,
    MissingField,
    InvalidString,
    InvalidUri,
    InvalidVersion,
    UnsupportedEncoding,
    WrongScope,
    WrongFlow,
    WrongMethod,
    NotNotification,
    InvalidChange,
    InvalidRange,
    RangeLengthMismatch,
    UnsupportedIncremental,
    UnsupportedChangeSet,
    DuplicateOpen,
    NotOpen,
    ObsoleteVersion,
    OpenLimit,
    IdentityLimit,
    InvalidDiagnostics,
    DiagnosticTooLarge,
}

// Bounded borrowed object fields; decoded duplicates rejected at each typed boundary.
pub(crate) struct Object<'a>(BTreeMap<String, &'a RawValue>);
impl<'de> Deserialize<'de> for Object<'de> {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = Object<'de>;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("one bounded object")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut fields = BTreeMap::new();
                while let Some(key) = map.next_key::<String>()? {
                    if fields.len() >= MAX_FIELDS || key.len() > 256 || fields.contains_key(&key) {
                        return Err(de::Error::custom("invalid object fields"));
                    }
                    fields.insert(key, map.next_value::<&'de RawValue>()?);
                }
                Ok(Object(fields))
            }
        }
        d.deserialize_map(V)
    }
}
impl<'a> Object<'a> {
    pub(crate) fn parse(raw: &'a RawValue) -> Result<Self, SchemaError> {
        if raw.get().len() > MAX_BODY_BYTES {
            return Err(SchemaError::TooLarge);
        }
        serde_json::from_str(raw.get()).map_err(|_| SchemaError::InvalidObject)
    }
    pub(crate) fn field(&self, name: &str) -> Option<&'a RawValue> {
        self.0.get(name).copied()
    }
    pub(crate) fn require(&self, name: &str) -> Result<&'a RawValue, SchemaError> {
        self.field(name).ok_or(SchemaError::MissingField)
    }
    pub(crate) fn only(&self, allowed: &[&str]) -> Result<(), SchemaError> {
        if self.0.keys().all(|k| allowed.contains(&k.as_str())) {
            Ok(())
        } else {
            Err(SchemaError::UnknownField)
        }
    }
}
pub(crate) fn string(raw: &RawValue, max: usize) -> Result<String, SchemaError> {
    if raw.get().len() > MAX_BODY_BYTES {
        return Err(SchemaError::TooLarge);
    }
    let value =
        serde_json::from_str::<String>(raw.get()).map_err(|_| SchemaError::InvalidString)?;
    if value.len() > max {
        return Err(SchemaError::TooLarge);
    }
    Ok(value)
}
fn version(raw: &RawValue) -> Result<i32, SchemaError> {
    serde_json::from_str(raw.get()).map_err(|_| SchemaError::InvalidVersion)
}
pub(crate) fn uri(raw: &RawValue) -> Result<String, SchemaError> {
    let result = string(raw, MAX_URI_BYTES)?;
    let Some((scheme, tail)) = result.split_once(':') else {
        return Err(SchemaError::InvalidUri);
    };
    if !scheme
        .as_bytes()
        .first()
        .is_some_and(|b| b.is_ascii_alphabetic())
        || !scheme
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'))
        || tail.is_empty()
        || result.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err(SchemaError::InvalidUri);
    }
    // No percent-decoding, normalization, path resolution or authorization here.
    Ok(result)
}

/// Private connection admission profile; UTF-16 is the mandatory default even if omitted.
pub(crate) fn client_encoding_offer(raw: &RawValue) -> Result<[bool; 3], SchemaError> {
    let init = Object::parse(raw)?;
    let capabilities = Object::parse(init.require("capabilities")?)?;
    let general = capabilities
        .field("general")
        .map(Object::parse)
        .transpose()?;
    let Some(encodings) = general
        .as_ref()
        .and_then(|value| value.field("positionEncodings"))
    else {
        return Ok([false, true, false]);
    };
    if encodings.get().len() > 256 {
        return Err(SchemaError::TooLarge);
    }
    let values = serde_json::from_str::<Vec<String>>(encodings.get())
        .map_err(|_| SchemaError::UnsupportedEncoding)?;
    if values.is_empty() || values.len() > 3 {
        return Err(SchemaError::UnsupportedEncoding);
    }
    let mut offered = [false; 3];
    for value in values {
        let index = match value.as_str() {
            "utf-8" => 0,
            "utf-16" => 1,
            "utf-32" => 2,
            _ => return Err(SchemaError::UnsupportedEncoding),
        };
        if offered[index] {
            return Err(SchemaError::UnsupportedEncoding);
        }
        offered[index] = true;
    }
    offered[1] = true;
    Ok(offered)
}
pub(crate) fn validate_initialized_params(raw: &RawValue) -> Result<(), SchemaError> {
    Object::parse(raw)?.only(&[])
}
/// Requires actual capabilities object, selects only supported LSP encodings.
/// Other capabilities are not granted/validated by this slice. UTF-16 is mandatory
/// default when positionEncoding is absent; explicit unsupported value is refused.
pub fn parse_initialize_result(raw: &RawValue) -> Result<PositionEncoding, SchemaError> {
    let result = Object::parse(raw)?;
    let capabilities = Object::parse(result.require("capabilities")?)?;
    match capabilities.field("positionEncoding") {
        None => Ok(PositionEncoding::Utf16),
        Some(value) => match string(value, 32)?.as_str() {
            "utf-8" => Ok(PositionEncoding::Utf8),
            "utf-16" => Ok(PositionEncoding::Utf16),
            "utf-32" => Ok(PositionEncoding::Utf32),
            _ => Err(SchemaError::UnsupportedEncoding),
        },
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DiagnosticObservation {
    ObservedCurrent,
    Duplicate,
    Obsolete,
    Future,
    Unversioned,
    Uncorrelated,
    /// Exact current nonempty ranges without negotiated encoding; not retained.
    UnverifiedEncoding,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DocumentEvent {
    Opened,
    Changed,
    Closed,
    Diagnostics(DiagnosticObservation),
}
struct OpenDocument {
    language_id: String,
    text: String,
    diagnostics: Option<String>,
}
struct Identity {
    version: i32,
    open: Option<OpenDocument>,
}

/// One isolated registry per caller-owned fresh connection epoch. Epoch is not an
/// authorization credential. Closed URI tombstones require strictly increasing
/// versions on reopen, a local safety policy against stale diagnostics; renew the
/// registry only on a fresh transport if the peer resets its document version.
pub struct Documents {
    epoch: NonZeroU64,
    encoding: Option<PositionEncoding>,
    identities: BTreeMap<String, Identity>,
    open_count: usize,
}
impl Documents {
    pub fn new(epoch: NonZeroU64) -> Self {
        Self {
            epoch,
            encoding: None,
            identities: BTreeMap::new(),
            open_count: 0,
        }
    }
    /// Only for an encoding negotiated by the caller's validated connection.
    pub fn with_encoding(epoch: NonZeroU64, encoding: PositionEncoding) -> Self {
        Self {
            encoding: Some(encoding),
            ..Self::new(epoch)
        }
    }
    pub fn open_count(&self) -> usize {
        self.open_count
    }
    pub fn revision(&self, epoch: NonZeroU64, uri: &str) -> Option<i32> {
        if self.epoch != epoch {
            return None;
        }
        self.identities
            .get(uri)
            .filter(|id| id.open.is_some())
            .map(|id| id.version)
    }
    pub fn text(&self, epoch: NonZeroU64, uri: &str) -> Option<&str> {
        if self.epoch != epoch {
            return None;
        }
        self.identities
            .get(uri)?
            .open
            .as_ref()
            .map(|doc| doc.text.as_str())
    }
    pub fn language(&self, epoch: NonZeroU64, uri: &str) -> Option<&str> {
        if self.epoch != epoch {
            return None;
        }
        self.identities
            .get(uri)?
            .open
            .as_ref()
            .map(|doc| doc.language_id.as_str())
    }
    /// Pure typed observation. Caller still owns lifecycle readiness, actual peer
    /// authorization and method dispatch; unknown methods never execute anything.
    pub fn observe(
        &mut self,
        epoch: NonZeroU64,
        flow: Flow,
        message: &Message<'_>,
    ) -> Result<DocumentEvent, SchemaError> {
        if epoch != self.epoch {
            return Err(SchemaError::WrongScope);
        }
        let Message::Notification { method, params } = message else {
            return Err(SchemaError::NotNotification);
        };
        match method.as_str() {
            "textDocument/didOpen" | "textDocument/didChange" | "textDocument/didClose" => {
                if flow != Flow::ClientToServer {
                    return Err(SchemaError::WrongFlow);
                }
                let params = Object::parse(params.ok_or(SchemaError::MissingField)?)?;
                match method.as_str() {
                    "textDocument/didOpen" => self.open(params),
                    "textDocument/didChange" => self.change(params),
                    _ => self.close(params),
                }
            }
            "textDocument/publishDiagnostics" => {
                if flow != Flow::ServerToClient {
                    return Err(SchemaError::WrongFlow);
                }
                self.diagnostics(Object::parse(params.ok_or(SchemaError::MissingField)?)?)
            }
            _ => Err(SchemaError::WrongMethod),
        }
    }
    fn open(&mut self, params: Object<'_>) -> Result<DocumentEvent, SchemaError> {
        params.only(&["textDocument"])?;
        let doc = Object::parse(params.require("textDocument")?)?;
        doc.only(&["uri", "languageId", "version", "text"])?;
        let key = uri(doc.require("uri")?)?;
        let version = version(doc.require("version")?)?;
        let language_id = string(doc.require("languageId")?, 128)?;
        if language_id.is_empty() || language_id.chars().any(char::is_control) {
            return Err(SchemaError::InvalidString);
        }
        let text = string(doc.require("text")?, MAX_TEXT_BYTES)?;
        if let Some(current) = self.identities.get(&key) {
            if current.open.is_some() {
                return Err(SchemaError::DuplicateOpen);
            }
            if version <= current.version {
                return Err(SchemaError::ObsoleteVersion);
            }
        } else if self.identities.len() >= MAX_DOCUMENT_IDENTITIES {
            return Err(SchemaError::IdentityLimit);
        }
        if self.open_count >= MAX_OPEN_DOCUMENTS {
            return Err(SchemaError::OpenLimit);
        }
        self.identities.insert(
            key,
            Identity {
                version,
                open: Some(OpenDocument {
                    language_id,
                    text,
                    diagnostics: None,
                }),
            },
        );
        self.open_count += 1;
        Ok(DocumentEvent::Opened)
    }
    fn change(&mut self, params: Object<'_>) -> Result<DocumentEvent, SchemaError> {
        params.only(&["textDocument", "contentChanges"])?;
        let doc = Object::parse(params.require("textDocument")?)?;
        doc.only(&["uri", "version"])?;
        let key = uri(doc.require("uri")?)?;
        let next = version(doc.require("version")?)?;
        let changes = params.require("contentChanges")?;
        if !changes.get().starts_with('[') {
            return Err(SchemaError::InvalidChange);
        }
        let encoding = self.encoding;
        let current = self.identities.get_mut(&key).ok_or(SchemaError::NotOpen)?;
        let open = current.open.as_mut().ok_or(SchemaError::NotOpen)?;
        if next <= current.version {
            return Err(SchemaError::ObsoleteVersion);
        }
        let text = if let Some(encoding) = encoding {
            let edits = parse_changes(changes)?;
            apply_changes(&open.text, &edits, encoding).map_err(|error| match error {
                EditError::TooLarge => SchemaError::TooLarge,
                EditError::TooManyChanges | EditError::EmptyChanges => {
                    SchemaError::UnsupportedChangeSet
                }
                EditError::RangeLengthMismatch => SchemaError::RangeLengthMismatch,
                _ => SchemaError::InvalidRange,
            })?
        } else {
            // Existing full-sync-only profile; never guess an encoding.
            let [change] = serde_json::from_str::<[&RawValue; 1]>(changes.get())
                .map_err(|_| SchemaError::UnsupportedChangeSet)?;
            let change = Object::parse(change)?;
            if change.field("range").is_some() || change.field("rangeLength").is_some() {
                return Err(SchemaError::UnsupportedIncremental);
            }
            change.only(&["text"])?;
            string(change.require("text")?, MAX_TEXT_BYTES)?
        };
        // Single commit point: no URI/version/text/diagnostic mutation above this line.
        current.version = next;
        open.text = text;
        open.diagnostics = None;
        Ok(DocumentEvent::Changed)
    }
    fn close(&mut self, params: Object<'_>) -> Result<DocumentEvent, SchemaError> {
        params.only(&["textDocument"])?;
        let doc = Object::parse(params.require("textDocument")?)?;
        doc.only(&["uri"])?;
        let key = uri(doc.require("uri")?)?;
        let current = self.identities.get_mut(&key).ok_or(SchemaError::NotOpen)?;
        if current.open.take().is_none() {
            return Err(SchemaError::NotOpen);
        }
        self.open_count -= 1;
        Ok(DocumentEvent::Closed)
    }
    fn diagnostics(&mut self, params: Object<'_>) -> Result<DocumentEvent, SchemaError> {
        use DiagnosticObservation as D;
        params.only(&["uri", "version", "diagnostics"])?;
        let key = uri(params.require("uri")?)?;
        let reported = params.field("version").map(version).transpose()?;
        let list = params.require("diagnostics")?;
        if list.get().len() > MAX_DIAGNOSTIC_BYTES {
            return Err(SchemaError::DiagnosticTooLarge);
        }
        // Structure is independent of freshness. Only exact current source and
        // a known immutable encoding may validate primary coordinates.
        let DiagnosticList(endpoints) = serde_json::from_str::<DiagnosticList>(list.get())
            .map_err(|_| SchemaError::InvalidDiagnostics)?;
        let encoding = self.encoding;
        let event = match self.identities.get_mut(&key) {
            None => D::Uncorrelated,
            Some(current) => match current.open.as_mut() {
                None => D::Uncorrelated,
                Some(open) => match reported {
                    None => D::Unversioned,
                    Some(v) if v < current.version => D::Obsolete,
                    Some(v) if v > current.version => D::Future,
                    Some(_) => {
                        if encoding.is_none() && !endpoints.is_empty() {
                            D::UnverifiedEncoding
                        } else if open.diagnostics.as_deref() == Some(list.get()) {
                            D::Duplicate
                        } else {
                            if let Some(encoding) = encoding {
                                validate_positions(&open.text, &endpoints, encoding)
                                    .map_err(|_| SchemaError::InvalidDiagnostics)?;
                            }
                            open.diagnostics = Some(list.get().to_owned());
                            D::ObservedCurrent
                        }
                    }
                },
            },
        };
        Ok(DocumentEvent::Diagnostics(event))
    }
}
fn uinteger(raw: &RawValue) -> Result<u32, SchemaError> {
    let value = serde_json::from_str::<i32>(raw.get()).map_err(|_| SchemaError::InvalidRange)?;
    u32::try_from(value).map_err(|_| SchemaError::InvalidRange)
}
pub(crate) fn position(raw: &RawValue) -> Result<Position, SchemaError> {
    let value = Object::parse(raw)?;
    value.only(&["line", "character"])?;
    Ok(Position {
        line: uinteger(value.require("line")?)?,
        character: uinteger(value.require("character")?)?,
    })
}
pub(crate) fn range(raw: &RawValue) -> Result<Range, SchemaError> {
    let value = Object::parse(raw)?;
    value.only(&["start", "end"])?;
    Ok(Range {
        start: position(value.require("start")?)?,
        end: position(value.require("end")?)?,
    })
}
struct ChangeList<'a>(Vec<&'a RawValue>);
impl<'de> Deserialize<'de> for ChangeList<'de> {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = ChangeList<'de>;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("bounded nonempty content changes")
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                let mut values = Vec::new();
                while let Some(value) = seq.next_element::<&'de RawValue>()? {
                    if values.len() >= MAX_CONTENT_CHANGES {
                        return Err(de::Error::custom("change count"));
                    }
                    values.push(value);
                }
                if values.is_empty() {
                    return Err(de::Error::custom("empty changes"));
                }
                Ok(ChangeList(values))
            }
        }
        d.deserialize_seq(V)
    }
}
fn parse_changes(raw: &RawValue) -> Result<Vec<Change>, SchemaError> {
    let ChangeList(values) =
        serde_json::from_str(raw.get()).map_err(|_| SchemaError::UnsupportedChangeSet)?;
    let mut edits = Vec::with_capacity(values.len());
    for value in values {
        let change = Object::parse(value)?;
        change.only(&["range", "rangeLength", "text"])?;
        let range = change.field("range").map(range).transpose()?;
        let range_length = change.field("rangeLength").map(uinteger).transpose()?;
        if range.is_none() && range_length.is_some() {
            return Err(SchemaError::InvalidRange);
        }
        edits.push(Change {
            range,
            range_length,
            text: string(change.require("text")?, MAX_TEXT_BYTES)?,
        });
    }
    Ok(edits)
}
// Bounded primary diagnostic shape/ordered endpoints. Metadata and related
// locations remain opaque; only exact current source verifies positions.
struct DiagnosticList(Vec<Position>);
impl<'de> Deserialize<'de> for DiagnosticList {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = DiagnosticList;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("bounded diagnostic list")
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                let mut count = 0usize;
                let mut endpoints = Vec::new();
                while let Some(raw) = seq.next_element::<&'de RawValue>()? {
                    count += 1;
                    if count > MAX_DIAGNOSTICS {
                        return Err(de::Error::custom("diagnostic count"));
                    }
                    let doc = Object::parse(raw)
                        .map_err(|_| <A::Error as de::Error>::custom("diagnostic object"))?;
                    let parsed = range(
                        doc.require("range")
                            .map_err(|_| <A::Error as de::Error>::custom("diagnostic range"))?,
                    )
                    .map_err(|_| <A::Error as de::Error>::custom("diagnostic range"))?;
                    if (parsed.end.line, parsed.end.character)
                        < (parsed.start.line, parsed.start.character)
                    {
                        return Err(de::Error::custom("diagnostic range order"));
                    }
                    let message = doc
                        .require("message")
                        .map_err(|_| <A::Error as de::Error>::custom("diagnostic message"))?;
                    string(message, MAX_DIAGNOSTIC_BYTES)
                        .map_err(|_| <A::Error as de::Error>::custom("diagnostic message"))?;
                    endpoints.extend([parsed.start, parsed.end]);
                }
                Ok(DiagnosticList(endpoints))
            }
        }
        d.deserialize_seq(V)
    }
}
pub(crate) fn verify_diagnostic_items(
    raw: &RawValue,
    text: &str,
    encoding: PositionEncoding,
) -> Result<usize, SchemaError> {
    if raw.get().len() > MAX_DIAGNOSTIC_BYTES {
        return Err(SchemaError::DiagnosticTooLarge);
    }
    let DiagnosticList(endpoints) = serde_json::from_str::<DiagnosticList>(raw.get())
        .map_err(|_| SchemaError::InvalidDiagnostics)?;
    validate_positions(text, &endpoints, encoding).map_err(|_| SchemaError::InvalidDiagnostics)?;
    Ok(endpoints.len() / 2)
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::jsonrpc::parse;
    const C: Flow = Flow::ClientToServer;
    const S: Flow = Flow::ServerToClient;
    const URI: &str = "fixture:///a";
    fn epoch(n: u64) -> NonZeroU64 {
        NonZeroU64::new(n).unwrap()
    }
    fn apply(
        d: &mut Documents,
        e: NonZeroU64,
        f: Flow,
        body: &str,
    ) -> Result<DocumentEvent, SchemaError> {
        d.observe(e, f, &parse(body).unwrap())
    }
    fn open(
        d: &mut Documents,
        e: NonZeroU64,
        u: &str,
        v: i32,
        text: &str,
    ) -> Result<DocumentEvent, SchemaError> {
        let text = serde_json::to_string(text).unwrap();
        apply(
            d,
            e,
            C,
            &format!(
                r#"{{"jsonrpc":"2.0","method":"textDocument/didOpen","params":{{"textDocument":{{"uri":"{u}","languageId":"fixture","version":{v},"text":{text}}}}}}}"#
            ),
        )
    }
    fn change(
        d: &mut Documents,
        e: NonZeroU64,
        v: i32,
        text: &str,
    ) -> Result<DocumentEvent, SchemaError> {
        let text = serde_json::to_string(text).unwrap();
        apply(
            d,
            e,
            C,
            &format!(
                r#"{{"jsonrpc":"2.0","method":"textDocument/didChange","params":{{"textDocument":{{"uri":"{URI}","version":{v}}},"contentChanges":[{{"text":{text}}}]}}}}"#
            ),
        )
    }
    fn close(d: &mut Documents, e: NonZeroU64, u: &str) -> Result<DocumentEvent, SchemaError> {
        apply(
            d,
            e,
            C,
            &format!(
                r#"{{"jsonrpc":"2.0","method":"textDocument/didClose","params":{{"textDocument":{{"uri":"{u}"}}}}}}"#
            ),
        )
    }
    fn diagnostic(
        d: &mut Documents,
        e: NonZeroU64,
        u: &str,
        v: Option<i32>,
        list: &str,
    ) -> Result<DocumentEvent, SchemaError> {
        let ver = v.map(|v| format!(r#", "version":{v}"#)).unwrap_or_default();
        apply(
            d,
            e,
            S,
            &format!(
                r#"{{"jsonrpc":"2.0","method":"textDocument/publishDiagnostics","params":{{"uri":"{u}"{ver},"diagnostics":{list}}}}}"#
            ),
        )
    }
    fn capability(raw: &str) -> Result<PositionEncoding, SchemaError> {
        parse_initialize_result(serde_json::from_str::<&RawValue>(raw).unwrap())
    }
    #[test]
    fn mandatory_capabilities_and_encoding_selection() {
        assert_eq!(
            capability(r#"{"capabilities":{}}"#),
            Ok(PositionEncoding::Utf16)
        );
        for (name, value) in [
            ("utf-8", PositionEncoding::Utf8),
            ("utf-16", PositionEncoding::Utf16),
            ("utf-32", PositionEncoding::Utf32),
        ] {
            assert_eq!(
                capability(&format!(
                    r#"{{"capabilities":{{"positionEncoding":"{name}","hoverProvider":true}},"serverInfo":{{"name":"fixture"}}}}"#
                )),
                Ok(value)
            );
        }
        assert_eq!(
            capability(r#"{"capabilities":{"positionEncoding":"other"}}"#),
            Err(SchemaError::UnsupportedEncoding)
        );
        assert_eq!(capability(r#"{}"#), Err(SchemaError::MissingField));
        for bad in [
            r#"{"capabilities":null}"#,
            r#"{"capabilities":[]}"#,
            r#"{"capabilities":{},"capabilitie\u0073":{}}"#,
            r#"{"capabilities":{"positionEncoding":"utf-8","positionEncodin\u0067":"utf-32"}}"#,
        ] {
            assert_eq!(capability(bad), Err(SchemaError::InvalidObject));
        }
    }
    #[test]
    fn full_text_revision_lifecycle_and_reopen() {
        let e = epoch(1);
        let mut d = Documents::new(e);
        assert_eq!(open(&mut d, e, URI, 1, "你好😀"), Ok(DocumentEvent::Opened));
        assert_eq!(d.revision(e, URI), Some(1));
        assert_eq!(d.text(e, URI), Some("你好😀"));
        assert_eq!(d.language(e, URI), Some("fixture"));
        assert_eq!(
            open(&mut d, e, URI, 2, "other"),
            Err(SchemaError::DuplicateOpen)
        );
        assert_eq!(change(&mut d, e, 2, "second"), Ok(DocumentEvent::Changed));
        assert_eq!(
            change(&mut d, e, 2, "stale"),
            Err(SchemaError::ObsoleteVersion)
        );
        assert_eq!(
            change(&mut d, e, 1, "older"),
            Err(SchemaError::ObsoleteVersion)
        );
        assert_eq!(d.text(e, URI), Some("second"));
        assert_eq!(d.revision(e, URI), Some(2));
        assert_eq!(close(&mut d, e, URI), Ok(DocumentEvent::Closed));
        assert_eq!(d.open_count(), 0);
        assert_eq!(d.text(e, URI), None);
        assert_eq!(close(&mut d, e, URI), Err(SchemaError::NotOpen));
        assert_eq!(change(&mut d, e, 3, "no"), Err(SchemaError::NotOpen));
        assert_eq!(
            open(&mut d, e, URI, 2, "reuse"),
            Err(SchemaError::ObsoleteVersion)
        );
        assert_eq!(open(&mut d, e, URI, 3, "fresh"), Ok(DocumentEvent::Opened));
        assert_eq!(d.text(e, URI), Some("fresh"));
    }
    #[test]
    fn malformed_and_incremental_changes_do_not_mutate() {
        let e = epoch(1);
        let mut d = Documents::new(e);
        open(&mut d, e, URI, 1, "original").unwrap();
        let invalid = [
            (
                r#"{"jsonrpc":"2.0","method":"textDocument/didChange","params":{"textDocument":{"uri":"fixture:///a","version":2},"contentChanges":[{"range":{"start":{"line":0,"character":0},"end":{"line":0,"character":1}},"text":"x"}]}}"#,
                SchemaError::UnsupportedIncremental,
            ),
            (
                r#"{"jsonrpc":"2.0","method":"textDocument/didChange","params":{"textDocument":{"uri":"fixture:///a","version":2},"contentChanges":[{"text":"a"},{"text":"b"}]}}"#,
                SchemaError::UnsupportedChangeSet,
            ),
            (
                r#"{"jsonrpc":"2.0","method":"textDocument/didChange","params":{"textDocument":{"uri":"fixture:///a","version":2.0},"contentChanges":[{"text":"x"}]}}"#,
                SchemaError::InvalidVersion,
            ),
            (
                r#"{"jsonrpc":"2.0","method":"textDocument/didChange","params":{"textDocument":{"uri":"fixture:///a","version":2,"versio\u006e":3},"contentChanges":[{"text":"x"}]}}"#,
                SchemaError::InvalidObject,
            ),
            (
                r#"{"jsonrpc":"2.0","method":"textDocument/didChange","params":{"textDocument":{"uri":"fixture:///a","version":2},"contentChanges":[{"text":"a","text":"b"}]}}"#,
                SchemaError::InvalidObject,
            ),
        ];
        for (body, error) in invalid {
            assert_eq!(apply(&mut d, e, C, body), Err(error));
            assert_eq!(d.text(e, URI), Some("original"));
            assert_eq!(d.revision(e, URI), Some(1));
        }
        assert_eq!(change(&mut d, e, 2, "valid"), Ok(DocumentEvent::Changed));
    }
    #[test]
    fn diagnostics_freshness_exact_duplicate_and_no_old_generation() {
        use DiagnosticObservation as D;
        let e = epoch(1);
        let mut d = Documents::with_encoding(e, PositionEncoding::Utf16);
        let first = r#"[{"range":{"start":{"line":0,"character":0},"end":{"line":0,"character":1}},"message":"fixture"}]"#;
        assert_eq!(
            diagnostic(&mut d, e, URI, Some(1), first),
            Ok(DocumentEvent::Diagnostics(D::Uncorrelated))
        );
        open(&mut d, e, URI, 1, "x").unwrap();
        assert_eq!(
            diagnostic(&mut d, e, URI, None, first),
            Ok(DocumentEvent::Diagnostics(D::Unversioned))
        );
        assert_eq!(
            diagnostic(&mut d, e, URI, Some(2), first),
            Ok(DocumentEvent::Diagnostics(D::Future))
        );
        assert_eq!(
            diagnostic(&mut d, e, URI, Some(1), first),
            Ok(DocumentEvent::Diagnostics(D::ObservedCurrent))
        );
        assert_eq!(
            diagnostic(&mut d, e, URI, Some(1), first),
            Ok(DocumentEvent::Diagnostics(D::Duplicate))
        );
        assert_eq!(
            diagnostic(&mut d, e, URI, Some(1), "[1]"),
            Err(SchemaError::InvalidDiagnostics)
        );
        assert_eq!(
            diagnostic(&mut d, e, URI, Some(1), first),
            Ok(DocumentEvent::Diagnostics(D::Duplicate))
        );
        assert_eq!(
            diagnostic(&mut d, e, URI, Some(1), "[]"),
            Ok(DocumentEvent::Diagnostics(D::ObservedCurrent))
        );
        change(&mut d, e, 2, "y").unwrap();
        assert_eq!(
            diagnostic(&mut d, e, URI, Some(1), first),
            Ok(DocumentEvent::Diagnostics(D::Obsolete))
        );
        assert_eq!(
            diagnostic(&mut d, e, URI, Some(2), first),
            Ok(DocumentEvent::Diagnostics(D::ObservedCurrent))
        );
        close(&mut d, e, URI).unwrap();
        assert_eq!(
            diagnostic(&mut d, e, URI, Some(2), first),
            Ok(DocumentEvent::Diagnostics(D::Uncorrelated))
        );
        open(&mut d, e, URI, 3, "z").unwrap();
        assert_eq!(
            diagnostic(&mut d, e, URI, Some(2), first),
            Ok(DocumentEvent::Diagnostics(D::Obsolete))
        );
    }
    #[test]
    fn scope_direction_uri_and_method_are_not_interchangeable() {
        let a = epoch(1);
        let b = epoch(2);
        let mut d = Documents::new(a);
        let mut other = Documents::new(b);
        open(&mut d, a, URI, 1, "one").unwrap();
        open(&mut other, b, URI, 1, "two").unwrap();
        assert_eq!(change(&mut d, b, 2, "wrong"), Err(SchemaError::WrongScope));
        assert_eq!(d.text(a, URI), Some("one"));
        assert_eq!(d.text(b, URI), None);
        assert_eq!(other.text(b, URI), Some("two"));
        assert_eq!(
            diagnostic(&mut d, a, "fixture:///A", Some(1), "[]"),
            Ok(DocumentEvent::Diagnostics(
                DiagnosticObservation::Uncorrelated
            ))
        );
        let body = r#"{"jsonrpc":"2.0","method":"textDocument/didClose","params":{"textDocument":{"uri":"fixture:///a"}}}"#;
        assert_eq!(apply(&mut d, a, S, body), Err(SchemaError::WrongFlow));
        assert_eq!(
            apply(
                &mut d,
                a,
                C,
                r#"{"jsonrpc":"2.0","method":"workspace/applyEdit","params":{}}"#
            ),
            Err(SchemaError::WrongMethod)
        );
        assert_eq!(
            apply(
                &mut d,
                a,
                C,
                r#"{"jsonrpc":"2.0","id":1,"method":"textDocument/didClose","params":{}}"#
            ),
            Err(SchemaError::NotNotification)
        );
        assert_eq!(
            open(&mut d, a, "no-scheme", 2, "x"),
            Err(SchemaError::InvalidUri)
        );
        assert_eq!(d.open_count(), 1);
    }
    #[test]
    fn bounded_text_diagnostics_open_and_lifetime_identities() {
        let e = epoch(1);
        let mut d = Documents::new(e);
        assert_eq!(
            open(&mut d, e, URI, 1, &"x".repeat(MAX_TEXT_BYTES + 1)),
            Err(SchemaError::TooLarge)
        );
        open(&mut d, e, URI, 1, "small").unwrap();
        let huge = format!(
            r#"[{{"range":{{}},"message":"{}"}}]"#,
            "x".repeat(MAX_DIAGNOSTIC_BYTES)
        );
        assert_eq!(
            diagnostic(&mut d, e, URI, Some(1), &huge),
            Err(SchemaError::DiagnosticTooLarge)
        );
        assert_eq!(
            diagnostic(&mut d, e, URI, Some(1), "[]"),
            Ok(DocumentEvent::Diagnostics(
                DiagnosticObservation::ObservedCurrent
            ))
        );
        for i in 1..MAX_OPEN_DOCUMENTS {
            open(&mut d, e, &format!("fixture:///{i}"), 1, "x").unwrap();
        }
        assert_eq!(d.open_count(), MAX_OPEN_DOCUMENTS);
        assert_eq!(
            open(&mut d, e, "fixture:///extra", 1, "x"),
            Err(SchemaError::OpenLimit)
        );
        close(&mut d, e, URI).unwrap();
        for i in 1..MAX_OPEN_DOCUMENTS {
            close(&mut d, e, &format!("fixture:///{i}")).unwrap();
        }
        for i in MAX_OPEN_DOCUMENTS..MAX_DOCUMENT_IDENTITIES {
            let uri = format!("fixture:///{i}");
            open(&mut d, e, &uri, 1, "x").unwrap();
            close(&mut d, e, &uri).unwrap();
        }
        assert_eq!(
            open(&mut d, e, "fixture:///extra", 1, "x"),
            Err(SchemaError::IdentityLimit)
        );
        assert_eq!(open(&mut d, e, URI, 2, "renew"), Ok(DocumentEvent::Opened));
    }
    fn changes(
        d: &mut Documents,
        e: NonZeroU64,
        v: i32,
        list: &str,
    ) -> Result<DocumentEvent, SchemaError> {
        apply(
            d,
            e,
            C,
            &format!(
                r#"{{"jsonrpc":"2.0","method":"textDocument/didChange","params":{{"textDocument":{{"uri":"{URI}","version":{v}}},"contentChanges":{list}}}}}"#
            ),
        )
    }
    #[test]
    fn negotiated_incremental_sequence_is_atomic_with_diagnostic_receipt() {
        use DiagnosticObservation as D;
        let e = epoch(1);
        let mut d = Documents::with_encoding(e, PositionEncoding::Utf16);
        open(&mut d, e, URI, 1, "a😀b\r\nc").unwrap();
        assert_eq!(
            diagnostic(&mut d, e, URI, Some(1), "[]"),
            Ok(DocumentEvent::Diagnostics(D::ObservedCurrent))
        );
        let bad = r#"[{"range":{"start":{"line":0,"character":1},"end":{"line":0,"character":3}},"rangeLength":2,"text":"界"},{"range":{"start":{"line":0,"character":2},"end":{"line":9,"character":0}},"text":"x"}]"#;
        assert_eq!(changes(&mut d, e, 2, bad), Err(SchemaError::InvalidRange));
        assert_eq!(d.revision(e, URI), Some(1));
        assert_eq!(d.text(e, URI), Some("a😀b\r\nc"));
        assert_eq!(
            diagnostic(&mut d, e, URI, Some(1), "[]"),
            Ok(DocumentEvent::Diagnostics(D::Duplicate))
        );
        let good = r#"[{"range":{"start":{"line":0,"character":1},"end":{"line":0,"character":3}},"rangeLength":2,"text":"界"},{"range":{"start":{"line":0,"character":2},"end":{"line":0,"character":3}},"text":"X"},{"range":{"start":{"line":0,"character":3},"end":{"line":1,"character":1}},"rangeLength":3,"text":"\n尾"}]"#;
        assert_eq!(
            changes(&mut d, epoch(2), 2, good),
            Err(SchemaError::WrongScope)
        );
        assert_eq!(changes(&mut d, e, 2, good), Ok(DocumentEvent::Changed));
        assert_eq!(d.revision(e, URI), Some(2));
        assert_eq!(d.text(e, URI), Some("a界X\n尾"));
        assert_eq!(
            diagnostic(&mut d, e, URI, Some(1), "[]"),
            Ok(DocumentEvent::Diagnostics(D::Obsolete))
        );
        assert_eq!(
            diagnostic(&mut d, e, URI, Some(2), "[]"),
            Ok(DocumentEvent::Diagnostics(D::ObservedCurrent))
        );
        assert_eq!(
            changes(&mut d, e, 2, good),
            Err(SchemaError::ObsoleteVersion)
        );
    }
    #[test]
    fn explicit_encoding_controls_wire_ranges_and_default_never_guesses() {
        let e = epoch(1);
        for (enc, end, len) in [
            (PositionEncoding::Utf8, 5, 4),
            (PositionEncoding::Utf16, 3, 2),
            (PositionEncoding::Utf32, 2, 1),
        ] {
            let mut d = Documents::with_encoding(e, enc);
            open(&mut d, e, URI, 1, "a😀b").unwrap();
            let edit = format!(
                r#"[{{"range":{{"start":{{"line":0,"character":1}},"end":{{"line":0,"character":{end}}}}},"rangeLength":{len},"text":"X"}}]"#
            );
            assert_eq!(changes(&mut d, e, 2, &edit), Ok(DocumentEvent::Changed));
            assert_eq!(d.text(e, URI), Some("aXb"));
            let mut full_only = Documents::new(e);
            open(&mut full_only, e, URI, 1, "a😀b").unwrap();
            assert_eq!(
                changes(&mut full_only, e, 2, &edit),
                Err(SchemaError::UnsupportedIncremental)
            );
            assert_eq!(full_only.text(e, URI), Some("a😀b"));
        }
    }
    #[test]
    fn malformed_typed_ranges_limits_and_half_surrogate_refused() {
        let e = epoch(1);
        let mut d = Documents::with_encoding(e, PositionEncoding::Utf16);
        open(&mut d, e, URI, 1, "a😀b").unwrap();
        let bad = [
            (
                r#"[{"range":{"start":{"line":0,"character":2},"end":{"line":0,"character":3}},"text":"x"}]"#,
                SchemaError::InvalidRange,
            ),
            (
                r#"[{"range":{"start":{"line":-1,"character":0},"end":{"line":0,"character":3}},"text":"x"}]"#,
                SchemaError::InvalidRange,
            ),
            (
                r#"[{"range":{"start":{"line":0,"character":1.0},"end":{"line":0,"character":3}},"text":"x"}]"#,
                SchemaError::InvalidRange,
            ),
            (
                r#"[{"range":{"start":{"line":0,"character":1,"characte\u0072":2},"end":{"line":0,"character":3}},"text":"x"}]"#,
                SchemaError::InvalidObject,
            ),
            (
                r#"[{"range":{"start":{"line":0,"character":1},"end":{"line":0,"character":3}},"rangeLength":1,"text":"x"}]"#,
                SchemaError::RangeLengthMismatch,
            ),
            (
                r#"[{"rangeLength":0,"text":"x"}]"#,
                SchemaError::InvalidRange,
            ),
            ("[]", SchemaError::UnsupportedChangeSet),
        ];
        for (list, error) in bad {
            assert_eq!(changes(&mut d, e, 2, list), Err(error));
            assert_eq!(d.text(e, URI), Some("a😀b"));
            assert_eq!(d.revision(e, URI), Some(1));
        }
        let list = format!(
            "[{}]",
            vec![r#"{"text":"x"}"#; MAX_CONTENT_CHANGES + 1].join(",")
        );
        assert_eq!(
            changes(&mut d, e, 2, &list),
            Err(SchemaError::UnsupportedChangeSet)
        );
        assert_eq!(
            changes(
                &mut d,
                e,
                2,
                r#"[{"text":"é😀"},{"range":{"start":{"line":0,"character":1},"end":{"line":0,"character":3}},"text":"z"}]"#
            ),
            Ok(DocumentEvent::Changed)
        );
        assert_eq!(d.text(e, URI), Some("éz"));
    }
    fn diagnostic_value(sl: u32, sc: u32, el: u32, ec: u32) -> serde_json::Value {
        serde_json::json!({"range":{"start":{"line":sl,"character":sc},"end":{"line":el,"character":ec}},"message":"fixture"})
    }
    #[test]
    fn current_diagnostics_verify_primary_unicode_and_crlf_ranges_in_selected_encoding() {
        use DiagnosticObservation as D;
        let e = epoch(1);
        for (encoding, emoji_end, line_end) in [
            (PositionEncoding::Utf8, 5, 6),
            (PositionEncoding::Utf16, 3, 4),
            (PositionEncoding::Utf32, 2, 3),
        ] {
            let mut d = Documents::with_encoding(e, encoding);
            open(&mut d, e, URI, 1, "a😀b\r\nc").unwrap();
            let list = serde_json::json!([
                diagnostic_value(0, 1, 0, emoji_end),
                diagnostic_value(0, line_end, 1, 1),
                diagnostic_value(1, 1, 1, 1)
            ])
            .to_string();
            assert_eq!(
                diagnostic(&mut d, e, URI, Some(1), &list),
                Ok(DocumentEvent::Diagnostics(D::ObservedCurrent))
            );
            assert_eq!(
                diagnostic(&mut d, e, URI, Some(1), &list),
                Ok(DocumentEvent::Diagnostics(D::Duplicate))
            );
            let outside = serde_json::json!([diagnostic_value(0, line_end + 1, 1, 0)]).to_string();
            assert_eq!(
                diagnostic(&mut d, e, URI, Some(1), &outside),
                Err(SchemaError::InvalidDiagnostics)
            );
            assert_eq!(
                diagnostic(&mut d, e, URI, Some(1), &list),
                Ok(DocumentEvent::Diagnostics(D::Duplicate))
            );
        }
    }
    #[test]
    fn malformed_or_out_of_source_primary_range_preserves_exact_previous_receipt() {
        use DiagnosticObservation as D;
        let e = epoch(1);
        let mut d = Documents::with_encoding(e, PositionEncoding::Utf16);
        open(&mut d, e, URI, 1, "a😀b\r\nc").unwrap();
        let good = serde_json::json!([diagnostic_value(0, 1, 0, 3)]).to_string();
        assert_eq!(
            diagnostic(&mut d, e, URI, Some(1), &good),
            Ok(DocumentEvent::Diagnostics(D::ObservedCurrent))
        );
        let invalid=[
 serde_json::json!([diagnostic_value(0,1,0,3),diagnostic_value(0,2,0,3)]).to_string(),
 serde_json::json!([diagnostic_value(0,0,9,0)]).to_string(),
 serde_json::json!([diagnostic_value(0,3,0,1)]).to_string(),
 r#"[{"range":{},"message":"fixture"}]"#.to_owned(),
 r#"[{"range":{"start":{"line":0,"character":-1},"end":{"line":0,"character":1}},"message":"fixture"}]"#.to_owned(),
 r#"[{"range":{"start":{"line":0,"character":1.0},"end":{"line":0,"character":3}},"message":"fixture"}]"#.to_owned(),
 r#"[{"range":{"start":{"line":0,"character":1,"characte\u0072":2},"end":{"line":0,"character":3}},"message":"fixture"}]"#.to_owned(),
 r#"[{"range":{"start":{"line":0,"character":1},"end":null},"message":"fixture"}]"#.to_owned(),
 ];
        for list in invalid {
            assert_eq!(
                diagnostic(&mut d, e, URI, Some(1), &list),
                Err(SchemaError::InvalidDiagnostics)
            );
            assert_eq!(d.revision(e, URI), Some(1));
            assert_eq!(d.text(e, URI), Some("a😀b\r\nc"));
            assert_eq!(
                diagnostic(&mut d, e, URI, Some(1), &good),
                Ok(DocumentEvent::Diagnostics(D::Duplicate))
            );
        }
    }
    #[test]
    fn noncurrent_receipts_are_not_checked_against_wrong_source_or_stored() {
        use DiagnosticObservation as D;
        let e = epoch(1);
        let mut d = Documents::with_encoding(e, PositionEncoding::Utf16);
        open(&mut d, e, URI, 1, "old").unwrap();
        change(&mut d, e, 2, "x").unwrap();
        let good = serde_json::json!([diagnostic_value(0, 0, 0, 1)]).to_string();
        let other = serde_json::json!([diagnostic_value(99, 10, 99, 11)]).to_string();
        assert_eq!(
            diagnostic(&mut d, e, URI, Some(2), &good),
            Ok(DocumentEvent::Diagnostics(D::ObservedCurrent))
        );
        assert_eq!(
            diagnostic(&mut d, e, URI, Some(1), &other),
            Ok(DocumentEvent::Diagnostics(D::Obsolete))
        );
        assert_eq!(
            diagnostic(&mut d, e, URI, Some(3), &other),
            Ok(DocumentEvent::Diagnostics(D::Future))
        );
        assert_eq!(
            diagnostic(&mut d, e, URI, None, &other),
            Ok(DocumentEvent::Diagnostics(D::Unversioned))
        );
        assert_eq!(
            diagnostic(&mut d, e, "fixture:///other", Some(2), &other),
            Ok(DocumentEvent::Diagnostics(D::Uncorrelated))
        );
        assert_eq!(
            diagnostic(&mut d, e, URI, Some(2), &good),
            Ok(DocumentEvent::Diagnostics(D::Duplicate))
        );
        close(&mut d, e, URI).unwrap();
        assert_eq!(
            diagnostic(&mut d, e, URI, Some(2), &other),
            Ok(DocumentEvent::Diagnostics(D::Uncorrelated))
        );
        open(&mut d, e, URI, 3, "y").unwrap();
        assert_eq!(
            diagnostic(&mut d, e, URI, Some(2), &other),
            Ok(DocumentEvent::Diagnostics(D::Obsolete))
        );
        assert_eq!(
            diagnostic(&mut d, e, URI, Some(3), &other),
            Err(SchemaError::InvalidDiagnostics)
        );
        assert_eq!(
            diagnostic(&mut d, e, URI, Some(3), &good),
            Ok(DocumentEvent::Diagnostics(D::ObservedCurrent))
        );
    }
    #[test]
    fn no_negotiated_encoding_never_guesses_or_retains_nonempty_diagnostics() {
        use DiagnosticObservation as D;
        let e = epoch(1);
        let mut d = Documents::new(e);
        open(&mut d, e, URI, 1, "a😀b").unwrap();
        let nonempty = serde_json::json!([diagnostic_value(0, 1, 0, 3)]).to_string();
        assert_eq!(
            diagnostic(&mut d, e, URI, Some(1), &nonempty),
            Ok(DocumentEvent::Diagnostics(D::UnverifiedEncoding))
        );
        assert_eq!(
            diagnostic(&mut d, e, URI, Some(1), &nonempty),
            Ok(DocumentEvent::Diagnostics(D::UnverifiedEncoding))
        );
        assert_eq!(
            diagnostic(&mut d, e, URI, Some(1), "[]"),
            Ok(DocumentEvent::Diagnostics(D::ObservedCurrent))
        );
        assert_eq!(
            diagnostic(&mut d, e, URI, Some(1), &nonempty),
            Ok(DocumentEvent::Diagnostics(D::UnverifiedEncoding))
        );
        assert_eq!(
            diagnostic(&mut d, e, URI, Some(1), "[]"),
            Ok(DocumentEvent::Diagnostics(D::Duplicate))
        );
    }
    #[test]
    fn bounded_maximum_diagnostic_count_and_no_partial_receipt_on_excess() {
        use DiagnosticObservation as D;
        let e = epoch(1);
        let mut d = Documents::with_encoding(e, PositionEncoding::Utf16);
        open(&mut d, e, URI, 1, "x").unwrap();
        let mut items = vec![diagnostic_value(0, 0, 0, 1); MAX_DIAGNOSTICS];
        let good = serde_json::to_string(&items).unwrap();
        assert!(good.len() < MAX_DIAGNOSTIC_BYTES);
        assert_eq!(
            diagnostic(&mut d, e, URI, Some(1), &good),
            Ok(DocumentEvent::Diagnostics(D::ObservedCurrent))
        );
        items.push(diagnostic_value(0, 0, 0, 1));
        let excessive = serde_json::to_string(&items).unwrap();
        assert!(excessive.len() < MAX_DIAGNOSTIC_BYTES);
        assert_eq!(
            diagnostic(&mut d, e, URI, Some(1), &excessive),
            Err(SchemaError::InvalidDiagnostics)
        );
        assert_eq!(
            diagnostic(&mut d, e, URI, Some(1), &good),
            Ok(DocumentEvent::Diagnostics(D::Duplicate))
        );
    }
}
