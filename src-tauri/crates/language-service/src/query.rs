//! Original bounded read-only LSP query shapes. No navigation, filesystem,
//! rendering, provider dispatch or permission authority.
use crate::{
    documents::{
        position, range, string, uri, verify_diagnostic_items, Documents, Object, PositionEncoding,
        SchemaError,
    },
    positions::{byte_offset, validate_positions, EditError, Position, Range},
};
use serde::de::{self, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer};
use serde_json::value::RawValue;
use std::{fmt, num::NonZeroU64};
pub const MAX_QUERY_RESULT_BYTES: usize = 128 * 1024;
pub const MAX_HOVER_BYTES: usize = 32 * 1024;
pub const MAX_LOCATIONS: usize = 64;
pub const MAX_SYMBOLS: usize = 256;
pub const MAX_SYMBOL_DEPTH: usize = 16;
const MAX_SYMBOL_NAME_BYTES: usize = 1024;
const MAX_SYMBOL_DETAIL_BYTES: usize = 4096;
const MAX_DIAGNOSTIC_ID_BYTES: usize = 256;
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QueryKind {
    Hover,
    Definition,
    Declaration,
    TypeDefinition,
    Implementation,
    References,
    DocumentHighlight,
    Diagnostic,
    DocumentSymbol,
    PrepareCallHierarchy,
    CallHierarchyIncomingCalls,
    CallHierarchyOutgoingCalls,
    PrepareRename,
    FoldingRange,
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
    TooManySymbols,
    SymbolDepth,
    RangeOutsideContainer,
}
#[derive(Default, Clone, Copy)]
pub(crate) struct QueryCapabilities {
    hover: bool,
    definition: bool,
    declaration: bool,
    type_definition: bool,
    implementation: bool,
    references: bool,
    document_highlight: bool,
    diagnostic: bool,
    document_symbol: bool,
    call_hierarchy: bool,
    prepare_rename: bool,
    folding_range: bool,
}
impl QueryCapabilities {
    pub(crate) fn parse(raw: &RawValue) -> Result<Self, QueryError> {
        let result = Object::parse(raw).map_err(QueryError::Schema)?;
        let caps = Object::parse(result.require("capabilities").map_err(QueryError::Schema)?)
            .map_err(QueryError::Schema)?;
        Ok(Self {
            hover: provider(caps.field("hoverProvider"))?,
            definition: provider(caps.field("definitionProvider"))?,
            declaration: provider(caps.field("declarationProvider"))?,
            type_definition: provider(caps.field("typeDefinitionProvider"))?,
            implementation: provider(caps.field("implementationProvider"))?,
            references: provider(caps.field("referencesProvider"))?,
            document_highlight: provider(caps.field("documentHighlightProvider"))?,
            diagnostic: provider(caps.field("diagnosticProvider"))?,
            document_symbol: provider(caps.field("documentSymbolProvider"))?,
            call_hierarchy: provider(caps.field("callHierarchyProvider"))?,
            prepare_rename: prepare_rename_provider(caps.field("renameProvider"))?,
            folding_range: provider(caps.field("foldingRangeProvider"))?,
        })
    }
    pub(crate) fn supports(self, kind: QueryKind) -> bool {
        match kind {
            QueryKind::Hover => self.hover,
            QueryKind::Definition => self.definition,
            QueryKind::Declaration => self.declaration,
            QueryKind::TypeDefinition => self.type_definition,
            QueryKind::Implementation => self.implementation,
            QueryKind::References => self.references,
            QueryKind::DocumentHighlight => self.document_highlight,
            QueryKind::Diagnostic => self.diagnostic,
            QueryKind::DocumentSymbol => self.document_symbol,
            QueryKind::PrepareCallHierarchy
            | QueryKind::CallHierarchyIncomingCalls
            | QueryKind::CallHierarchyOutgoingCalls => self.call_hierarchy,
            QueryKind::PrepareRename => self.prepare_rename,
            QueryKind::FoldingRange => self.folding_range,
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
fn prepare_rename_provider(raw: Option<&RawValue>) -> Result<bool, QueryError> {
    match raw.map(|value| value.get()) {
        None | Some("false") | Some("true") => Ok(false),
        Some(value) if value.starts_with('{') => {
            let options = Object::parse(raw.ok_or(QueryError::InvalidCapabilities)?)
                .map_err(QueryError::Schema)?;
            match options.field("prepareProvider").map(|v| v.get()) {
                None | Some("false") => Ok(false),
                Some("true") => Ok(true),
                _ => Err(QueryError::InvalidCapabilities),
            }
        }
        _ => Err(QueryError::InvalidCapabilities),
    }
}
pub(crate) fn client_hierarchy_offer(raw: &RawValue) -> Result<bool, QueryError> {
    let init = Object::parse(raw).map_err(QueryError::Schema)?;
    let caps = Object::parse(init.require("capabilities").map_err(QueryError::Schema)?)
        .map_err(QueryError::Schema)?;
    let Some(text) = caps.field("textDocument") else {
        return Ok(false);
    };
    let text = Object::parse(text).map_err(QueryError::Schema)?;
    let Some(symbols) = text.field("documentSymbol") else {
        return Ok(false);
    };
    let symbols = Object::parse(symbols).map_err(QueryError::Schema)?;
    match symbols
        .field("hierarchicalDocumentSymbolSupport")
        .map(|raw| raw.get())
    {
        None | Some("false") => Ok(false),
        Some("true") => Ok(true),
        _ => Err(QueryError::InvalidCapabilities),
    }
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QueryTarget {
    Position(Position),
    WholeDocument,
}
/// Local source identity captured at admission; not a permission token.
pub struct QueryContext {
    kind: QueryKind,
    epoch: NonZeroU64,
    uri: String,
    revision: i32,
    target: QueryTarget,
    include_declaration: Option<bool>,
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
    pub fn target(&self) -> QueryTarget {
        self.target
    }
    pub fn position(&self) -> Option<Position> {
        match self.target {
            QueryTarget::Position(position) => Some(position),
            QueryTarget::WholeDocument => None,
        }
    }
    pub fn include_declaration(&self) -> Option<bool> {
        self.include_declaration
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
    if matches!(
        kind,
        QueryKind::CallHierarchyIncomingCalls | QueryKind::CallHierarchyOutgoingCalls
    ) {
        params.only(&["item"]).map_err(QueryError::Schema)?;
        let item = Object::parse(params.require("item").map_err(QueryError::Schema)?)
            .map_err(QueryError::Schema)?;
        item.only(&[
            "name",
            "kind",
            "tags",
            "detail",
            "uri",
            "range",
            "selectionRange",
            "data",
        ])
        .map_err(QueryError::Schema)?;
        let name = string(
            item.require("name").map_err(QueryError::Schema)?,
            MAX_SYMBOL_NAME_BYTES,
        )
        .map_err(QueryError::Schema)?;
        if name.is_empty() {
            return Err(QueryError::InvalidResult);
        }
        let symbol_kind =
            serde_json::from_str::<u32>(item.require("kind").map_err(QueryError::Schema)?.get())
                .map_err(|_| QueryError::InvalidResult)?;
        if !(1..=26).contains(&symbol_kind) {
            return Err(QueryError::UnsupportedResult);
        }
        if let Some(raw_tags) = item.field("tags") {
            symbol_tags(raw_tags)?;
        }
        if let Some(raw_detail) = item.field("detail") {
            string(raw_detail, MAX_SYMBOL_DETAIL_BYTES).map_err(QueryError::Schema)?;
        }
        if let Some(raw_data) = item.field("data") {
            if raw_data.get().len() > MAX_SYMBOL_DETAIL_BYTES {
                return Err(QueryError::TooLarge);
            }
        }
        let uri =
            uri(item.require("uri").map_err(QueryError::Schema)?).map_err(QueryError::Schema)?;
        let revision = documents
            .revision(epoch, &uri)
            .ok_or(QueryError::DocumentNotOpen)?;
        let text = documents
            .text(epoch, &uri)
            .ok_or(QueryError::DocumentNotOpen)?;
        let item_range = ordered(
            range(item.require("range").map_err(QueryError::Schema)?)
                .map_err(QueryError::Schema)?,
        )?;
        let selection_range = ordered(
            range(item.require("selectionRange").map_err(QueryError::Schema)?)
                .map_err(QueryError::Schema)?,
        )?;
        if !contains(item_range, selection_range) {
            return Err(QueryError::RangeOutsideContainer);
        }
        validate_positions(
            text,
            &[
                item_range.start,
                item_range.end,
                selection_range.start,
                selection_range.end,
            ],
            encoding,
        )
        .map_err(QueryError::Position)?;
        return Ok(QueryContext {
            kind,
            epoch,
            uri,
            revision,
            target: QueryTarget::WholeDocument,
            include_declaration: None,
            encoding,
        });
    }
    match kind {
        QueryKind::DocumentSymbol | QueryKind::FoldingRange => {
            params.only(&["textDocument"]).map_err(QueryError::Schema)?
        }
        QueryKind::Diagnostic => params
            .only(&["textDocument", "identifier", "previousResultId"])
            .map_err(QueryError::Schema)?,
        QueryKind::References => params
            .only(&["textDocument", "position", "context"])
            .map_err(QueryError::Schema)?,
        QueryKind::Hover
        | QueryKind::Definition
        | QueryKind::Declaration
        | QueryKind::TypeDefinition
        | QueryKind::Implementation
        | QueryKind::DocumentHighlight
        | QueryKind::PrepareCallHierarchy
        | QueryKind::PrepareRename => params
            .only(&["textDocument", "position"])
            .map_err(QueryError::Schema)?,
        QueryKind::CallHierarchyIncomingCalls | QueryKind::CallHierarchyOutgoingCalls => {
            unreachable!()
        }
    }
    if kind == QueryKind::Diagnostic {
        for field in ["identifier", "previousResultId"] {
            if let Some(raw_val) = params.field(field) {
                string(raw_val, MAX_DIAGNOSTIC_ID_BYTES).map_err(QueryError::Schema)?;
            }
        }
    }
    let doc = Object::parse(params.require("textDocument").map_err(QueryError::Schema)?)
        .map_err(QueryError::Schema)?;
    doc.only(&["uri"]).map_err(QueryError::Schema)?;
    let uri = uri(doc.require("uri").map_err(QueryError::Schema)?).map_err(QueryError::Schema)?;
    let revision = documents
        .revision(epoch, &uri)
        .ok_or(QueryError::DocumentNotOpen)?;
    let text = documents
        .text(epoch, &uri)
        .ok_or(QueryError::DocumentNotOpen)?;
    let target = if matches!(
        kind,
        QueryKind::DocumentSymbol | QueryKind::Diagnostic | QueryKind::FoldingRange
    ) {
        QueryTarget::WholeDocument
    } else {
        let position = position(params.require("position").map_err(QueryError::Schema)?)
            .map_err(QueryError::Schema)?;
        byte_offset(text, position, encoding).map_err(QueryError::Position)?;
        QueryTarget::Position(position)
    };
    let include_declaration = if kind == QueryKind::References {
        let ctx = Object::parse(params.require("context").map_err(QueryError::Schema)?)
            .map_err(QueryError::Schema)?;
        ctx.only(&["includeDeclaration"])
            .map_err(QueryError::Schema)?;
        let raw_flag = ctx
            .require("includeDeclaration")
            .map_err(QueryError::Schema)?;
        Some(
            serde_json::from_str::<bool>(raw_flag.get())
                .map_err(|_| QueryError::Schema(SchemaError::InvalidObject))?,
        )
    } else {
        None
    };
    Ok(QueryContext {
        kind,
        epoch,
        uri,
        revision,
        target,
        include_declaration,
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
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SymbolTag {
    Deprecated,
}
/// Hierarchical symbols from exact current source. No navigation or rendering authority.
pub struct DocumentSymbol {
    pub name: String,
    pub detail: Option<String>,
    pub kind: u32,
    pub tags: Vec<SymbolTag>,
    pub deprecated: Option<bool>,
    pub range: Range,
    pub selection_range: Range,
    pub children: Vec<DocumentSymbol>,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DocumentHighlightKind {
    Text,
    Read,
    Write,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DocumentHighlight {
    pub range: Range,
    pub kind: Option<DocumentHighlightKind>,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DocumentDiagnosticReport {
    Full {
        result_id: Option<String>,
        item_count: usize,
    },
    Unchanged {
        result_id: String,
    },
}
/// Bounded CallHierarchyItem from `textDocument/prepareCallHierarchy`.
/// Foreign URIs remain opaque and are never opened or claimed current.
pub struct CallHierarchyItem {
    pub name: String,
    pub kind: u32,
    pub tags: Vec<SymbolTag>,
    pub detail: Option<String>,
    pub uri: String,
    pub range: Range,
    pub selection_range: Range,
    pub source_range_verified: bool,
}
/// Bounded incoming call entry from `callHierarchy/incomingCalls`.
/// `from_ranges_verified` is true only when `from.uri` matches the open target document.
pub struct CallHierarchyIncomingCall {
    pub from: CallHierarchyItem,
    pub from_ranges: Vec<Range>,
    pub from_ranges_verified: bool,
}
/// Bounded outgoing call entry from `callHierarchy/outgoingCalls`.
/// `from_ranges` always belong to the open caller document and are verified against it.
pub struct CallHierarchyOutgoingCall {
    pub to: CallHierarchyItem,
    pub from_ranges: Vec<Range>,
}
/// Bounded read-only result of `textDocument/prepareRename`.
/// Never performs any edit or filesystem write.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PrepareRenameResult {
    Range(Range),
    RangeWithPlaceholder { range: Range, placeholder: String },
    DefaultBehavior(bool),
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FoldingRangeKind {
    Comment,
    Imports,
    Region,
}
/// Bounded read-only folding range from `textDocument/foldingRange`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FoldingRange {
    pub start_line: u32,
    pub start_character: Option<u32>,
    pub end_line: u32,
    pub end_character: Option<u32>,
    pub kind: Option<FoldingRangeKind>,
    pub collapsed_text: Option<String>,
}
pub enum QueryResult {
    NoResult,
    Hover(HoverText),
    Definitions(Vec<OpaqueLocation>),
    Declarations(Vec<OpaqueLocation>),
    TypeDefinitions(Vec<OpaqueLocation>),
    Implementations(Vec<OpaqueLocation>),
    References(Vec<OpaqueLocation>),
    DocumentHighlights(Vec<DocumentHighlight>),
    DiagnosticReport(DocumentDiagnosticReport),
    DocumentSymbols(Vec<DocumentSymbol>),
    CallHierarchyItems(Vec<CallHierarchyItem>),
    CallHierarchyIncomingCalls(Vec<CallHierarchyIncomingCall>),
    CallHierarchyOutgoingCalls(Vec<CallHierarchyOutgoingCall>),
    PrepareRename(PrepareRenameResult),
    FoldingRanges(Vec<FoldingRange>),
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
fn contains(outer: Range, inner: Range) -> bool {
    (outer.start.line, outer.start.character) <= (inner.start.line, inner.start.character)
        && (inner.end.line, inner.end.character) <= (outer.end.line, outer.end.character)
}
struct SymbolList<'a>(Vec<&'a RawValue>);
impl<'de> Deserialize<'de> for SymbolList<'de> {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = SymbolList<'de>;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("bounded symbol list")
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                let mut values = Vec::new();
                while let Some(value) = seq.next_element::<&'de RawValue>()? {
                    if values.len() >= MAX_SYMBOLS {
                        return Err(de::Error::custom("symbol list limit"));
                    }
                    values.push(value);
                }
                Ok(SymbolList(values))
            }
        }
        d.deserialize_seq(V)
    }
}
fn symbol_tags(raw: &RawValue) -> Result<Vec<SymbolTag>, QueryError> {
    if raw.get().len() > 64 {
        return Err(QueryError::InvalidResult);
    }
    let tags =
        serde_json::from_str::<Vec<u32>>(raw.get()).map_err(|_| QueryError::InvalidResult)?;
    match tags.as_slice() {
        [] => Ok(Vec::new()),
        [1] => Ok(vec![SymbolTag::Deprecated]),
        _ => Err(QueryError::UnsupportedResult),
    }
}
fn parse_symbols(
    raw: &RawValue,
    depth: usize,
    parent: Option<Range>,
    remaining: &mut usize,
    endpoints: &mut Vec<Position>,
) -> Result<Vec<DocumentSymbol>, QueryError> {
    let SymbolList(values) =
        serde_json::from_str(raw.get()).map_err(|_| QueryError::InvalidResult)?;
    if !values.is_empty() && depth > MAX_SYMBOL_DEPTH {
        return Err(QueryError::SymbolDepth);
    }
    let mut symbols = Vec::with_capacity(values.len());
    for raw in values {
        if *remaining == 0 {
            return Err(QueryError::TooManySymbols);
        }
        *remaining -= 1;
        let value = Object::parse(raw).map_err(QueryError::Schema)?;
        if value.field("location").is_some() {
            return Err(QueryError::UnsupportedResult);
        }
        value
            .only(&[
                "name",
                "detail",
                "kind",
                "tags",
                "deprecated",
                "range",
                "selectionRange",
                "children",
            ])
            .map_err(QueryError::Schema)?;
        let name = string(
            value.require("name").map_err(QueryError::Schema)?,
            MAX_SYMBOL_NAME_BYTES,
        )
        .map_err(QueryError::Schema)?;
        if name.is_empty() {
            return Err(QueryError::InvalidResult);
        }
        let detail = value
            .field("detail")
            .map(|raw| string(raw, MAX_SYMBOL_DETAIL_BYTES).map_err(QueryError::Schema))
            .transpose()?;
        let kind =
            serde_json::from_str::<u32>(value.require("kind").map_err(QueryError::Schema)?.get())
                .map_err(|_| QueryError::InvalidResult)?;
        if !(1..=26).contains(&kind) {
            return Err(QueryError::UnsupportedResult);
        }
        let tags = value
            .field("tags")
            .map(symbol_tags)
            .transpose()?
            .unwrap_or_default();
        let deprecated = value
            .field("deprecated")
            .map(|raw| {
                serde_json::from_str::<bool>(raw.get()).map_err(|_| QueryError::InvalidResult)
            })
            .transpose()?;
        let range = ordered(
            range(value.require("range").map_err(QueryError::Schema)?)
                .map_err(QueryError::Schema)?,
        )?;
        let selection_range = ordered(
            crate::documents::range(
                value
                    .require("selectionRange")
                    .map_err(QueryError::Schema)?,
            )
            .map_err(QueryError::Schema)?,
        )?;
        if !contains(range, selection_range) || parent.is_some_and(|outer| !contains(outer, range))
        {
            return Err(QueryError::RangeOutsideContainer);
        }
        endpoints.extend([
            range.start,
            range.end,
            selection_range.start,
            selection_range.end,
        ]);
        let children = match value.field("children") {
            Some(raw) => parse_symbols(raw, depth + 1, Some(range), remaining, endpoints)?,
            None => Vec::new(),
        };
        symbols.push(DocumentSymbol {
            name,
            detail,
            kind,
            tags,
            deprecated,
            range,
            selection_range,
            children,
        });
    }
    Ok(symbols)
}
fn document_symbols(
    raw: &RawValue,
    context: &QueryContext,
    documents: &Documents,
) -> Result<QueryResult, QueryError> {
    if !raw.get().starts_with('[') {
        return Err(QueryError::InvalidResult);
    }
    let mut remaining = MAX_SYMBOLS;
    let mut endpoints = Vec::new();
    let symbols = parse_symbols(raw, 1, None, &mut remaining, &mut endpoints)?;
    let text = documents
        .text(context.epoch, &context.uri)
        .ok_or(QueryError::StaleContext)?;
    validate_positions(text, &endpoints, context.encoding).map_err(QueryError::Position)?;
    Ok(QueryResult::DocumentSymbols(symbols))
}
fn location_or_list(
    raw: &RawValue,
    context: &QueryContext,
    documents: &Documents,
) -> Result<Vec<OpaqueLocation>, QueryError> {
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
        .collect()
}
fn document_highlight(
    raw: &RawValue,
    context: &QueryContext,
    documents: &Documents,
) -> Result<DocumentHighlight, QueryError> {
    let value = Object::parse(raw).map_err(QueryError::Schema)?;
    value.only(&["range", "kind"]).map_err(QueryError::Schema)?;
    let range = ordered(
        range(value.require("range").map_err(QueryError::Schema)?).map_err(QueryError::Schema)?,
    )?;
    verify_source(range, context, documents)?;
    let kind = match value.field("kind").map(|raw| raw.get()) {
        None => None,
        Some("1") => Some(DocumentHighlightKind::Text),
        Some("2") => Some(DocumentHighlightKind::Read),
        Some("3") => Some(DocumentHighlightKind::Write),
        Some(_) => return Err(QueryError::InvalidResult),
    };
    Ok(DocumentHighlight { range, kind })
}
fn diagnostic_report(
    raw: &RawValue,
    context: &QueryContext,
    documents: &Documents,
) -> Result<QueryResult, QueryError> {
    let value = Object::parse(raw).map_err(QueryError::Schema)?;
    let kind = string(value.require("kind").map_err(QueryError::Schema)?, 32)
        .map_err(QueryError::Schema)?;
    match kind.as_str() {
        "full" => {
            value
                .only(&["kind", "resultId", "items"])
                .map_err(QueryError::Schema)?;
            let result_id = value
                .field("resultId")
                .map(|raw| string(raw, MAX_DIAGNOSTIC_ID_BYTES).map_err(QueryError::Schema))
                .transpose()?;
            if result_id.as_deref() == Some("") {
                return Err(QueryError::InvalidResult);
            }
            let text = documents
                .text(context.epoch, &context.uri)
                .ok_or(QueryError::StaleContext)?;
            let item_count = verify_diagnostic_items(
                value.require("items").map_err(QueryError::Schema)?,
                text,
                context.encoding,
            )
            .map_err(QueryError::Schema)?;
            Ok(QueryResult::DiagnosticReport(
                DocumentDiagnosticReport::Full {
                    result_id,
                    item_count,
                },
            ))
        }
        "unchanged" => {
            value
                .only(&["kind", "resultId"])
                .map_err(QueryError::Schema)?;
            let result_id = string(
                value.require("resultId").map_err(QueryError::Schema)?,
                MAX_DIAGNOSTIC_ID_BYTES,
            )
            .map_err(QueryError::Schema)?;
            if result_id.is_empty() {
                return Err(QueryError::InvalidResult);
            }
            Ok(QueryResult::DiagnosticReport(
                DocumentDiagnosticReport::Unchanged { result_id },
            ))
        }
        _ => Err(QueryError::InvalidResult),
    }
}
fn call_hierarchy_item(
    raw: &RawValue,
    context: &QueryContext,
    documents: &Documents,
) -> Result<CallHierarchyItem, QueryError> {
    let value = Object::parse(raw).map_err(QueryError::Schema)?;
    value
        .only(&[
            "name",
            "kind",
            "tags",
            "detail",
            "uri",
            "range",
            "selectionRange",
            "data",
        ])
        .map_err(QueryError::Schema)?;
    let name = string(
        value.require("name").map_err(QueryError::Schema)?,
        MAX_SYMBOL_NAME_BYTES,
    )
    .map_err(QueryError::Schema)?;
    if name.is_empty() {
        return Err(QueryError::InvalidResult);
    }
    let kind =
        serde_json::from_str::<u32>(value.require("kind").map_err(QueryError::Schema)?.get())
            .map_err(|_| QueryError::InvalidResult)?;
    if !(1..=26).contains(&kind) {
        return Err(QueryError::UnsupportedResult);
    }
    let tags = value
        .field("tags")
        .map(symbol_tags)
        .transpose()?
        .unwrap_or_default();
    let detail = value
        .field("detail")
        .map(|raw| string(raw, MAX_SYMBOL_DETAIL_BYTES).map_err(QueryError::Schema))
        .transpose()?;
    if let Some(data) = value.field("data") {
        if data.get().len() > MAX_SYMBOL_DETAIL_BYTES {
            return Err(QueryError::TooLarge);
        }
    }
    let uri = uri(value.require("uri").map_err(QueryError::Schema)?).map_err(QueryError::Schema)?;
    let range = ordered(
        range(value.require("range").map_err(QueryError::Schema)?).map_err(QueryError::Schema)?,
    )?;
    let selection_range = ordered(
        crate::documents::range(
            value
                .require("selectionRange")
                .map_err(QueryError::Schema)?,
        )
        .map_err(QueryError::Schema)?,
    )?;
    if !contains(range, selection_range) {
        return Err(QueryError::RangeOutsideContainer);
    }
    let source_range_verified = if uri == context.uri {
        verify_source(range, context, documents)?;
        verify_source(selection_range, context, documents)?;
        true
    } else {
        false
    };
    Ok(CallHierarchyItem {
        name,
        kind,
        tags,
        detail,
        uri,
        range,
        selection_range,
        source_range_verified,
    })
}
fn prepare_rename(
    raw: &RawValue,
    context: &QueryContext,
    documents: &Documents,
) -> Result<QueryResult, QueryError> {
    let value = Object::parse(raw).map_err(QueryError::Schema)?;
    if let Some(flag_raw) = value.field("defaultBehavior") {
        value
            .only(&["defaultBehavior"])
            .map_err(QueryError::Schema)?;
        let flag =
            serde_json::from_str::<bool>(flag_raw.get()).map_err(|_| QueryError::InvalidResult)?;
        return Ok(QueryResult::PrepareRename(
            PrepareRenameResult::DefaultBehavior(flag),
        ));
    }
    if value.field("range").is_some() {
        value
            .only(&["range", "placeholder"])
            .map_err(QueryError::Schema)?;
        let r = ordered(
            range(value.require("range").map_err(QueryError::Schema)?)
                .map_err(QueryError::Schema)?,
        )?;
        verify_source(r, context, documents)?;
        let placeholder = string(
            value.require("placeholder").map_err(QueryError::Schema)?,
            MAX_SYMBOL_NAME_BYTES,
        )
        .map_err(QueryError::Schema)?;
        if placeholder.is_empty() {
            return Err(QueryError::InvalidResult);
        }
        return Ok(QueryResult::PrepareRename(
            PrepareRenameResult::RangeWithPlaceholder {
                range: r,
                placeholder,
            },
        ));
    }
    value.only(&["start", "end"]).map_err(QueryError::Schema)?;
    let r = ordered(range(raw).map_err(QueryError::Schema)?)?;
    verify_source(r, context, documents)?;
    Ok(QueryResult::PrepareRename(PrepareRenameResult::Range(r)))
}
struct FoldingRangeList<'a>(Vec<&'a RawValue>);
impl<'de: 'a, 'a> Deserialize<'de> for FoldingRangeList<'a> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct ListVisitor;
        impl<'de> Visitor<'de> for ListVisitor {
            type Value = FoldingRangeList<'de>;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("bounded folding range array")
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                let mut values = Vec::new();
                while let Some(item) = seq.next_element::<&'de RawValue>()? {
                    if values.len() == MAX_SYMBOLS {
                        return Err(de::Error::custom("too many folding ranges"));
                    }
                    values.push(item);
                }
                Ok(FoldingRangeList(values))
            }
        }
        deserializer.deserialize_seq(ListVisitor)
    }
}
fn folding_ranges(
    raw: &RawValue,
    context: &QueryContext,
    documents: &Documents,
) -> Result<QueryResult, QueryError> {
    if !raw.get().starts_with('[') {
        return Err(QueryError::InvalidResult);
    }
    let FoldingRangeList(values) =
        serde_json::from_str(raw.get()).map_err(|_| QueryError::InvalidResult)?;
    let text = documents
        .text(context.epoch, &context.uri)
        .ok_or(QueryError::StaleContext)?;
    let mut out = Vec::with_capacity(values.len());
    let mut endpoints = Vec::with_capacity(values.len() * 2);
    for item_raw in values {
        let value = Object::parse(item_raw).map_err(QueryError::Schema)?;
        value
            .only(&[
                "startLine",
                "startCharacter",
                "endLine",
                "endCharacter",
                "kind",
                "collapsedText",
            ])
            .map_err(QueryError::Schema)?;
        let start_line = serde_json::from_str::<u32>(
            value
                .require("startLine")
                .map_err(QueryError::Schema)?
                .get(),
        )
        .map_err(|_| QueryError::InvalidResult)?;
        let end_line = serde_json::from_str::<u32>(
            value.require("endLine").map_err(QueryError::Schema)?.get(),
        )
        .map_err(|_| QueryError::InvalidResult)?;
        let start_character = value
            .field("startCharacter")
            .map(|v| serde_json::from_str::<u32>(v.get()).map_err(|_| QueryError::InvalidResult))
            .transpose()?;
        let end_character = value
            .field("endCharacter")
            .map(|v| serde_json::from_str::<u32>(v.get()).map_err(|_| QueryError::InvalidResult))
            .transpose()?;
        if start_line > end_line {
            return Err(QueryError::ReversedRange);
        }
        if start_line == end_line {
            if let (Some(start_c), Some(end_c)) = (start_character, end_character) {
                if start_c > end_c {
                    return Err(QueryError::ReversedRange);
                }
            }
        }
        let kind = value
            .field("kind")
            .map(|v| {
                let s = string(v, 32).map_err(QueryError::Schema)?;
                match s.as_str() {
                    "comment" => Ok(FoldingRangeKind::Comment),
                    "imports" => Ok(FoldingRangeKind::Imports),
                    "region" => Ok(FoldingRangeKind::Region),
                    _ => Err(QueryError::UnsupportedResult),
                }
            })
            .transpose()?;
        let collapsed_text = value
            .field("collapsedText")
            .map(|v| string(v, MAX_DIAGNOSTIC_ID_BYTES).map_err(QueryError::Schema))
            .transpose()?;
        endpoints.push(Position {
            line: start_line,
            character: start_character.unwrap_or(0),
        });
        endpoints.push(Position {
            line: end_line,
            character: end_character.unwrap_or(0),
        });
        out.push(FoldingRange {
            start_line,
            start_character,
            end_line,
            end_character,
            kind,
            collapsed_text,
        });
    }
    if !endpoints.is_empty() {
        validate_positions(text, &endpoints, context.encoding).map_err(QueryError::Position)?;
    }
    Ok(QueryResult::FoldingRanges(out))
}
fn from_ranges(
    raw: &RawValue,
    verify: bool,
    context: &QueryContext,
    documents: &Documents,
) -> Result<Vec<Range>, QueryError> {
    if !raw.get().starts_with('[') {
        return Err(QueryError::InvalidResult);
    }
    let LocationList(items) =
        serde_json::from_str(raw.get()).map_err(|_| QueryError::InvalidResult)?;
    let mut ranges = Vec::with_capacity(items.len());
    for item in items {
        let r = ordered(range(item).map_err(QueryError::Schema)?)?;
        if verify {
            verify_source(r, context, documents)?;
        }
        ranges.push(r);
    }
    Ok(ranges)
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
        if context.kind == QueryKind::Diagnostic {
            return Err(QueryError::InvalidResult);
        }
        return Ok(QueryResult::NoResult);
    }
    match context.kind {
        QueryKind::Hover => hover(raw, context, documents),
        QueryKind::DocumentSymbol => document_symbols(raw, context, documents),
        QueryKind::Diagnostic => diagnostic_report(raw, context, documents),
        QueryKind::PrepareRename => prepare_rename(raw, context, documents),
        QueryKind::FoldingRange => folding_ranges(raw, context, documents),
        QueryKind::PrepareCallHierarchy => {
            if !raw.get().starts_with('[') {
                return Err(QueryError::InvalidResult);
            }
            let LocationList(values) =
                serde_json::from_str(raw.get()).map_err(|_| QueryError::InvalidResult)?;
            values
                .into_iter()
                .map(|raw| call_hierarchy_item(raw, context, documents))
                .collect::<Result<Vec<_>, _>>()
                .map(QueryResult::CallHierarchyItems)
        }
        QueryKind::CallHierarchyIncomingCalls => {
            if !raw.get().starts_with('[') {
                return Err(QueryError::InvalidResult);
            }
            let LocationList(values) =
                serde_json::from_str(raw.get()).map_err(|_| QueryError::InvalidResult)?;
            values
                .into_iter()
                .map(|raw| {
                    let value = Object::parse(raw).map_err(QueryError::Schema)?;
                    value
                        .only(&["from", "fromRanges"])
                        .map_err(QueryError::Schema)?;
                    let from = call_hierarchy_item(
                        value.require("from").map_err(QueryError::Schema)?,
                        context,
                        documents,
                    )?;
                    let from_ranges_verified = from.uri == context.uri;
                    let from_ranges = from_ranges(
                        value.require("fromRanges").map_err(QueryError::Schema)?,
                        from_ranges_verified,
                        context,
                        documents,
                    )?;
                    Ok(CallHierarchyIncomingCall {
                        from,
                        from_ranges,
                        from_ranges_verified,
                    })
                })
                .collect::<Result<Vec<_>, _>>()
                .map(QueryResult::CallHierarchyIncomingCalls)
        }
        QueryKind::CallHierarchyOutgoingCalls => {
            if !raw.get().starts_with('[') {
                return Err(QueryError::InvalidResult);
            }
            let LocationList(values) =
                serde_json::from_str(raw.get()).map_err(|_| QueryError::InvalidResult)?;
            values
                .into_iter()
                .map(|raw| {
                    let value = Object::parse(raw).map_err(QueryError::Schema)?;
                    value
                        .only(&["to", "fromRanges"])
                        .map_err(QueryError::Schema)?;
                    let to = call_hierarchy_item(
                        value.require("to").map_err(QueryError::Schema)?,
                        context,
                        documents,
                    )?;
                    let from_ranges = from_ranges(
                        value.require("fromRanges").map_err(QueryError::Schema)?,
                        true,
                        context,
                        documents,
                    )?;
                    Ok(CallHierarchyOutgoingCall { to, from_ranges })
                })
                .collect::<Result<Vec<_>, _>>()
                .map(QueryResult::CallHierarchyOutgoingCalls)
        }
        QueryKind::DocumentHighlight => {
            if !raw.get().starts_with('[') {
                return Err(QueryError::InvalidResult);
            }
            let LocationList(values) =
                serde_json::from_str(raw.get()).map_err(|_| QueryError::InvalidResult)?;
            values
                .into_iter()
                .map(|raw| document_highlight(raw, context, documents))
                .collect::<Result<Vec<_>, _>>()
                .map(QueryResult::DocumentHighlights)
        }
        QueryKind::References => {
            if !raw.get().starts_with('[') {
                return Err(QueryError::InvalidResult);
            }
            let LocationList(values) =
                serde_json::from_str(raw.get()).map_err(|_| QueryError::InvalidResult)?;
            values
                .into_iter()
                .map(|raw| location(raw, context, documents))
                .collect::<Result<Vec<_>, _>>()
                .map(QueryResult::References)
        }
        QueryKind::Definition => {
            location_or_list(raw, context, documents).map(QueryResult::Definitions)
        }
        QueryKind::Declaration => {
            location_or_list(raw, context, documents).map(QueryResult::Declarations)
        }
        QueryKind::TypeDefinition => {
            location_or_list(raw, context, documents).map(QueryResult::TypeDefinitions)
        }
        QueryKind::Implementation => {
            location_or_list(raw, context, documents).map(QueryResult::Implementations)
        }
    }
}
