//! Application-owned conversation history branch selection. No Pi SDK,
//! filesystem, model, execution authority, or provider context reconstruction.
//! Raw entries are internal evidence, not renderer-safe output.
pub mod display_budget;
use serde::{
    de::{self, MapAccess, SeqAccess, Visitor},
    Deserialize, Deserializer, Serialize,
};
use serde_json::{Map, Number, Value};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, fmt};

pub const MAX_INPUT_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_OUTPUT_BYTES: usize = 2 * 1024 * 1024;
const MAX_ENTRIES: usize = 16_384;
const MAX_ENTRY_BYTES: usize = 256 * 1024;
const MAX_TAIL: usize = 1_000;
const MAX_ID_BYTES: usize = 256;
const MAX_TURN_EXTENSION: usize = 1_500;

/// JSON visitor rejects duplicate names everywhere, including in unknown
/// extension payloads. serde_json's default recursion limit stays enabled.
struct Strict(Value);
impl<'de> Deserialize<'de> for Strict {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = Value;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("JSON value without duplicate keys")
            }
            fn visit_bool<E: de::Error>(self, v: bool) -> Result<Value, E> {
                Ok(Value::Bool(v))
            }
            fn visit_i64<E: de::Error>(self, v: i64) -> Result<Value, E> {
                if v.unsigned_abs() > 9_007_199_254_740_991 {
                    return Err(E::custom("unsafe integer"));
                }
                Ok(Value::Number(v.into()))
            }
            fn visit_u64<E: de::Error>(self, v: u64) -> Result<Value, E> {
                if v > 9_007_199_254_740_991 {
                    return Err(E::custom("unsafe integer"));
                }
                Ok(Value::Number(v.into()))
            }
            fn visit_f64<E: de::Error>(self, v: f64) -> Result<Value, E> {
                // Avoid silently rounding integers that a JS consumer cannot
                // represent exactly (including exponent-spelled integers).
                if v.fract() == 0.0 && v.abs() > 9_007_199_254_740_991.0 {
                    return Err(E::custom("unsafe integer"));
                }
                Number::from_f64(v)
                    .map(Value::Number)
                    .ok_or_else(|| E::custom("invalid number"))
            }
            fn visit_str<E: de::Error>(self, v: &str) -> Result<Value, E> {
                Ok(Value::String(v.into()))
            }
            fn visit_string<E: de::Error>(self, v: String) -> Result<Value, E> {
                Ok(Value::String(v))
            }
            fn visit_none<E: de::Error>(self) -> Result<Value, E> {
                Ok(Value::Null)
            }
            fn visit_unit<E: de::Error>(self) -> Result<Value, E> {
                Ok(Value::Null)
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut a: A) -> Result<Value, A::Error> {
                let mut out = Vec::new();
                while let Some(Strict(v)) = a.next_element()? {
                    out.push(v);
                }
                Ok(Value::Array(out))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut a: A) -> Result<Value, A::Error> {
                let mut out = Map::new();
                while let Some((key, Strict(v))) = a.next_entry::<String, Strict>()? {
                    if out.insert(key, v).is_some() {
                        return Err(de::Error::custom("duplicate key"));
                    }
                }
                Ok(Value::Object(out))
            }
        }
        d.deserialize_any(V).map(Strict)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum HistoryError {
    InvalidWire,
    InputTooLarge,
    OutputTooLarge,
    EntryLimit,
    InvalidEntry,
    DuplicateEntry,
    CyclicHistory,
    LeafNotFound,
    InvalidSelection,
    SnapshotChanged,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    schema_version: u16,
    kind: String,
    request_id: String,
    session_id: String,
    entries: Vec<Value>,
    selection: Selection,
    tail: usize,
    exclude_leaf: bool,
    whole_turns: bool,
    expected_snapshot_sha256: Option<String>,
}
#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Selection {
    Latest {},
    Empty {},
    Leaf { leaf_id: String },
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct Model<'a> {
    provider: &'a str,
    model_id: &'a str,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Page<'a> {
    schema_version: u16,
    kind: &'static str,
    session_id: &'a str,
    snapshot_sha256: String,
    selected_leaf_id: Option<&'a str>,
    oldest_entry_id: Option<&'a str>,
    next_before: Option<&'a str>,
    has_more: bool,
    ancestor_gap: bool,
    raw_entries: Vec<&'a Value>,
    display_entry_ids: Vec<&'a str>,
    thinking_level: &'a str,
    model: Option<Model<'a>>,
    execution_authorized: bool,
}
#[derive(Serialize)]
#[serde(
    tag = "status",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
