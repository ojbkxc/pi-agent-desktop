//! Bounded LSP 3.17 framing and JSON-RPC envelopes; no process or workspace access.
//! Source contract: https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/
//! A malformed stream is terminal: never scan ahead for a new header on the same connection.

pub mod connection;
pub mod documents;
pub mod jsonrpc;
pub mod lifecycle;
pub mod positions;
pub mod query;
#[cfg(feature = "synthetic-stdio")]
pub mod synthetic_stdio;

/// Local PIXH admission policy; not a protocol-mandated limit.
pub const MAX_HEADER_BYTES: usize = 8 * 1024;
/// Local PIXH admission policy; not a protocol-mandated limit.
pub const MAX_BODY_BYTES: usize = 4 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameError {
    HeaderTooLarge,
    InvalidHeader,
    MissingLength,
    DuplicateLength,
    InvalidLength,
    BodyTooLarge,
    DuplicateContentType,
    UnsupportedContentType,
    InvalidUtf8,
    Truncated,
    Failed,
    Closed,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Status {
    Open,
    Failed,
    Closed,
}

pub struct Decoder {
    status: Status,
    header: Vec<u8>,
    expected: Option<usize>,
    body: Vec<u8>,
}
impl Default for Decoder {
    fn default() -> Self {
        Self {
            status: Status::Open,
            header: Vec::new(),
            expected: None,
            body: Vec::new(),
        }
    }
}
impl Decoder {
    pub fn new() -> Self {
        Self::default()
    }
    fn check_open(&self) -> Result<(), FrameError> {
        match self.status {
            Status::Open => Ok(()),
            Status::Failed => Err(FrameError::Failed),
            Status::Closed => Err(FrameError::Closed),
        }
    }
    fn fail<T>(&mut self, error: FrameError) -> Result<T, FrameError> {
        self.status = Status::Failed;
        self.header = Vec::new();
        self.body = Vec::new();
        self.expected = None;
        Err(error)
    }
    /// Delivers complete frames in order, including valid frames preceding a later error.
    /// The callback is synchronous; no unchecked bodies or accumulated batch are returned.
    pub fn push(
        &mut self,
        mut input: &[u8],
        mut deliver: impl FnMut(&str),
    ) -> Result<(), FrameError> {
        self.check_open()?;
        while !input.is_empty() {
            if let Some(expected) = self.expected {
                let count = (expected - self.body.len()).min(input.len());
                self.body.extend_from_slice(&input[..count]);
                input = &input[count..];
                if self.body.len() == expected {
                    let bytes = std::mem::take(&mut self.body);
                    self.expected = None;
                    match std::str::from_utf8(&bytes) {
                        Ok(body) => deliver(body),
                        Err(_) => return self.fail(FrameError::InvalidUtf8),
                    }
                }
            } else {
                self.header.push(input[0]);
                input = &input[1..];
                if self.header.ends_with(b"\r\n\r\n") {
                    let length = parse_header(&self.header[..self.header.len() - 4]);
                    self.header.clear();
                    match length {
                        Ok(value) => self.expected = Some(value),
                        Err(error) => return self.fail(error),
                    }
                } else if self.header.len() >= MAX_HEADER_BYTES {
                    return self.fail(FrameError::HeaderTooLarge);
                }
            }
        }
        Ok(())
    }
    /// Call on actual EOF. New input afterwards requires a new decoder/connection.
    pub fn finish(&mut self) -> Result<(), FrameError> {
        self.check_open()?;
        if self.expected.is_some() || !self.header.is_empty() {
            return self.fail(FrameError::Truncated);
        }
        self.status = Status::Closed;
        Ok(())
    }
}

fn parse_header(bytes: &[u8]) -> Result<usize, FrameError> {
    if !bytes.is_ascii() {
        return Err(FrameError::InvalidHeader);
    }
    let header = std::str::from_utf8(bytes).map_err(|_| FrameError::InvalidHeader)?;
    let mut length = None;
    let mut content_type = false;
    if header.is_empty() {
        return Err(FrameError::MissingLength);
    }
    for line in header.split("\r\n") {
        let (name, value) = line.split_once(':').ok_or(FrameError::InvalidHeader)?;
        if name.is_empty()
            || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
            || !value
                .bytes()
                .all(|b| b == b'\t' || (0x20..=0x7e).contains(&b))
        {
            return Err(FrameError::InvalidHeader);
        }
        let value = value.trim_matches([' ', '\t']);
        if name.eq_ignore_ascii_case("Content-Length") {
            if length.is_some() {
                return Err(FrameError::DuplicateLength);
            }
            if value.is_empty() || !value.bytes().all(|b| b.is_ascii_digit()) {
                return Err(FrameError::InvalidLength);
            }
            let mut parsed = 0usize;
            for byte in value.bytes() {
                parsed = parsed
                    .checked_mul(10)
                    .and_then(|n| n.checked_add(usize::from(byte - b'0')))
                    .ok_or(FrameError::BodyTooLarge)?;
                if parsed > MAX_BODY_BYTES {
                    return Err(FrameError::BodyTooLarge);
                }
            }
            if parsed == 0 {
                return Err(FrameError::InvalidLength);
            }
            length = Some(parsed);
        } else if name.eq_ignore_ascii_case("Content-Type") {
            if content_type {
                return Err(FrameError::DuplicateContentType);
            }
            content_type = true;
            let mut fields = value.split(';').map(str::trim);
            if !fields
                .next()
                .is_some_and(|v| v.eq_ignore_ascii_case("application/vscode-jsonrpc"))
            {
                return Err(FrameError::UnsupportedContentType);
            }
            if let Some(parameter) = fields.next() {
                let (name, value) = parameter
                    .split_once('=')
                    .ok_or(FrameError::UnsupportedContentType)?;
                let value = value.trim();
                let value = if value.starts_with('"') && value.ends_with('"') && value.len() >= 2 {
                    &value[1..value.len() - 1]
                } else {
                    value
                };
                if !name.trim().eq_ignore_ascii_case("charset")
                    || !(value.eq_ignore_ascii_case("utf-8") || value.eq_ignore_ascii_case("utf8"))
                    || fields.next().is_some()
                {
                    return Err(FrameError::UnsupportedContentType);
                }
            }
        }
    }
    length.ok_or(FrameError::MissingLength)
}

/// Encodes a nonempty UTF-8 body using its byte count, not character count.
pub fn encode(body: &str) -> Result<Vec<u8>, FrameError> {
    if body.is_empty() {
        return Err(FrameError::InvalidLength);
    }
    if body.len() > MAX_BODY_BYTES {
        return Err(FrameError::BodyTooLarge);
    }
    let mut frame = format!("Content-Length: {}\r\n\r\n", body.len()).into_bytes();
    frame.extend_from_slice(body.as_bytes());
    Ok(frame)
}

#[cfg(test)]
mod tests {
    use super::*;
    const FIRST: &str = r#"{"jsonrpc":"2.0","method":"测试","params":{"text":"😀"}}"#;
    const SECOND: &str = r#"{"jsonrpc":"2.0","id":1,"result":null}"#;
    fn no_frame(_: &str) {
        panic!("unexpected complete frame")
    }
    #[test]
    fn all_split_points_coalesced_and_bytewise() {
        let mut wire = encode(FIRST).unwrap();
        wire.extend(encode(SECOND).unwrap());
        for split in 0..=wire.len() {
            let mut decoder = Decoder::new();
            let mut output = Vec::new();
            decoder
                .push(&wire[..split], |body| output.push(body.to_owned()))
                .unwrap();
            decoder
                .push(&wire[split..], |body| output.push(body.to_owned()))
                .unwrap();
            decoder.finish().unwrap();
            assert_eq!(output, [FIRST, SECOND]);
        }
        let mut decoder = Decoder::new();
        let mut output = Vec::new();
        for byte in &wire {
            decoder
                .push(std::slice::from_ref(byte), |body| {
                    output.push(body.to_owned())
                })
                .unwrap();
        }
        assert_eq!(output, [FIRST, SECOND]);
        decoder.finish().unwrap();
        assert_eq!(decoder.push(b"", no_frame), Err(FrameError::Closed));
    }
    #[test]
    fn utf8_count_optional_content_type_and_unknown_header() {
        let body = "é😀";
        assert!(encode(body)
            .unwrap()
            .starts_with(b"Content-Length: 6\r\n\r\n"));
        let wire = format!("content-length: {}\r\nContent-Type: application/vscode-jsonrpc; charset=\"utf8\"\r\nX-Fixture: one\r\n\r\n{}", body.len(), body);
        let mut decoder = Decoder::new();
        let mut output = Vec::new();
        decoder
            .push(wire.as_bytes(), |s| output.push(s.to_owned()))
            .unwrap();
        assert_eq!(output, [body]);
        decoder.finish().unwrap();
    }
    #[test]
    fn malformed_header_terminal_cannot_resync() {
        let cases: &[(&[u8], FrameError)] = &[
            (b"Content-Length: 1\r\ncontent-length: 1\r\n\r\nx",FrameError::DuplicateLength),
            (b"Content-Length: 1\r\nContent-Length: 2\r\n\r\nxy",FrameError::DuplicateLength),
            (b"X: x\r\n\r\n",FrameError::MissingLength),
            (b"Content-Length: +1\r\n\r\n",FrameError::InvalidLength),
            (b"Content-Length: 0\r\n\r\n",FrameError::InvalidLength),
            (b"Content-Length: 999999999999999999999999\r\n\r\n",FrameError::BodyTooLarge),
            (b"Content-Length: 1\r\nContent-Type: application/vscode-jsonrpc; charset=utf-16\r\n\r\nx",FrameError::UnsupportedContentType),
            (b"Content-Length: 1\r\nContent-Type: application/vscode-jsonrpc\r\nContent-Type: application/vscode-jsonrpc\r\n\r\nx",FrameError::DuplicateContentType),
            (b"Content-Length: 1\nX: x\r\n\r\n",FrameError::InvalidHeader),
            (b"Content-Length: 1\r\n\r\n\xff",FrameError::InvalidUtf8),
        ];
        for (wire, error) in cases {
            let mut decoder = Decoder::new();
            assert_eq!(decoder.push(wire, no_frame), Err(*error));
            assert_eq!(
                decoder.push(&encode(FIRST).unwrap(), no_frame),
                Err(FrameError::Failed)
            );
            assert_eq!(decoder.finish(), Err(FrameError::Failed));
        }
    }
    #[test]
    fn bounded_headers_and_bodies() {
        let mut decoder = Decoder::new();
        assert_eq!(
            decoder.push(&vec![b'x'; MAX_HEADER_BYTES], no_frame),
            Err(FrameError::HeaderTooLarge)
        );
        let oversize = format!("Content-Length: {}\r\n\r\n", MAX_BODY_BYTES + 1);
        let mut decoder = Decoder::new();
        assert_eq!(
            decoder.push(oversize.as_bytes(), no_frame),
            Err(FrameError::BodyTooLarge)
        );
        assert_eq!(
            encode(&"x".repeat(MAX_BODY_BYTES + 1)),
            Err(FrameError::BodyTooLarge)
        );
        let body = "x".repeat(MAX_BODY_BYTES);
        let mut decoder = Decoder::new();
        decoder
            .push(&encode(&body).unwrap(), |actual| assert_eq!(actual, body))
            .unwrap();
        decoder.finish().unwrap();
    }
    #[test]
    fn eof_distinguishes_partial_header_and_body_from_clean() {
        let wire = encode(FIRST).unwrap();
        for limit in 1..wire.len() {
            let mut decoder = Decoder::new();
            decoder.push(&wire[..limit], no_frame).unwrap();
            assert_eq!(decoder.finish(), Err(FrameError::Truncated));
            assert_eq!(
                decoder.push(&wire[limit..], no_frame),
                Err(FrameError::Failed)
            );
        }
        assert_eq!(Decoder::new().finish(), Ok(()));
    }
    #[test]
    fn valid_prefix_is_delivered_once_before_terminal_error() {
        let mut wire = encode(FIRST).unwrap();
        wire.extend(b"Content-Length: x\r\n\r\n");
        wire.extend(encode(SECOND).unwrap());
        let mut decoder = Decoder::new();
        let mut output = Vec::new();
        assert_eq!(
            decoder.push(&wire, |body| output.push(body.to_owned())),
            Err(FrameError::InvalidLength)
        );
        assert_eq!(output, [FIRST]);
        assert_eq!(
            decoder.push(&encode(SECOND).unwrap(), no_frame),
            Err(FrameError::Failed)
        );
        let mut clean = Decoder::new();
        clean
            .push(&encode(SECOND).unwrap(), |body| assert_eq!(body, SECOND))
            .unwrap();
        clean.finish().unwrap();
    }
}
