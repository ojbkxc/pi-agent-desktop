//! Original LSP JSON-RPC 2.0 single-envelope classifier.
//! https://www.jsonrpc.org/specification
//! https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/
//! No dispatch, side effects, response generation or raw-content diagnostics.
use crate::MAX_BODY_BYTES;
use serde::de::{self, MapAccess, Visitor};
use serde::{Deserialize, Deserializer};
use serde_json::value::RawValue;
use std::{collections::BTreeMap, fmt};

// Local admission policy, not protocol-mandated limits.
const MAX_FIELDS: usize = 8;
const MAX_KEY_BYTES: usize = 64;
const MAX_METHOD_TOKEN_BYTES: usize = 4096;
const MAX_ID_TOKEN_BYTES: usize = 4096;
const MAX_ERROR_MESSAGE_TOKEN_BYTES: usize = 16 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ParseError {
    TooLarge,
    InvalidObject,
    UnknownField,
    InvalidVersion,
    InvalidShape,
    InvalidMethod,
    InvalidId,
    InvalidParams,
    InvalidError,
}

/// Exact type is part of identity: Number(1) never equals String("1").
/// LSP integers are signed 32-bit. Null is not a matchable ID.
#[derive(Clone, PartialEq, Eq, Hash)]
pub enum Id {
    Number(i32),
    String(String),
}

pub struct RpcError<'a> {
    pub code: i32,
    pub message: String,
    pub data: Option<&'a RawValue>,
}
pub enum Outcome<'a> {
    Success(&'a RawValue),
    Failure(RpcError<'a>),
}
pub enum Message<'a> {
    Request {
        id: Id,
        method: String,
        params: Option<&'a RawValue>,
    },
    Notification {
        method: String,
        params: Option<&'a RawValue>,
    },
    Response {
        id: Id,
        outcome: Outcome<'a>,
    },
    /// Protocol error for which the peer has no recognizable ID. Never match a pending call.
    UncorrelatedError(RpcError<'a>),
}

// Borrow validated JSON subtrees rather than allocating an arbitrarily broad Value tree.
// Decoded keys are compared for duplicates (including escaped-equivalent keys).
// Reject all unknown envelope/error-object fields in this initial private LSP profile.
struct RawObject<'a>(BTreeMap<String, &'a RawValue>);
impl<'de> Deserialize<'de> for RawObject<'de> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct ObjectVisitor;
        impl<'de> Visitor<'de> for ObjectVisitor {
            type Value = RawObject<'de>;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("one bounded object")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut fields = BTreeMap::new();
                while let Some(key) = map.next_key::<String>()? {
                    if key.len() > MAX_KEY_BYTES
                        || fields.len() >= MAX_FIELDS
                        || fields.contains_key(&key)
                    {
                        return Err(de::Error::custom("invalid object fields"));
                    }
                    let value = map.next_value::<&'de RawValue>()?;
                    fields.insert(key, value);
                }
                Ok(RawObject(fields))
            }
        }
        deserializer.deserialize_map(ObjectVisitor)
    }
}
impl<'a> RawObject<'a> {
    fn field(&self, name: &str) -> Option<&'a RawValue> {
        self.0.get(name).copied()
    }
    fn allows(&self, allowed: &[&str]) -> bool {
        self.0.keys().all(|key| allowed.contains(&key.as_str()))
    }
}

fn read_string(raw: &RawValue, max_token: usize, error: ParseError) -> Result<String, ParseError> {
    if raw.get().len() > max_token {
        return Err(error);
    }
    serde_json::from_str::<String>(raw.get()).map_err(|_| error)
}
fn read_id(raw: &RawValue) -> Result<Id, ParseError> {
    let token = raw.get();
    if token.len() > MAX_ID_TOKEN_BYTES {
        return Err(ParseError::InvalidId);
    }
    if token.starts_with('"') {
        return read_string(raw, MAX_ID_TOKEN_BYTES, ParseError::InvalidId).map(Id::String);
    }
    // No floating, exponential, bool, null, object or array identities.
    serde_json::from_str::<i32>(token)
        .map(Id::Number)
        .map_err(|_| ParseError::InvalidId)
}
fn read_error(raw: &RawValue) -> Result<RpcError<'_>, ParseError> {
    let fields: RawObject<'_> =
        serde_json::from_str(raw.get()).map_err(|_| ParseError::InvalidError)?;
    if !fields.allows(&["code", "message", "data"]) {
        return Err(ParseError::InvalidError);
    }
    let code = fields.field("code").ok_or(ParseError::InvalidError)?;
    let code = serde_json::from_str::<i32>(code.get()).map_err(|_| ParseError::InvalidError)?;
    let message = read_string(
        fields.field("message").ok_or(ParseError::InvalidError)?,
        MAX_ERROR_MESSAGE_TOKEN_BYTES,
        ParseError::InvalidError,
    )?;
    Ok(RpcError {
        code,
        message,
        data: fields.field("data"),
    })
}