enum Reply<'a> {
    Reply {
        request_id: &'a str,
        page: Page<'a>,
    },
    Rejected {
        request_id: Option<&'a str>,
        code: HistoryError,
    },
}
fn text_id(s: &str) -> bool {
    !s.is_empty() && s.len() <= MAX_ID_BYTES && !s.chars().any(char::is_control)
}
fn digest(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
}
fn string<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key)?.as_str()
}
fn nonempty(v: &Value, key: &str) -> bool {
    string(v, key).is_some_and(|s| !s.is_empty())
}
struct Entry<'a> {
    value: &'a Value,
    id: &'a str,
    parent: Option<&'a str>,
    kind: &'a str,
}
impl Entry<'_> {
    fn role(&self) -> Option<&str> {
        string(self.value.get("message")?, "role")
    }
    fn visible(&self) -> bool {
        matches!(self.kind, "compaction")
            || self.kind == "branch_summary" && nonempty(self.value, "summary")
            || self.kind == "message" && matches!(self.role(), Some("user" | "assistant"))
    }
    fn starts_turn(&self) -> bool {
        self.visible() && self.kind != "message"
            || self.kind == "message" && self.role() == Some("user")
            || self.kind == "custom_message"
                && string(self.value, "customType") == Some("pi-web:subagent-notification")
    }
    fn display(&self) -> bool {
        self.kind == "message" && self.role() != Some("system")
            || matches!(self.kind, "compaction" | "custom_message")
            || self.kind == "branch_summary" && nonempty(self.value, "summary")
    }
}

fn index(values: &[Value]) -> Result<(Vec<Entry<'_>>, HashMap<&str, usize>), HistoryError> {
    use HistoryError as E;
    if values.len() > MAX_ENTRIES {
        return Err(E::EntryLimit);
    }
    let mut entries = Vec::with_capacity(values.len());
    let mut ids = HashMap::with_capacity(values.len());
    for v in values {
        if serde_json::to_vec(v).map_err(|_| E::InvalidEntry)?.len() > MAX_ENTRY_BYTES {
            return Err(E::EntryLimit);
        }
        let id = string(v, "id")
            .filter(|s| text_id(s))
            .ok_or(E::InvalidEntry)?;
        let kind = string(v, "type")
            .filter(|s| text_id(s) && *s != "session")
            .ok_or(E::InvalidEntry)?;
        // A null parent is a root; a missing/non-string parent is malformed,
        // while a well-formed unknown parent is an explicit history gap.
        let parent = match v.get("parentId") {
            Some(Value::Null) => None,
            Some(Value::String(s)) if text_id(s) => Some(s.as_str()),
            _ => return Err(E::InvalidEntry),
        };
        if !nonempty(v, "timestamp") {
            return Err(E::InvalidEntry);
        }
        match kind {
            "message"
                if !v
                    .get("message")
                    .is_some_and(|m| nonempty(m, "role") && m.get("content").is_some()) =>
            {
                return Err(E::InvalidEntry)
            }
            "model_change" if !nonempty(v, "provider") || !nonempty(v, "modelId") => {
                return Err(E::InvalidEntry)
            }
            "thinking_level_change" if !nonempty(v, "thinkingLevel") => {
                return Err(E::InvalidEntry)
            }
            "compaction" | "branch_summary" if string(v, "summary").is_none() => {
                return Err(E::InvalidEntry)
            }
            "custom_message"
                if !nonempty(v, "customType")
                    || v.get("content").is_none()
                    || !v.get("display").is_some_and(Value::is_boolean) =>
            {
                return Err(E::InvalidEntry)
            }
            _ => {}
        }
        if ids.insert(id, entries.len()).is_some() {
            return Err(E::DuplicateEntry);
        }
        entries.push(Entry {
            value: v,
            id,
            parent,
            kind,
        });
    }
    // Iterative O(n) all-branch cycle check, including inactive branches
    // (not only the requested page). 0=new, 1=visiting, 2=finished.
    let mut colors = vec![0u8; entries.len()];
    for i in 0..entries.len() {
        let mut path = Vec::new();
        let mut cur = Some(i);
        while let Some(n) = cur {
            match colors[n] {
                1 => return Err(E::CyclicHistory),
                2 => break,
                _ => {
                    colors[n] = 1;
                    path.push(n);
                }
            }
            cur = entries[n].parent.and_then(|p| ids.get(p).copied());
        }
        for n in path {
            colors[n] = 2;
        }
    }
    Ok((entries, ids))
}
fn snapshot_entries(session_id: &str, entries: &[Value]) -> Result<String, HistoryError> {
    let mut hash = Sha256::new();
    hash.update(b"pi-independent-history-v1\0");
    let source =
        serde_json::to_vec(&(session_id, entries)).map_err(|_| HistoryError::InvalidWire)?;
    hash.update(source);
    Ok(format!("{:x}", hash.finalize()))
}
fn snapshot(req: &Request) -> Result<String, HistoryError> {
    snapshot_entries(&req.session_id, &req.entries)
}

