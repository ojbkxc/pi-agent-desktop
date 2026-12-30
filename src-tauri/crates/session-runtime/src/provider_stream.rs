//! Narrow native OpenAI-compatible chat-completion SSE adapter. This module
//! owns no HTTP client, credentials, tools, execution authority or run state.
//! Output is one provider response step, never whole-agent settlement.
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::{collections::BTreeMap, io::Read};

pub const MAX_STREAM_BYTES: usize = 4 * 1024 * 1024;
const MAX_LINE_BYTES: usize = 64 * 1024;
const MAX_FRAME_BYTES: usize = 128 * 1024;
const MAX_CONTENT_BYTES: usize = 1024 * 1024;
const MAX_TOOL_BYTES: usize = 64 * 1024;
const MAX_BLOCKS: usize = 128;
const MAX_FRAMES: usize = 8192;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum StreamError {
    Limit,
    InvalidUtf8,
    InvalidSse,
    InvalidChunk,
    InvalidTool,
    UnsupportedResponse,
    Truncated,
    Transport,
    AfterFinish,
    CancelledLocally,
}
/// A provider finish reason is distinct from an agent workflow outcome.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FinishReason {
    Stop,
    Length,
    ToolUse,
    ContentFilter,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    pub input: u64,
    pub output: u64,
    /// Explicit observed cache tokens, not guessed cache-write/cost values.
    pub cache_read: Option<u64>,
}
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolCall {
    #[serde(rename = "type")]
    kind: &'static str,
    pub id: String,
    pub name: String,
    pub arguments: Map<String, Value>,
}
/// Incremental events intentionally match the application's
/// ClientAssistantMessageEvent data subset. No cumulative snapshots.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum Delta {
    Start,
    TextStart {
        content_index: usize,
    },
    TextDelta {
        content_index: usize,
        delta: String,
    },
    TextEnd {
        content_index: usize,
        content: String,
    },
    ThinkingStart {
        content_index: usize,
    },
    ThinkingDelta {
        content_index: usize,
        delta: String,
    },
    ThinkingEnd {
        content_index: usize,
        content: String,
    },
    ToolcallStart {
        content_index: usize,
        id: String,
        tool_name: String,
    },
    ToolcallDelta {
        content_index: usize,
        delta: String,
        id: String,
        tool_name: String,
    },
    ToolcallEnd {
        content_index: usize,
        tool_call: ToolCall,
    },
}
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum Content {
    Text {
        text: String,
    },
    Thinking {
        thinking: String,
    },
    #[serde(rename = "toolCall")]
    ToolCall {
        id: String,
        name: String,
        arguments: Map<String, Value>,
    },
    /// Incomplete tool fragments are display evidence only. They must not be
    /// interpreted as approved executable arguments or persisted as tool calls.
    #[serde(rename = "partialToolCall")]
    PartialToolCall {
        id: String,
        name: String,
        raw_arguments: String,
    },
}
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Step {
    pub response_id: Option<String>,
    pub response_model: Option<String>,
    pub content: Vec<Content>,
    pub usage: Option<Usage>,
    pub termination: Termination,
}
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Termination {
    /// Valid finish + [DONE] + clean end of supplied response body.
    ProviderFinish { reason: FinishReason },
    /// Provider returned a structured error frame. Raw provider errors are not
    /// logged or returned by this boundary (may contain secrets).
    ProviderError,
    /// No trustworthy final provider acknowledgement.
    Unknown { error: StreamError },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Chunk {
    id: String,
    model: String,
    object: String,
    choices: Vec<Choice>,
    #[serde(default)]
    usage: Option<WireUsage>,
    #[serde(default, rename = "created")]
    _created: Option<u64>,
    #[serde(default, rename = "system_fingerprint")]
    _fingerprint: Option<String>,
    #[serde(default, rename = "service_tier")]
    _service_tier: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Choice {
    index: u32,
    delta: WireDelta,
    finish_reason: Option<String>,
    #[serde(default, rename = "logprobs")]
    _logprobs: Option<()>,
}
#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct WireDelta {
    role: Option<String>,
    content: Option<String>,
    reasoning_content: Option<String>,
    tool_calls: Option<Vec<WireTool>>,
    // Known nullable field: non-empty refusal is currently unsupported.
    refusal: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WireTool {
    index: usize,
    id: Option<String>,
    #[serde(rename = "type")]
    kind: Option<String>,
    function: Option<WireFunction>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WireFunction {
    name: Option<String>,
    arguments: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WireUsage {
    prompt_tokens: u64,
    completion_tokens: u64,
    total_tokens: u64,
    prompt_tokens_details: Option<PromptDetails>,
    #[serde(rename = "completion_tokens_details")]
    _completion_tokens_details: Option<CompletionDetails>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PromptDetails {
    cached_tokens: Option<u64>,
    #[serde(rename = "audio_tokens")]
    _audio_tokens: Option<u64>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CompletionDetails {
    #[serde(rename = "reasoning_tokens")]
    _reasoning_tokens: Option<u64>,
    #[serde(rename = "audio_tokens")]
    _audio_tokens: Option<u64>,
    #[serde(rename = "accepted_prediction_tokens")]
    _accepted_prediction_tokens: Option<u64>,
    #[serde(rename = "rejected_prediction_tokens")]
    _rejected_prediction_tokens: Option<u64>,
}

enum Block {
    Text(String),
    Thinking(String),
    Tool {
        id: String,
        name: String,
        raw: String,
    },
}
/// Owned per-response decoder. On the first fault/cancel it permanently
/// stops accepting transport bytes; late data cannot turn unknown into success.
/// The owner must interrupt its own blocked I/O on cancellation.
pub struct ChatCompletionStream {
    line: Vec<u8>,
    data: String,
    has_data: bool,
    skip_lf: bool,
    bytes: usize,
    frames: usize,
    content_bytes: usize,
    blocks: Vec<Block>,
    tool_indices: BTreeMap<usize, usize>,
    response: Option<(String, String)>,
    finish: Option<FinishReason>,
    usage: Option<Usage>,
    done: bool,
    failure: Option<Termination>,
}
impl Default for ChatCompletionStream {
    fn default() -> Self {
        Self {
            line: Vec::new(),
            data: String::new(),
            has_data: false,
            skip_lf: false,
            bytes: 0,
            frames: 0,
            content_bytes: 0,
            blocks: Vec::new(),
            tool_indices: BTreeMap::new(),
            response: None,
            finish: None,
            usage: None,
            done: false,
            failure: None,
        }
    }
}
impl ChatCompletionStream {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn cancel(&mut self) {
        if self.failure.is_none() {
            self.failure = Some(Termination::Unknown {
                error: StreamError::CancelledLocally,
            });
        }
    }
    /// False means terminal failure; caller must stop reading promptly.
    pub fn push(&mut self, bytes: &[u8], emit: &mut impl FnMut(Delta)) -> bool {
        self.push_checked(bytes, emit, &mut || Ok(()))
    }
    /// Cooperative checkpoint inside buffered data, not only between reads.
    /// A synchronous callback already in flight cannot be interrupted. Its
    /// return is an exact boundary before another field/delta is processed.
    pub(crate) fn push_checked(
        &mut self,
        bytes: &[u8],
        emit: &mut impl FnMut(Delta),
        check: &mut impl FnMut() -> Result<(), StreamError>,
    ) -> bool {
        if self.failure.is_some() {
            return false;
        }
        for (i, &byte) in bytes.iter().enumerate() {
            // Bounded checkpoint even for long lines/heartbeats without deltas.
            if i % 1024 == 0 {
                if let Err(error) = check() {
                    self.fail(error);
                    return false;
                }
            }
            self.bytes += 1;
            if self.bytes > MAX_STREAM_BYTES {
                self.fail(StreamError::Limit);
                return false;
            }
            if self.skip_lf {
                self.skip_lf = false;
                if byte == b'\n' {
                    continue;
                }
            }
            if matches!(byte, b'\n' | b'\r') {
                self.skip_lf = byte == b'\r';
                let line = std::mem::take(&mut self.line);
                let result = check().and_then(|()| {
                    let mut checked_emit = |event| {
                        // Stop before the next callback if cancellation was
                        // observed, and stop immediately when it returns.
                        check()?;
                        emit(event);
                        check()
                    };
                    std::str::from_utf8(&line)
                        .map_err(|_| StreamError::InvalidUtf8)
                        .and_then(|line| self.line(line, &mut checked_emit))
                });
                // Reuse line allocation instead of allocating per SSE field.
                self.line = line;
                self.line.clear();
                if let Err(error) = result {
                    self.fail(error);
                }
                if self.failure.is_some() {
                    return false;
                }
            } else {
                if self.line.len() == MAX_LINE_BYTES {
                    self.fail(StreamError::Limit);
                    return false;
                }
                self.line.push(byte);
            }
        }
        if let Err(error) = check() {
            self.fail(error);
            return false;
        }
        true
    }
    /// Report a transport read failure, even after a [DONE] marker.
    pub fn transport_failed(&mut self) {
        self.fail(StreamError::Transport);
    }
    fn fail(&mut self, error: StreamError) {
        if self.failure.is_none() {
            self.failure = Some(Termination::Unknown { error });
        }
    }
    fn line(
        &mut self,
        line: &str,
        emit: &mut impl FnMut(Delta) -> Result<(), StreamError>,
    ) -> Result<(), StreamError> {
        if line.is_empty() {
            if self.has_data {
                self.has_data = false;
                self.frames += 1;
                if self.frames > MAX_FRAMES {
                    return Err(StreamError::Limit);
                }
                let data = std::mem::take(&mut self.data);
                let result = self.frame(&data, emit);
                self.data = data;
                self.data.clear();
                return result;
            }
        } else if !line.starts_with(':') {
            let (name, value) = line.split_once(':').unwrap_or((line, ""));
            let value = value.strip_prefix(' ').unwrap_or(value);
            // A narrow data-only SSE contract, not EventSource reconnection.
            // No id/retry/named events since those need a separate adapter.
            if name != "data" {
                return Err(StreamError::InvalidSse);
            }
            let separator = usize::from(self.has_data);
            if self.data.len() + separator + value.len() > MAX_FRAME_BYTES {
                return Err(StreamError::Limit);
            }
            if self.has_data {
                self.data.push('\n');
            }
            self.data.push_str(value);
            self.has_data = true;
        }
        Ok(())
    }
    fn frame(
        &mut self,
        data: &str,
        emit: &mut impl FnMut(Delta) -> Result<(), StreamError>,
    ) -> Result<(), StreamError> {
        if self.done {
            return Err(StreamError::AfterFinish);
        }
        if data == "[DONE]" {
            if self.finish.is_none() {
                return Err(StreamError::Truncated);
            }
            self.done = true;
            return Ok(());
        }
        let value = strict_json(data).map_err(|_| StreamError::InvalidChunk)?;
        if let Some(object) = value.as_object() {
            if object.len() == 1 && object.get("error").is_some_and(Value::is_object) {
                self.failure = Some(Termination::ProviderError);
                return Ok(());
            }
        }
        let chunk: Chunk = serde_json::from_value(value).map_err(|_| StreamError::InvalidChunk)?;
        if chunk.object != "chat.completion.chunk"
            || !valid_label(&chunk.id)
            || !valid_label(&chunk.model)
        {
            return Err(StreamError::InvalidChunk);
        }
        if self
            .response
            .as_ref()
            .is_some_and(|(id, model)| *id != chunk.id || *model != chunk.model)
        {
            return Err(StreamError::InvalidChunk);
        }
        if self.response.is_none() {
            self.response = Some((chunk.id, chunk.model));
            emit(Delta::Start)?;
        }
        let has_usage = chunk.usage.is_some();
        if let Some(usage) = chunk.usage {
            if self.usage.is_some()
                || usage.prompt_tokens.checked_add(usage.completion_tokens)
                    != Some(usage.total_tokens)
                || usage.total_tokens > MAX_SAFE_INTEGER
            {
                return Err(StreamError::InvalidChunk);
            }
            let cache_read = usage
                .prompt_tokens_details
                .and_then(|details| details.cached_tokens);
            if cache_read.is_some_and(|count| count > usage.prompt_tokens) {
                return Err(StreamError::InvalidChunk);
            }
            self.usage = Some(Usage {
                input: usage.prompt_tokens,
                output: usage.completion_tokens,
                cache_read,
            });
        }
        // Optional usage trailer only after a finish marker.
        if chunk.choices.is_empty() {
            return if self.finish.is_some() && has_usage {
                Ok(())
            } else {
                Err(StreamError::InvalidChunk)
            };
        }
        if self.finish.is_some() {
            return Err(StreamError::AfterFinish);
        }
        if chunk.choices.len() != 1 {
            return Err(StreamError::UnsupportedResponse);
        }
        let choice = chunk.choices.into_iter().next().unwrap();
        if choice.index != 0
            || choice
                .delta
                .role
                .as_deref()
                .is_some_and(|role| role != "assistant")
            || choice
                .delta
                .refusal
                .as_ref()
                .is_some_and(|text| !text.is_empty())
        {
            return Err(StreamError::UnsupportedResponse);
        }
        if let Some(text) = choice.delta.reasoning_content.filter(|v| !v.is_empty()) {
            self.text(true, text, emit)?;
        }
        if let Some(text) = choice.delta.content.filter(|v| !v.is_empty()) {
            self.text(false, text, emit)?;
        }
        for tool in choice.delta.tool_calls.unwrap_or_default() {
            self.tool(tool, emit)?;
        }
        if let Some(reason) = choice.finish_reason {
            self.finish = Some(match reason.as_str() {
                "stop" => FinishReason::Stop,
                "length" => FinishReason::Length,
                "tool_calls" => FinishReason::ToolUse,
                "content_filter" => FinishReason::ContentFilter,
                _ => return Err(StreamError::UnsupportedResponse),
            });
        }
        Ok(())
    }
    fn charge(&mut self, len: usize) -> Result<(), StreamError> {
        if self.content_bytes + len > MAX_CONTENT_BYTES {
            return Err(StreamError::Limit);
        }
        self.content_bytes += len;
        Ok(())
    }
    fn text(
        &mut self,
        thinking: bool,
        value: String,
        emit: &mut impl FnMut(Delta) -> Result<(), StreamError>,
    ) -> Result<(), StreamError> {
        self.charge(value.len())?;
        let existing = matches!(
            (thinking, self.blocks.last()),
            (true, Some(Block::Thinking(_))) | (false, Some(Block::Text(_)))
        );
        if !existing {
            if self.blocks.len() >= MAX_BLOCKS {
                return Err(StreamError::Limit);
            }
            let content_index = self.blocks.len();
            if thinking {
                self.blocks.push(Block::Thinking(String::new()));
                emit(Delta::ThinkingStart { content_index })?;
            } else {
                self.blocks.push(Block::Text(String::new()));
                emit(Delta::TextStart { content_index })?;
            }
        }
        let content_index = self.blocks.len() - 1;
        match &mut self.blocks[content_index] {
            Block::Text(text) => {
                text.push_str(&value);
                emit(Delta::TextDelta {
                    content_index,
                    delta: value,
                })?;
            }
            Block::Thinking(text) => {
                text.push_str(&value);
                emit(Delta::ThinkingDelta {
                    content_index,
                    delta: value,
                })?;
            }
            _ => unreachable!(),
        }
        Ok(())
    }
    fn tool(
        &mut self,
        wire: WireTool,
        emit: &mut impl FnMut(Delta) -> Result<(), StreamError>,
    ) -> Result<(), StreamError> {
        if wire.kind.as_deref().is_some_and(|kind| kind != "function") {
            return Err(StreamError::UnsupportedResponse);
        }
        let function = wire.function.ok_or(StreamError::InvalidTool)?;
        let content_index = match self.tool_indices.get(&wire.index) {
            Some(index) => *index,
            None => {
                if wire.kind.as_deref() != Some("function")
                    || wire.index != self.tool_indices.len()
                    || self.blocks.len() >= MAX_BLOCKS
                {
                    return Err(StreamError::InvalidTool);
                }
                let id = wire
                    .id
                    .clone()
                    .filter(|s| valid_label(s))
                    .ok_or(StreamError::InvalidTool)?;
                let name = function
                    .name
                    .clone()
                    .filter(|s| valid_label(s))
                    .ok_or(StreamError::InvalidTool)?;
                if self
                    .blocks
                    .iter()
                    .any(|block| matches!(block, Block::Tool { id: other, .. } if *other == id))
                {
                    return Err(StreamError::InvalidTool);
                }
                let index = self.blocks.len();
                self.blocks.push(Block::Tool {
                    id: id.clone(),
                    name: name.clone(),
                    raw: String::new(),
                });
                self.tool_indices.insert(wire.index, index);
                emit(Delta::ToolcallStart {
                    content_index: index,
                    id,
                    tool_name: name,
                })?;
                index
            }
        };
        let delta = function.arguments.unwrap_or_default();
        self.charge(delta.len())?;
        let Block::Tool { id, name, raw } = &mut self.blocks[content_index] else {
            unreachable!()
        };
        if wire.id.as_ref().is_some_and(|v| v != id)
            || function.name.as_ref().is_some_and(|v| v != name)
        {
            return Err(StreamError::InvalidTool);
        }
        if raw.len() + delta.len() > MAX_TOOL_BYTES {
            return Err(StreamError::Limit);
        }
        if !delta.is_empty() {
            raw.push_str(&delta);
            emit(Delta::ToolcallDelta {
                content_index,
                delta,
                id: id.clone(),
                tool_name: name.clone(),
            })?;
        }
        Ok(())
    }
    /// Finalize only at a clean body EOF. No tool-call end is emitted unless
    /// every call is valid and an explicit tool_calls finish and [DONE] agree.
    pub fn finish_clean_eof(self, emit: &mut impl FnMut(Delta)) -> Step {
        self.finish_clean_eof_checked(emit, &mut || Ok(()))
    }
    pub(crate) fn finish_clean_eof_checked(
        mut self,
        emit: &mut impl FnMut(Delta),
        check: &mut impl FnMut() -> Result<(), StreamError>,
    ) -> Step {
        if self.failure.is_none() {
            if let Err(error) = check() {
                self.fail(error);
            }
        }
        if self.failure.is_none() && (!self.done || !self.line.is_empty() || self.has_data) {
            self.fail(StreamError::Truncated);
        }
        let reason = self.finish.unwrap_or(FinishReason::Length);
        let mut parsed = BTreeMap::new();
        if self.failure.is_none() {
            if reason == FinishReason::ToolUse {
                if self.tool_indices.is_empty() {
                    self.fail(StreamError::InvalidTool);
                }
                for (i, block) in self.blocks.iter().enumerate() {
                    if self.failure.is_some() {
                        break;
                    }
                    if let Err(error) = check() {
                        self.failure = Some(Termination::Unknown { error });
                        break;
                    }
                    if let Block::Tool { raw, .. } = block {
                        match strict_json(raw) {
                            Ok(Value::Object(args)) => {
                                parsed.insert(i, args);
                            }
                            _ => {
                                self.failure = Some(Termination::Unknown {
                                    error: StreamError::InvalidTool,
                                });
                                break;
                            }
                        }
                    }
                }
            } else if reason == FinishReason::Stop {
                if self.blocks.is_empty() {
                    self.fail(StreamError::InvalidChunk);
                } else if !self.tool_indices.is_empty() {
                    self.fail(StreamError::InvalidTool);
                }
            }
        }
        // This is the terminal evidence linearization point. Once clean
        // EOF and all validation have passed, end callbacks reflect a genuine
        // provider finish rather than being additional transport reads.
        if self.failure.is_none() {
            if let Err(error) = check() {
                self.fail(error);
            }
        }
        let termination = self
            .failure
            .unwrap_or(Termination::ProviderFinish { reason });
        let complete = matches!(termination, Termination::ProviderFinish { .. });
        let content = self
            .blocks
            .into_iter()
            .enumerate()
            .map(|(content_index, block)| match block {
                Block::Text(text) => {
                    if complete {
                        emit(Delta::TextEnd {
                            content_index,
                            content: text.clone(),
                        });
                    }
                    Content::Text { text }
                }
                Block::Thinking(thinking) => {
                    if complete {
                        emit(Delta::ThinkingEnd {
                            content_index,
                            content: thinking.clone(),
                        });
                    }
                    Content::Thinking { thinking }
                }
                Block::Tool { id, name, raw } => {
                    if let Some(arguments) = parsed.remove(&content_index).filter(|_| complete) {
                        emit(Delta::ToolcallEnd {
                            content_index,
                            tool_call: ToolCall {
                                kind: "toolCall",
                                id: id.clone(),
                                name: name.clone(),
                                arguments: arguments.clone(),
                            },
                        });
                        Content::ToolCall {
                            id,
                            name,
                            arguments,
                        }
                    } else {
                        Content::PartialToolCall {
                            id,
                            name,
                            raw_arguments: raw,
                        }
                    }
                }
            })
            .collect();
        let (response_id, response_model) = self
            .response
            .map(|(id, model)| (Some(id), Some(model)))
            .unwrap_or_default();
        Step {
            response_id,
            response_model,
            content,
            usage: self.usage,
            termination,
        }
    }
}
fn valid_label(value: &str) -> bool {
    !value.is_empty() && value.len() <= 256 && !value.chars().any(char::is_control)
}

/// Stream from a caller-owned body and synchronously publish deltas with
/// backpressure. Cancellation is local unknown, not confirmed remote stop.
/// A blocking reader needs its own cancellation/deadline mechanism.
pub fn decode_chat_completion(
    mut reader: impl Read,
    mut cancelled: impl FnMut() -> bool,
    mut emit: impl FnMut(Delta),
) -> Step {
    let mut decoder = ChatCompletionStream::new();
    let mut buffer = [0; 8192];
    loop {
        if cancelled() {
            decoder.cancel();
            break;
        }
        match reader.read(&mut buffer) {
            Ok(n) => {
                if cancelled() {
                    decoder.cancel();
                    break;
                }
                if n == 0
                    || !decoder.push_checked(&buffer[..n], &mut emit, &mut || {
                        if cancelled() {
                            Err(StreamError::CancelledLocally)
                        } else {
                            Ok(())
                        }
                    })
                {
                    break;
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => {
                decoder.transport_failed();
                break;
            }
        }
    }
    decoder.finish_clean_eof_checked(&mut emit, &mut || {
        if cancelled() {
            Err(StreamError::CancelledLocally)
        } else {
            Ok(())
        }
    })
}

use serde::{
    de::{self, MapAccess, SeqAccess, Visitor},
    Deserializer,
};
use serde_json::Number;
use std::fmt;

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

fn strict_json(text: &str) -> Result<Value, serde_json::Error> {
    serde_json::from_str::<Strict>(text).map(|strict| strict.0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn frame(delta: Value, reason: Option<&str>) -> String {
        format!(
            "data: {}\r\n\r\n",
            json!({
                "id":"fixture-response","model":"fixture-model","object":"chat.completion.chunk",
                "choices":[{"index":0,"delta":delta,"finish_reason":reason}],"usage":null
            })
        )
    }
    const DONE: &str = "data: [DONE]\r\n\r\n";
    fn usage() -> String {
        format!(
            "data: {}\r\n\r\n",
            json!({
                "id":"fixture-response","model":"fixture-model","object":"chat.completion.chunk",
                "choices":[],"usage":{"prompt_tokens":9,"completion_tokens":3,"total_tokens":12,
                "prompt_tokens_details":{"cached_tokens":2},"completion_tokens_details":{"reasoning_tokens":1}}
            })
        )
    }
    fn text_stream() -> String {
        [
            ": heartbeat\r\n\r\n".to_string(),
            frame(json!({"role":"assistant","reasoning_content":"思考"}), None),
            frame(json!({"reasoning_content":"。"}), None),
            frame(json!({"content":"您好 🌍"}), None),
            frame(json!({"content":"!"}), Some("stop")),
            usage(),
            DONE.to_string(),
        ]
        .concat()
    }
    fn decode(bytes: &[u8], stride: usize) -> (Step, Vec<Delta>) {
        let mut decoder = ChatCompletionStream::new();
        let mut events = Vec::new();
        for part in bytes.chunks(stride) {
            if !decoder.push(part, &mut |event| events.push(event)) {
                break;
            }
        }
        let step = decoder.finish_clean_eof(&mut |event| events.push(event));
        (step, events)
    }
    #[test]
    fn actual_sse_utf8_and_crlf_at_every_split_boundary() {
        let stream = text_stream();
        let expected = decode(stream.as_bytes(), stream.len());
        for stride in 1..=stream.len() {
            assert_eq!(decode(stream.as_bytes(), stride), expected);
        }
        assert_eq!(
            expected.0.termination,
            Termination::ProviderFinish {
                reason: FinishReason::Stop
            }
        );
        assert_eq!(
            expected.0.usage,
            Some(Usage {
                input: 9,
                output: 3,
                cache_read: Some(2)
            })
        );
        assert_eq!(
            expected.0.content,
            vec![
                Content::Thinking {
                    thinking: "思考。".into()
                },
                Content::Text {
                    text: "您好 🌍!".into()
                }
            ]
        );
        assert_eq!(expected.1.first(), Some(&Delta::Start));
        assert_eq!(
            expected.1.last(),
            Some(&Delta::TextEnd {
                content_index: 1,
                content: "您好 🌍!".into()
            })
        );
        let actual =
            decode_chat_completion(std::io::Cursor::new(stream.as_bytes()), || false, |_| {});
        assert_eq!(actual, expected.0);
    }
    fn tools(bad: bool, reason: &str) -> String {
        [frame(json!({"tool_calls":[
            {"index":0,"id":"fixture-call-0","type":"function","function":{"name":"read","arguments":"{\"file\":"}},
            {"index":1,"id":"fixture-call-1","type":"function","function":{"name":"search","arguments":"{\"q\":"}}
        ]}),None),
        frame(json!({"tool_calls":[
            {"index":1,"function":{"arguments":if bad {"\"x\",\"q\":\"y\"}"} else {"\"x\"}"} }},
            {"index":0,"function":{"arguments":"\"测试\"}"}}
        ]}),Some(reason)),DONE.to_string()].concat()
    }
    #[test]
    fn interleaved_tools_atomic_finalization_and_app_delta_shape() {
        let (step, events) = decode(tools(false, "tool_calls").as_bytes(), 1);
        assert_eq!(
            step.termination,
            Termination::ProviderFinish {
                reason: FinishReason::ToolUse
            }
        );
        let ends: Vec<_> = events
            .iter()
            .filter(|e| matches!(e, Delta::ToolcallEnd { .. }))
            .collect();
        assert_eq!(ends.len(), 2);
        assert_eq!(
            serde_json::to_value(ends[0]).unwrap(),
            json!({
                "type":"toolcall_end","contentIndex":0,"toolCall":{"type":"toolCall","id":"fixture-call-0","name":"read","arguments":{"file":"测试"}}
            })
        );
        for (stream, expected) in [
            (
                tools(true, "tool_calls"),
                Termination::Unknown {
                    error: StreamError::InvalidTool,
                },
            ),
            (
                tools(false, "stop"),
                Termination::Unknown {
                    error: StreamError::InvalidTool,
                },
            ),
            (
                tools(false, "length"),
                Termination::ProviderFinish {
                    reason: FinishReason::Length,
                },
            ),
            (
                tools(false, "content_filter"),
                Termination::ProviderFinish {
                    reason: FinishReason::ContentFilter,
                },
            ),
        ] {
            let (step, events) = decode(stream.as_bytes(), 7);
            assert_eq!(step.termination, expected);
            assert!(!events
                .iter()
                .any(|e| matches!(e, Delta::ToolcallEnd { .. })));
            assert!(step
                .content
                .iter()
                .all(|c| matches!(c, Content::PartialToolCall { .. })));
        }
    }
    #[test]
    fn synchronous_reader_stops_within_buffered_frame_when_callback_cancels() {
        use std::cell::Cell;
        let stopped = Cell::new(false);
        let mut events = Vec::new();
        let bytes = format!(
            "{}data: [DONE]\n\n",
            frame(
                json!({
                    "reasoning_content":"visible",
                    "content":"must not arrive",
                    "tool_calls":[{"index":0,"id":"fixture-tool","type":"function","function":{"name":"fixture","arguments":"{}"}}]
                }),
                Some("tool_calls")
            )
        );
        let step = decode_chat_completion(
            bytes.as_bytes(),
            || stopped.get(),
            |event| {
                if matches!(event, Delta::ThinkingDelta { .. }) {
                    stopped.set(true);
                }
                events.push(event);
            },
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
        assert_eq!(
            step.termination,
            Termination::Unknown {
                error: StreamError::CancelledLocally
            }
        );
        assert_eq!(
            step.content,
            vec![Content::Thinking {
                thinking: "visible".into()
            }]
        );
    }
    #[test]
    fn long_buffer_without_events_checks_local_control_and_never_resumes() {
        let mut decoder = ChatCompletionStream::new();
        let mut bytes = vec![b':'];
        bytes.extend(std::iter::repeat_n(b'a', 4096));
        let mut polls = 0;
        let mut stopped = || {
            polls += 1;
            if polls >= 3 {
                Err(StreamError::CancelledLocally)
            } else {
                Ok(())
            }
        };
        assert!(!decoder.push_checked(&bytes, &mut |_| panic!("no event"), &mut stopped));
        assert_eq!(polls, 3);
        assert!(!decoder.push(b"data: [DONE]\n\n", &mut |_| panic!("late event")));
        assert_eq!(
            decoder
                .finish_clean_eof(&mut |_| panic!("no end"))
                .termination,
            Termination::Unknown {
                error: StreamError::CancelledLocally
            }
        );
    }
    #[test]
    fn eof_cancel_or_transport_error_never_settles_a_provider_step() {
        let text = frame(json!({"content":"visible partial"}), Some("stop"));
        for stream in [
            text.clone(),
            format!("{text}data: [DONE]\r\n"),
            format!("{text}{DONE}data: trailing"),
        ] {
            let (step, events) = decode(stream.as_bytes(), 5);
            assert_eq!(
                step.termination,
                Termination::Unknown {
                    error: StreamError::Truncated
                }
            );
            assert!(!events
                .iter()
                .any(|event| matches!(event, Delta::TextEnd { .. })));
            assert_eq!(
                step.content,
                vec![Content::Text {
                    text: "visible partial".into()
                }]
            );
        }
        let mut decoder = ChatCompletionStream::new();
        assert!(decoder.push(format!("{text}{DONE}").as_bytes(), &mut |_| {}));
        decoder.cancel();
        assert!(!decoder.push(b": late\n\n", &mut |_| panic!("late delta")));
        assert_eq!(
            decoder
                .finish_clean_eof(&mut |_| panic!("cancel cannot end"))
                .termination,
            Termination::Unknown {
                error: StreamError::CancelledLocally
            }
        );
        struct Broken {
            first: Option<Vec<u8>>,
        }
        impl Read for Broken {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                if let Some(bytes) = self.first.take() {
                    buf[..bytes.len()].copy_from_slice(&bytes);
                    Ok(bytes.len())
                } else {
                    Err(std::io::Error::other("fixture socket error"))
                }
            }
        }
        let step = decode_chat_completion(
            Broken {
                first: Some(text.into_bytes()),
            },
            || false,
            |_| {},
        );
        assert_eq!(
            step.termination,
            Termination::Unknown {
                error: StreamError::Transport
            }
        );
    }
    #[test]
    fn rejects_duplicate_fields_identity_changes_unknown_payload_and_late_frames() {
        let text = frame(json!({"content":"ok"}), Some("stop"));
        let duplicate = text.replace("\"index\":0", "\"index\":0,\"index\":0");
        let different =
            frame(json!({"content":"second"}), Some("stop")).replace("fixture-response", "other");
        let cases=[
            (duplicate,StreamError::InvalidChunk),
            (format!("{}{}",frame(json!({"content":"first"}),None),different),StreamError::InvalidChunk),
            (frame(json!({"audio":{"data":"x"}}),None),StreamError::InvalidChunk),
            (format!("{text}{DONE}{text}"),StreamError::AfterFinish),
            (DONE.to_string(),StreamError::Truncated),
            (format!("{text}{}{}{DONE}",usage(),usage()),StreamError::InvalidChunk),
            (format!("{text}{}{}",usage(),"data: {\"id\":\"fixture-response\",\"model\":\"fixture-model\",\"object\":\"chat.completion.chunk\",\"choices\":[]}\n\n"),StreamError::InvalidChunk),
            (format!("{}{}",frame(json!({"role":"assistant"}),Some("stop")),DONE),StreamError::InvalidChunk),
        ];
        for (stream, error) in cases {
            let (step, _) = decode(stream.as_bytes(), 2);
            assert_eq!(step.termination, Termination::Unknown { error }, "{stream}");
        }
        let (step, _) = decode(b"data: {\"error\":{\"message\":\"secret fixture\"}}\n\n", 1);
        assert_eq!(step.termination, Termination::ProviderError);
        assert!(!serde_json::to_string(&step).unwrap().contains("secret"));
    }
    #[test]
    fn bounded_lines_frames_total_and_invalid_utf8() {
        assert_eq!(
            decode(b"data: \xff\n\n", 1).0.termination,
            Termination::Unknown {
                error: StreamError::InvalidUtf8
            }
        );
        assert_eq!(
            decode(b"event: unsupported\n\n", 1).0.termination,
            Termination::Unknown {
                error: StreamError::InvalidSse
            }
        );
        let huge = vec![b'x'; MAX_LINE_BYTES + 1];
        assert_eq!(
            decode(&huge, 8192).0.termination,
            Termination::Unknown {
                error: StreamError::Limit
            }
        );
        let comment = ": ".to_owned() + &"x".repeat(4096) + "\n";
        let huge = comment.repeat(MAX_STREAM_BYTES / comment.len() + 1);
        assert_eq!(
            decode(huge.as_bytes(), 8192).0.termination,
            Termination::Unknown {
                error: StreamError::Limit
            }
        );
        let line = "data: ".to_owned() + &"x".repeat(MAX_LINE_BYTES - 10) + "\n";
        assert_eq!(
            decode(line.repeat(3).as_bytes(), 8192).0.termination,
            Termination::Unknown {
                error: StreamError::Limit
            }
        );
        let multiline = frame(json!({"content":"x"}), Some("stop"))
            .replace(",\"model\"", ",\n data: \"model\"");
        // leading space before field name isn't accepted, but genuine multiline
        // SSE data concatenation preserves the JSON whitespace.
        let multiline = multiline.replace("\n data:", "\ndata:");
        assert_eq!(
            decode(format!("{multiline}{DONE}").as_bytes(), 3)
                .0
                .termination,
            Termination::ProviderFinish {
                reason: FinishReason::Stop
            }
        );
    }
}
