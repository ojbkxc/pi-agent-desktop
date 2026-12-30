//! Original bounded read-only LSP query shapes. No navigation, filesystem,
//! rendering, provider dispatch or permission authority.
use crate::{
    documents::{position, range, string, uri, Documents, Object, PositionEncoding, SchemaError},
    positions::{byte_offset, EditError, Position, Range},
};
use serde::de::{self, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer};
use serde_json::value::RawValue;
use std::{fmt, num::NonZeroU64};
pub const MAX_QUERY_RESULT_BYTES: usize = 128 * 1024;
pub const MAX_HOVER_BYTES: usize = 32 * 1024;
pub const MAX_LOCATIONS: usize = 64;
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QueryKind {
    Hover,
    Definition,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QueryError {
    Schema(SchemaError),
    Position(EditError),
    DocumentNotOpen,
    StaleContext,
    InvalidCapabilities,
    InvalidResult,
    TooLarge,
    ReversedRange,
    UnsupportedResult,
}
#[derive(Default, Clone, Copy)]
pub(crate) struct QueryCapabilities {
    hover: bool,
    definition: bool,
}
impl QueryCapabilities {
    pub(crate) fn parse(raw: &RawValue) -> Result<Self, QueryError> {
        let result = Object::parse(raw).map_err(QueryError::Schema)?;
        let caps = Object::parse(result.require("capabilities").map_err(QueryError::Schema)?)
            .map_err(QueryError::Schema)?;
        Ok(Self {
            hover: provider(caps.field("hoverProvider"))?,
            definition: provider(caps.field("definitionProvider"))?,
        })
    }
    pub(crate) fn supports(self, kind: QueryKind) -> bool {
        match kind {
            QueryKind::Hover => self.hover,
            QueryKind::Definition => self.definition,
        }
    }
}
fn provider(raw: Option<&RawValue>) -> Result<bool, QueryError> {
    match raw.map(|value| value.get()) {
        None | Some("false") => Ok(false),
        Some("true") => Ok(true),
        Some(value) if value.starts_with('{') => {
            Object::parse(raw.ok_or(QueryError::InvalidCapabilities)?)
                .map_err(QueryError::Schema)?;
            Ok(true)
        }
        _ => Err(QueryError::InvalidCapabilities),
    }
}
/// Local source identity captured at admission; not a permission token.
pub struct QueryContext {
    kind: QueryKind,
    epoch: NonZeroU64,
    uri: String,
    revision: i32,
    position: Position,
    encoding: PositionEncoding,
}
impl QueryContext {
    pub fn kind(&self) -> QueryKind {
        self.kind
    }
    pub fn epoch(&self) -> NonZeroU64 {
        self.epoch
    }
    pub fn uri(&self) -> &str {
        &self.uri
    }
    pub fn revision(&self) -> i32 {
        self.revision
    }
    pub fn position(&self) -> Position {
        self.position
    }
    pub fn encoding(&self) -> PositionEncoding {
        self.encoding
    }
    pub(crate) fn current(&self, documents: &Documents) -> bool {
        documents.revision(self.epoch, &self.uri) == Some(self.revision)
    }
}
pub(crate) fn admit(
    kind: QueryKind,
    epoch: NonZeroU64,
    encoding: PositionEncoding,
    documents: &Documents,
    params: &RawValue,
) -> Result<QueryContext, QueryError> {
    let params = Object::parse(params).map_err(QueryError::Schema)?;
    params
        .only(&["textDocument", "position"])
        .map_err(QueryError::Schema)?;
    let doc = Object::parse(params.require("textDocument").map_err(QueryError::Schema)?)
        .map_err(QueryError::Schema)?;
    doc.only(&["uri"]).map_err(QueryError::Schema)?;
    let uri = uri(doc.require("uri").map_err(QueryError::Schema)?).map_err(QueryError::Schema)?;
    let position = position(params.require("position").map_err(QueryError::Schema)?)
        .map_err(QueryError::Schema)?;
    let revision = documents
        .revision(epoch, &uri)
        .ok_or(QueryError::DocumentNotOpen)?;
    let text = documents
        .text(epoch, &uri)
        .ok_or(QueryError::DocumentNotOpen)?;
    byte_offset(text, position, encoding).map_err(QueryError::Position)?;
    Ok(QueryContext {
        kind,
        epoch,
        uri,
        revision,
        position,
        encoding,
    })
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HoverTextKind {
    Plaintext,
    Markdown,
    LegacyMarkdown,
}
/// Untrusted content: never rendered or executed by this crate.
pub struct HoverText {
    pub kind: HoverTextKind,
    pub text: String,
    pub range: Option<Range>,
}
/// Opaque target URI. Other targets never opened or claimed current.
pub struct OpaqueLocation {
    pub uri: String,
    pub range: Range,
    pub source_range_verified: bool,
}
pub enum QueryResult {
    NoResult,
    Hover(HoverText),
    Definitions(Vec<OpaqueLocation>),
}
pub enum QueryDisposition {
    Fresh(QueryResult),
    Stale,
    RemoteError,
    InvalidResult(QueryError),
}
fn ordered(value: Range) -> Result<Range, QueryError> {
    if (value.end.line, value.end.character) < (value.start.line, value.start.character) {
        Err(QueryError::ReversedRange)
    } else {
        Ok(value)
    }
}
fn verify_source(
    value: Range,
    context: &QueryContext,
    documents: &Documents,
) -> Result<(), QueryError> {
    let text = documents
        .text(context.epoch, &context.uri)
        .ok_or(QueryError::StaleContext)?;
    let start = byte_offset(text, value.start, context.encoding).map_err(QueryError::Position)?;
    let end = byte_offset(text, value.end, context.encoding).map_err(QueryError::Position)?;
    if end < start {
        return Err(QueryError::ReversedRange);
    }
    Ok(())
}
fn hover(
    raw: &RawValue,
    context: &QueryContext,
    documents: &Documents,
) -> Result<QueryResult, QueryError> {
    let value = Object::parse(raw).map_err(QueryError::Schema)?;
    value
        .only(&["contents", "range"])
        .map_err(QueryError::Schema)?;
    let contents = value.require("contents").map_err(QueryError::Schema)?;
    let (kind, text) = if contents.get().starts_with('"') {
        (
            HoverTextKind::LegacyMarkdown,
            string(contents, MAX_HOVER_BYTES).map_err(QueryError::Schema)?,
        )
    } else if contents.get().starts_with('{') {
        let markup = Object::parse(contents).map_err(QueryError::Schema)?;
        if markup.field("language").is_some() {
            return Err(QueryError::UnsupportedResult);
        }
        markup
            .only(&["kind", "value"])
            .map_err(QueryError::Schema)?;
        let kind = match string(markup.require("kind").map_err(QueryError::Schema)?, 32)
            .map_err(QueryError::Schema)?
            .as_str()
        {
            "plaintext" => HoverTextKind::Plaintext,
            "markdown" => HoverTextKind::Markdown,
            _ => return Err(QueryError::UnsupportedResult),
        };
        (
            kind,
            string(
                markup.require("value").map_err(QueryError::Schema)?,
                MAX_HOVER_BYTES,
            )
            .map_err(QueryError::Schema)?,
        )
    } else {
        return Err(QueryError::UnsupportedResult);
    };
    let range = value
        .field("range")
        .map(|raw| range(raw).map_err(QueryError::Schema).and_then(ordered))
        .transpose()?;
    if let Some(value) = range {
        verify_source(value, context, documents)?;
    }
    Ok(QueryResult::Hover(HoverText { kind, text, range }))
}
struct LocationList<'a>(Vec<&'a RawValue>);
impl<'de> Deserialize<'de> for LocationList<'de> {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = LocationList<'de>;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("bounded location list")
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                let mut values = Vec::new();
                while let Some(value) = seq.next_element::<&'de RawValue>()? {
                    if values.len() >= MAX_LOCATIONS {
                        return Err(de::Error::custom("location count"));
                    }
                    values.push(value);
                }
                Ok(LocationList(values))
            }
        }
        d.deserialize_seq(V)
    }
}
fn location(
    raw: &RawValue,
    context: &QueryContext,
    documents: &Documents,
) -> Result<OpaqueLocation, QueryError> {
    let value = Object::parse(raw).map_err(QueryError::Schema)?;
    if value.field("targetUri").is_some() {
        return Err(QueryError::UnsupportedResult);
    }
    value.only(&["uri", "range"]).map_err(QueryError::Schema)?;
    let uri = uri(value.require("uri").map_err(QueryError::Schema)?).map_err(QueryError::Schema)?;
    let range = ordered(
        range(value.require("range").map_err(QueryError::Schema)?).map_err(QueryError::Schema)?,
    )?;
    let source_range_verified = uri.as_str() == context.uri.as_str();
    if source_range_verified {
        verify_source(range, context, documents)?;
    }
    Ok(OpaqueLocation {
        uri,
        range,
        source_range_verified,
    })
}
pub(crate) fn validate_result(
    context: &QueryContext,
    raw: &RawValue,
    documents: &Documents,
) -> Result<QueryResult, QueryError> {
    if !context.current(documents) {
        return Err(QueryError::StaleContext);
    }
    if raw.get().len() > MAX_QUERY_RESULT_BYTES {
        return Err(QueryError::TooLarge);
    }
    if raw.get() == "null" {
        return Ok(QueryResult::NoResult);
    }
    match context.kind {
        QueryKind::Hover => hover(raw, context, documents),
        QueryKind::Definition => {
            let locations = if raw.get().starts_with('[') {
                let LocationList(values) =
                    serde_json::from_str(raw.get()).map_err(|_| QueryError::InvalidResult)?;
                values
            } else if raw.get().starts_with('{') {
                vec![raw]
            } else {
                return Err(QueryError::InvalidResult);
            };
            locations
                .into_iter()
                .map(|raw| location(raw, context, documents))
                .collect::<Result<Vec<_>, _>>()
                .map(QueryResult::Definitions)
        }
    }
}