fn project(req: &Request) -> Result<Page<'_>, HistoryError> {
    use HistoryError as E;
    let (entries, ids) = index(&req.entries)?;
    let snapshot_sha256 = snapshot(req)?;
    if let Some(expected) = &req.expected_snapshot_sha256 {
        if !digest(expected) {
            return Err(E::InvalidSelection);
        }
        if *expected != snapshot_sha256 {
            return Err(E::SnapshotChanged);
        }
    }
    if req.exclude_leaf
        && (req.expected_snapshot_sha256.is_none()
            || !matches!(req.selection, Selection::Leaf { .. }))
    {
        return Err(E::InvalidSelection);
    }
    let selected = match &req.selection {
        Selection::Latest {} => entries.len().checked_sub(1),
        Selection::Empty {} => None,
        Selection::Leaf { leaf_id } => {
            if !text_id(leaf_id) {
                return Err(E::InvalidSelection);
            }
            Some(*ids.get(leaf_id.as_str()).ok_or(E::LeafNotFound)?)
        }
    };
    let parent = |i: usize| entries[i].parent.and_then(|p| ids.get(p).copied());

    // Settings deliberately use the selected leaf, even if excludeLeaf.
    // Same branch-local precedence as existing TS getSessionSettings.
    let mut thinking_level = None;
    let mut model = None;
    let mut response_model = None;
    let mut cur = selected;
    while let Some(i) = cur {
        let e = &entries[i];
        if thinking_level.is_none() && e.kind == "thinking_level_change" {
            thinking_level = string(e.value, "thinkingLevel");
        }
        if model.is_none() && e.kind == "model_change" {
            model = Some(Model {
                provider: string(e.value, "provider").unwrap(),
                model_id: string(e.value, "modelId").unwrap(),
            });
        }
        if response_model.is_none() && e.kind == "message" && e.role() == Some("assistant") {
            let m = &e.value["message"];
            if let (Some(provider), Some(model_id)) = (string(m, "provider"), string(m, "model")) {
                response_model = Some(Model { provider, model_id });
            }
        }
        cur = parent(i);
    }

    let start = if req.exclude_leaf {
        selected.and_then(parent)
    } else {
        selected
    };
    let mut chain = Vec::new();
    let mut visible = 0;
    let raw_cap = 200.max(req.tail * 6);
    cur = start;
    while let Some(i) = cur {
        chain.push(i);
        if entries[i].visible() {
            visible += 1;
        }
        if visible >= req.tail || chain.len() >= raw_cap {
            break;
        }
        cur = parent(i);
    }
    // Do not append an incomplete leading-turn extension. TS only accepts
    // extra ancestors if it actually finds a turn anchor within 1500.
    if req.whole_turns {
        if let Some(&oldest) = chain.last() {
            if !entries[oldest].starts_turn() {
                let mut extension = Vec::new();
                cur = parent(oldest);
                while let Some(i) = cur {
                    if extension.len() >= MAX_TURN_EXTENSION {
                        break;
                    }
                    extension.push(i);
                    if entries[i].starts_turn() {
                        chain.extend(extension);
                        break;
                    }
                    cur = parent(i);
                }
            }
        }
    }
    let oldest = chain.last().copied();
    let has_more = oldest.and_then(parent).is_some();
    let gap_from = oldest.or(if req.exclude_leaf { selected } else { None });
    let ancestor_gap = gap_from.is_some_and(|i| entries[i].parent.is_some() && parent(i).is_none());
    chain.reverse();
    let raw_entries = chain.iter().map(|&i| entries[i].value).collect();
    let display_entry_ids = chain
        .iter()
        .filter_map(|&i| entries[i].display().then_some(entries[i].id))
        .collect();
    let oldest_entry_id = oldest.map(|i| entries[i].id);
    Ok(Page {
        schema_version: 1,
        kind: "session-history-page",
        session_id: &req.session_id,
        snapshot_sha256,
        selected_leaf_id: selected.map(|i| entries[i].id),
        oldest_entry_id,
        next_before: if has_more { oldest_entry_id } else { None },
        has_more,
        ancestor_gap,
        raw_entries,
        display_entry_ids,
        thinking_level: thinking_level.unwrap_or("off"),
        model: model.or(response_model),
        execution_authorized: false,
    })
}

fn reject(id: Option<&str>, code: HistoryError) -> String {
    serde_json::to_string(&Reply::Rejected {
        request_id: id,
        code,
    })
    .expect("small fixed rejection")
}
/// Exactly one bounded JSON request; errors are fixed codes, never raw input
/// text, exception details or partial history. No arbitrary file access.
pub fn handle(raw: &[u8]) -> String {
    use HistoryError as E;
    if raw.len() > MAX_INPUT_BYTES {
        return reject(None, E::InputTooLarge);
    }
    let Ok(Strict(value)) = serde_json::from_slice::<Strict>(raw) else {
        return reject(None, E::InvalidWire);
    };
    let Ok(req) = serde_json::from_value::<Request>(value) else {
        return reject(None, E::InvalidWire);
    };
    let id = Some(req.request_id.as_str()).filter(|s| {
        !s.is_empty()
            && s.len() <= 64
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    });
    if id.is_none()
        || req.schema_version != 1
        || req.kind != "session-history-page"
        || !text_id(&req.session_id)
        || !(1..=MAX_TAIL).contains(&req.tail)
    {
        return reject(id, E::InvalidWire);
    }
    match project(&req) {
        Ok(page) => match serde_json::to_string(&Reply::Reply {
            request_id: &req.request_id,
            page,
        }) {
            Ok(s) if s.len() <= MAX_OUTPUT_BYTES => s,
            _ => reject(id, E::OutputTooLarge),
        },
        Err(code) => reject(id, code),
    }
}