/// Classifies exactly one JSON object from one complete UTF-8 frame. Returned raw
/// payloads borrow the body; validate method-specific schema before any future dispatch.
/// Any notification, including an unknown method, has no response ID or response action.
/// A null-ID error is distinct from a correlated response; null-ID requests/results fail.
/// A correlated success with an explicit result:null is valid.
pub fn parse(body: &str) -> Result<Message<'_>, ParseError> {
    if body.len() > MAX_BODY_BYTES {
        return Err(ParseError::TooLarge);
    }
    let fields: RawObject<'_> =
        serde_json::from_str(body).map_err(|_| ParseError::InvalidObject)?;
    if !fields.allows(&["jsonrpc", "method", "id", "params", "result", "error"]) {
        return Err(ParseError::UnknownField);
    }
    let version = read_string(
        fields.field("jsonrpc").ok_or(ParseError::InvalidVersion)?,
        32,
        ParseError::InvalidVersion,
    )?;
    if version != "2.0" {
        return Err(ParseError::InvalidVersion);
    }
    let id = fields.field("id");
    let params = fields.field("params");
    let result = fields.field("result");
    let error = fields.field("error");
    if let Some(method) = fields.field("method") {
        if result.is_some() || error.is_some() {
            return Err(ParseError::InvalidShape);
        }
        let method = read_string(method, MAX_METHOD_TOKEN_BYTES, ParseError::InvalidMethod)?;
        if method.is_empty() {
            return Err(ParseError::InvalidMethod);
        }
        if params.is_some_and(|value| {
            !matches!(value.get().as_bytes().first().copied(), Some(b'{' | b'['))
        }) {
            return Err(ParseError::InvalidParams);
        }
        return match id {
            Some(raw) => Ok(Message::Request {
                id: read_id(raw)?,
                method,
                params,
            }),
            None => Ok(Message::Notification { method, params }),
        };
    }
    if params.is_some() || result.is_some() == error.is_some() {
        return Err(ParseError::InvalidShape);
    }
    let id = id.ok_or(ParseError::InvalidShape)?;
    if let Some(error) = error {
        let error = read_error(error)?;
        if id.get() == "null" {
            return Ok(Message::UncorrelatedError(error));
        }
        return Ok(Message::Response {
            id: read_id(id)?,
            outcome: Outcome::Failure(error),
        });
    }
    Ok(Message::Response {
        id: read_id(id)?,
        outcome: Outcome::Success(result.ok_or(ParseError::InvalidShape)?),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn rejected(text: &str, expected: ParseError) {
        assert!(
            matches!(parse(text), Err(error) if error == expected),
            "expected fixed rejection class {expected:?}"
        );
    }
    #[test]
    fn requests_notifications_and_exact_ids() {
        match parse(r#"{"jsonrpc":"2.0","method":"initialize","id":1,"params":{"x":true}}"#)
            .unwrap()
        {
            Message::Request { id, method, params } => {
                assert!(id == Id::Number(1));
                assert!(id != Id::String("1".into()));
                assert_eq!(method, "initialize");
                assert_eq!(params.unwrap().get(), r#"{"x":true}"#);
            }
            _ => panic!("not a request"),
        }
        assert!(
            matches!(parse(r#"{"jsonrpc":"2.0","method":"textDocument/hover","id":"1","params": [1,2]}"#).unwrap(), Message::Request { id: Id::String(id), .. } if id == "1")
        );
        assert!(matches!(
            parse(r#"{"jsonrpc":"2.0","method":"$/unrecognized-future-notification"}"#).unwrap(),
            Message::Notification { params: None, .. }
        ));
        assert!(matches!(
            parse(r#"{"jsonrpc":"2.0","method":"x","id":-2147483648}"#).unwrap(),
            Message::Request {
                id: Id::Number(i32::MIN),
                ..
            }
        ));
    }
    #[test]
    fn correlated_and_uncorrelated_outcomes() {
        assert!(
            matches!(parse(r#"{"jsonrpc":"2.0","id":1,"result":null}"#).unwrap(), Message::Response { id: Id::Number(1), outcome: Outcome::Success(value) } if value.get() == "null")
        );
        match parse(r#"{"jsonrpc":"2.0","id":"1","error":{"code":-32601,"message":"missing","data":{"fixture":true}}}"#).unwrap() {
            Message::Response { id: Id::String(id), outcome: Outcome::Failure(error) } => { assert_eq!(id,"1"); assert_eq!(error.code,-32601); assert_eq!(error.message,"missing"); assert_eq!(error.data.unwrap().get(),r#"{"fixture":true}"#); },
            _ => panic!("not a correlated failure"),
        }
        assert!(
            matches!(parse(r#"{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"parse"}}"#).unwrap(), Message::UncorrelatedError(error) if error.code == -32700)
        );
    }
    #[test]
    fn duplicate_decoded_keys_and_unknown_fields_fail() {
        for text in [
            r#"{"jsonrpc":"2.0","method":"x","method":"x"}"#,
            r#"{"jsonrpc":"2.0","method":"x","metho\u0064":"y"}"#,
            r#"{"jsonrpc":"2.0","method":"x","id":1,"id":2}"#,
        ] {
            rejected(text, ParseError::InvalidObject);
        }
        rejected(
            r#"{"jsonrpc":"2.0","method":"x","unexpected":null}"#,
            ParseError::UnknownField,
        );
        rejected(
            r#"{"jsonrpc":"2.0","id":1,"error":{"code":1,"code":2,"message":"x"}}"#,
            ParseError::InvalidError,
        );
        rejected(
            r#"{"jsonrpc":"2.0","id":1,"error":{"code":1,"message":"x","messag\u0065":"y"}}"#,
            ParseError::InvalidError,
        );
        rejected(
            r#"{"jsonrpc":"2.0","id":1,"error":{"code":1,"message":"x","unknown":0}}"#,
            ParseError::InvalidError,
        );
    }
    #[test]
    fn invalid_versions_ids_and_params() {
        for text in [
            r#"{"method":"x"}"#,
            r#"{"jsonrpc":2,"method":"x"}"#,
            r#"{"jsonrpc":"1.0","method":"x"}"#,
        ] {
            rejected(text, ParseError::InvalidVersion);
        }
        for id in [
            "null",
            "true",
            "1.0",
            "1e0",
            "2147483648",
            "-2147483649",
            "{}",
            "[]",
        ] {
            rejected(
                &format!(r#"{{"jsonrpc":"2.0","method":"x","id":{id}}}"#),
                ParseError::InvalidId,
            );
        }
        for params in ["null", "true", "1", "\"x\""] {
            rejected(
                &format!(r#"{{"jsonrpc":"2.0","method":"x","params":{params}}}"#),
                ParseError::InvalidParams,
            );
        }
        rejected(
            r#"{"jsonrpc":"2.0","method":""}"#,
            ParseError::InvalidMethod,
        );
        rejected(
            r#"{"jsonrpc":"2.0","method":null}"#,
            ParseError::InvalidMethod,
        );
    }
    #[test]
    fn ambiguous_envelopes_and_invalid_error_shapes() {
        for text in [
            r#"{"jsonrpc":"2.0","id":1,"method":"x","result":null}"#,
            r#"{"jsonrpc":"2.0","method":"x","error":null}"#,
            r#"{"jsonrpc":"2.0","id":1,"result":null,"error":null}"#,
            r#"{"jsonrpc":"2.0","id":1,"params":{},"result":1}"#,
            r#"{"jsonrpc":"2.0","result":1}"#,
            r#"{"jsonrpc":"2.0","id":1}"#,
        ] {
            rejected(text, ParseError::InvalidShape);
        }
        rejected(
            r#"{"jsonrpc":"2.0","id":null,"result":1}"#,
            ParseError::InvalidId,
        );
        for error in [
            "null",
            "[]",
            r#"{"code":1.0,"message":"x"}"#,
            r#"{"code":1,"message":false}"#,
            r#"{"code":1}"#,
        ] {
            rejected(
                &format!(r#"{{"jsonrpc":"2.0","id":1,"error":{error}}}"#),
                ParseError::InvalidError,
            );
        }
        for invalid in [
            "[]",
            "null",
            "{}{}",
            r#"{"jsonrpc":"2.0","method":"x","params":[}"#,
        ] {
            rejected(invalid, ParseError::InvalidObject);
        }
    }
    #[test]
    fn bounded_and_framed_dispatch_free() {
        rejected(&" ".repeat(MAX_BODY_BYTES + 1), ParseError::TooLarge);
        rejected(
            &format!(
                r#"{{"jsonrpc":"2.0","method":"{}"}}"#,
                "x".repeat(MAX_METHOD_TOKEN_BYTES)
            ),
            ParseError::InvalidMethod,
        );
        rejected(
            &format!(
                r#"{{"jsonrpc":"2.0","method":"x","id":"{}"}}"#,
                "x".repeat(MAX_ID_TOKEN_BYTES)
            ),
            ParseError::InvalidId,
        );
        let mut wire = crate::encode(r#"{"jsonrpc":"2.0","method":"$/unknown"}"#).unwrap();
        wire.extend(crate::encode(r#"{"jsonrpc":"2.0","id":7,"result":null}"#).unwrap());
        let mut decoder = crate::Decoder::new();
        let mut notifications = 0;
        let mut responses = 0;
        for chunk in wire.chunks(3) {
            decoder
                .push(chunk, |body| match parse(body).unwrap() {
                    Message::Notification { .. } => notifications += 1,
                    Message::Response {
                        id: Id::Number(7), ..
                    } => responses += 1,
                    _ => panic!("unexpected message"),
                })
                .unwrap();
        }
        decoder.finish().unwrap();
        assert_eq!((notifications, responses), (1, 1));
    }
}
