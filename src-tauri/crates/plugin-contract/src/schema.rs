//! Strict bounded typed I/O schemas for the initial Core WASM capabilities.
//!
//! Every guest output is validated against the negotiated offer's exact signed
//! manifest bytes, entrypoint eligibility, effective `output_bytes` ceiling,
//! and strict `deny_unknown_fields` schemas before leaving the contract boundary.

use serde::{Deserialize, Serialize};

use crate::{ContractError, Entrypoint, NegotiatedOffer, PluginManifestV1, IO_SCHEMA_VERSION};

pub const MAX_TEXT_FIELD_BYTES: usize = 60 * 1024;
pub const MAX_TOOL_NAME_BYTES: usize = 64;
pub const MAX_RULE_ID_BYTES: usize = 64;
pub const MAX_REDACT_RULES: usize = 64;
pub const MAX_FORMATTED_SECTIONS: usize = 16;
pub const MAX_TITLE_BYTES: usize = 160;
pub const MAX_SUMMARY_BYTES: usize = 1024;
pub const MAX_SECTION_HEADING_BYTES: usize = 128;
pub const MAX_SECTION_BODY_BYTES: usize = 8192;
pub const MAX_RELATIVE_PATH_BYTES: usize = 256;
pub const MAX_REVIEW_FINDINGS: usize = 64;
pub const MAX_FINDING_CODE_BYTES: usize = 64;
pub const MAX_FINDING_MESSAGE_BYTES: usize = 512;

fn has_forbidden_bidi_or_nul(text: &str) -> bool {
    text.chars().any(|c| {
        c == '\0'
            || matches!(
                c,
                '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}' | '\u{007f}'
            )
    })
}

fn is_safe_multiline_text(text: &str, max_bytes: usize) -> bool {
    text.len() <= max_bytes
        && !has_forbidden_bidi_or_nul(text)
        && text
            .chars()
            .all(|c| !c.is_control() || matches!(c, '\n' | '\r' | '\t'))
}

fn is_safe_single_line_label(text: &str, max_bytes: usize) -> bool {
    !text.is_empty()
        && text.len() <= max_bytes
        && text.trim() == text
        && !has_forbidden_bidi_or_nul(text)
        && text.chars().all(|c| !c.is_control())
}

fn is_safe_identifier(text: &str, max_bytes: usize) -> bool {
    !text.is_empty()
        && text.len() <= max_bytes
        && text.as_bytes()[0].is_ascii_alphanumeric()
        && text
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':'))
}

fn is_safe_relative_path(path: &str) -> bool {
    if path.is_empty()
        || path.len() > MAX_RELATIVE_PATH_BYTES
        || path.starts_with('/')
        || path.ends_with('/')
        || path.contains('\\')
        || path.contains(':')
        || has_forbidden_bidi_or_nul(path)
        || path.chars().any(char::is_control)
    {
        return false;
    }
    path.split('/')
        .all(|segment| !segment.is_empty() && segment != "." && segment != "..")
}

fn check_guest_output_frame<'a>(
    raw: &'a [u8],
    offer: &NegotiatedOffer,
    manifest: &PluginManifestV1,
    entrypoint: Entrypoint,
) -> Result<&'a str, ContractError> {
    offer.allows(manifest, entrypoint)?;
    if raw.is_empty() {
        return Err(ContractError::EmptyInput);
    }
    if raw.len() > offer.effective_ceilings().output_bytes as usize {
        return Err(ContractError::OutputTooLarge);
    }
    std::str::from_utf8(raw).map_err(|_| ContractError::InvalidUtf8)
}

// ---------------------------------------------------------------------------
// 1. redact_context
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RedactContextInput {
    pub version: u16,
    pub kind: String,
    pub text: String,
    pub max_findings: u16,
}

impl RedactContextInput {
    pub fn new(text: impl Into<String>, max_findings: u16) -> Result<Self, ContractError> {
        let text = text.into();
        if !is_safe_multiline_text(&text, MAX_TEXT_FIELD_BYTES) {
            return Err(ContractError::UnsafeText);
        }
        if max_findings == 0 || max_findings > 256 {
            return Err(ContractError::SchemaViolation);
        }
        Ok(Self {
            version: IO_SCHEMA_VERSION,
            kind: Entrypoint::RedactContext.wire_name().to_owned(),
            text,
            max_findings,
        })
    }

    pub fn encode_for_offer(
        &self,
        offer: &NegotiatedOffer,
        manifest: &PluginManifestV1,
    ) -> Result<Vec<u8>, ContractError> {
        offer.allows(manifest, Entrypoint::RedactContext)?;
        if self.version != IO_SCHEMA_VERSION
            || self.kind != Entrypoint::RedactContext.wire_name()
            || !is_safe_multiline_text(&self.text, MAX_TEXT_FIELD_BYTES)
            || self.max_findings == 0
            || self.max_findings > 256
        {
            return Err(ContractError::SchemaViolation);
        }
        let encoded = serde_json::to_vec(self).map_err(|_| ContractError::Malformed)?;
        if encoded.len() > offer.effective_ceilings().input_bytes as usize {
            return Err(ContractError::TooLarge);
        }
        Ok(encoded)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RedactRuleCount {
    pub rule_id: String,
    pub count: u32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RedactContextOutput {
    pub version: u16,
    pub kind: String,
    pub redacted_text: String,
    pub rules_applied: Vec<RedactRuleCount>,
}

pub fn decode_redact_context_output(
    raw: &[u8],
    offer: &NegotiatedOffer,
    manifest: &PluginManifestV1,
) -> Result<RedactContextOutput, ContractError> {
    let text = check_guest_output_frame(raw, offer, manifest, Entrypoint::RedactContext)?;
    let parsed: RedactContextOutput =
        serde_json::from_str(text).map_err(|_| ContractError::SchemaViolation)?;
    if parsed.version != IO_SCHEMA_VERSION || parsed.kind != Entrypoint::RedactContext.wire_name() {
        return Err(ContractError::SchemaViolation);
    }
    if !is_safe_multiline_text(&parsed.redacted_text, MAX_TEXT_FIELD_BYTES) {
        return Err(ContractError::UnsafeText);
    }
    if parsed.rules_applied.len() > MAX_REDACT_RULES {
        return Err(ContractError::TooLarge);
    }
    for rule in &parsed.rules_applied {
        if !is_safe_identifier(&rule.rule_id, MAX_RULE_ID_BYTES) || rule.count == 0 {
            return Err(ContractError::SchemaViolation);
        }
    }
    if !parsed
        .rules_applied
        .windows(2)
        .all(|pair| pair[0].rule_id < pair[1].rule_id)
    {
        return Err(ContractError::UnsortedOrDuplicateList);
    }
    Ok(parsed)
}

// ---------------------------------------------------------------------------
// 2. format_tool_output
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FormatToolOutputInput {
    pub version: u16,
    pub kind: String,
    pub tool_name: String,
    pub raw_output: String,
}

impl FormatToolOutputInput {
    pub fn new(
        tool_name: impl Into<String>,
        raw_output: impl Into<String>,
    ) -> Result<Self, ContractError> {
        let tool_name = tool_name.into();
        let raw_output = raw_output.into();
        if !is_safe_identifier(&tool_name, MAX_TOOL_NAME_BYTES) {
            return Err(ContractError::SchemaViolation);
        }
        if !is_safe_multiline_text(&raw_output, MAX_TEXT_FIELD_BYTES) {
            return Err(ContractError::UnsafeText);
        }
        Ok(Self {
            version: IO_SCHEMA_VERSION,
            kind: Entrypoint::FormatToolOutput.wire_name().to_owned(),
            tool_name,
            raw_output,
        })
    }

    pub fn encode_for_offer(
        &self,
        offer: &NegotiatedOffer,
        manifest: &PluginManifestV1,
    ) -> Result<Vec<u8>, ContractError> {
        offer.allows(manifest, Entrypoint::FormatToolOutput)?;
        if self.version != IO_SCHEMA_VERSION
            || self.kind != Entrypoint::FormatToolOutput.wire_name()
            || !is_safe_identifier(&self.tool_name, MAX_TOOL_NAME_BYTES)
            || !is_safe_multiline_text(&self.raw_output, MAX_TEXT_FIELD_BYTES)
        {
            return Err(ContractError::SchemaViolation);
        }
        let encoded = serde_json::to_vec(self).map_err(|_| ContractError::Malformed)?;
        if encoded.len() > offer.effective_ceilings().input_bytes as usize {
            return Err(ContractError::TooLarge);
        }
        Ok(encoded)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FormattedSection {
    pub heading: String,
    pub body: String,
    pub collapsed: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FormatToolOutputResult {
    pub version: u16,
    pub kind: String,
    pub title: String,
    pub summary: String,
    pub sections: Vec<FormattedSection>,
}

pub fn decode_format_tool_output(
    raw: &[u8],
    offer: &NegotiatedOffer,
    manifest: &PluginManifestV1,
) -> Result<FormatToolOutputResult, ContractError> {
    let text = check_guest_output_frame(raw, offer, manifest, Entrypoint::FormatToolOutput)?;
    let parsed: FormatToolOutputResult =
        serde_json::from_str(text).map_err(|_| ContractError::SchemaViolation)?;
    if parsed.version != IO_SCHEMA_VERSION
        || parsed.kind != Entrypoint::FormatToolOutput.wire_name()
    {
        return Err(ContractError::SchemaViolation);
    }
    if !is_safe_single_line_label(&parsed.title, MAX_TITLE_BYTES)
        || !is_safe_multiline_text(&parsed.summary, MAX_SUMMARY_BYTES)
    {
        return Err(ContractError::UnsafeText);
    }
    if parsed.sections.len() > MAX_FORMATTED_SECTIONS {
        return Err(ContractError::TooLarge);
    }
    for section in &parsed.sections {
        if !is_safe_single_line_label(&section.heading, MAX_SECTION_HEADING_BYTES)
            || !is_safe_multiline_text(&section.body, MAX_SECTION_BODY_BYTES)
        {
            return Err(ContractError::UnsafeText);
        }
    }
    Ok(parsed)
}

// ---------------------------------------------------------------------------
// 3. propose_review_findings (strictly advisory; never mutates workspace)
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReviewSeverity {
    Info,
    Warning,
    Error,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProposeReviewInput {
    pub version: u16,
    pub kind: String,
    pub relative_path: String,
    pub snippet: String,
}

impl ProposeReviewInput {
    pub fn new(
        relative_path: impl Into<String>,
        snippet: impl Into<String>,
    ) -> Result<Self, ContractError> {
        let relative_path = relative_path.into();
        let snippet = snippet.into();
        if !is_safe_relative_path(&relative_path) {
            return Err(ContractError::UnsafePath);
        }
        if !is_safe_multiline_text(&snippet, MAX_TEXT_FIELD_BYTES) {
            return Err(ContractError::UnsafeText);
        }
        Ok(Self {
            version: IO_SCHEMA_VERSION,
            kind: Entrypoint::ProposeReviewFindings.wire_name().to_owned(),
            relative_path,
            snippet,
        })
    }

    pub fn encode_for_offer(
        &self,
        offer: &NegotiatedOffer,
        manifest: &PluginManifestV1,
    ) -> Result<Vec<u8>, ContractError> {
        offer.allows(manifest, Entrypoint::ProposeReviewFindings)?;
        if self.version != IO_SCHEMA_VERSION
            || self.kind != Entrypoint::ProposeReviewFindings.wire_name()
            || !is_safe_relative_path(&self.relative_path)
            || !is_safe_multiline_text(&self.snippet, MAX_TEXT_FIELD_BYTES)
        {
            return Err(ContractError::SchemaViolation);
        }
        let encoded = serde_json::to_vec(self).map_err(|_| ContractError::Malformed)?;
        if encoded.len() > offer.effective_ceilings().input_bytes as usize {
            return Err(ContractError::TooLarge);
        }
        Ok(encoded)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReviewFinding {
    pub line: u32,
    pub severity: ReviewSeverity,
    pub code: String,
    pub message: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProposeReviewOutput {
    pub version: u16,
    pub kind: String,
    pub findings: Vec<ReviewFinding>,
}

pub fn decode_propose_review_output(
    raw: &[u8],
    offer: &NegotiatedOffer,
    manifest: &PluginManifestV1,
) -> Result<ProposeReviewOutput, ContractError> {
    let text = check_guest_output_frame(raw, offer, manifest, Entrypoint::ProposeReviewFindings)?;
    let parsed: ProposeReviewOutput =
        serde_json::from_str(text).map_err(|_| ContractError::SchemaViolation)?;
    if parsed.version != IO_SCHEMA_VERSION
        || parsed.kind != Entrypoint::ProposeReviewFindings.wire_name()
    {
        return Err(ContractError::SchemaViolation);
    }
    if parsed.findings.len() > MAX_REVIEW_FINDINGS {
        return Err(ContractError::TooLarge);
    }
    for finding in &parsed.findings {
        if finding.line == 0 || !is_safe_identifier(&finding.code, MAX_FINDING_CODE_BYTES) {
            return Err(ContractError::SchemaViolation);
        }
        if !is_safe_single_line_label(&finding.message, MAX_FINDING_MESSAGE_BYTES) {
            return Err(ContractError::UnsafeText);
        }
    }
    Ok(parsed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{negotiate, Capability, HostApiVersion, HostOffer, ResourceCeilings, UserGrant};

    fn all_caps_manifest_and_offer(io_cap: u32) -> (PluginManifestV1, NegotiatedOffer) {
        let json = concat!(
            r#"{"schema_version":1,"id":"pi.bundle.readonly","version":"1.0.0","#,
            r#""kind":"core_wasm","abi":"core1_v1","#,
            r#""host_api":{"major":1,"min_minor":0,"max_minor":1},"#,
            r#""payload_bytes":4096,"#,
            r#""payload_sha256":"1111111111111111111111111111111111111111111111111111111111111111","#,
            r#""signer_id":"pi_test","#,
            r#""entrypoints":["format_tool_output","propose_review_findings","redact_context"],"#,
            r#""required_capabilities":["format_tool_output","propose_review_findings","redact_context"],"#,
            r#""optional_capabilities":[],"#,
            r#""ceilings":{"input_bytes":65536,"output_bytes":65536,"memory_pages":128,"fuel":5000000,"wall_ms":1500},"#,
            r#""license":"MIT","#,
            r#""source_sha256":"2222222222222222222222222222222222222222222222222222222222222222"}"#
        );
        let manifest = PluginManifestV1::decode_canonical(json.as_bytes()).expect("valid");
        let caps = [
            Capability::FormatToolOutput,
            Capability::ProposeReviewFindings,
            Capability::RedactContext,
        ];
        let host = HostOffer::new(
            HostApiVersion { major: 1, minor: 0 },
            caps,
            ResourceCeilings {
                input_bytes: io_cap,
                output_bytes: io_cap,
                memory_pages: 64,
                fuel: 1_000_000,
                wall_ms: 1_000,
            },
        )
        .expect("host");
        let offer = negotiate(&manifest, &host, &UserGrant::new(caps)).expect("offer");
        (manifest, offer)
    }

    #[test]
    fn redact_context_enforces_schema_bounds_sorting_and_safe_text() {
        let (manifest, offer) = all_caps_manifest_and_offer(1024);
        let input = RedactContextInput::new("token=sk-1234", 16).expect("input");
        let encoded = input.encode_for_offer(&offer, &manifest).expect("encoded");
        assert!(encoded.len() <= 1024);

        let valid_out = br#"{"version":1,"kind":"redact_context","redacted_text":"token=[REDACTED]","rules_applied":[{"rule_id":"api_key","count":1},{"rule_id":"bearer","count":2}]}"#;
        let parsed = decode_redact_context_output(valid_out, &offer, &manifest).expect("parsed");
        assert_eq!(parsed.redacted_text, "token=[REDACTED]");
        assert_eq!(parsed.rules_applied.len(), 2);

        // Duplicate or unsorted rule_ids rejected.
        let unsorted_out = br#"{"version":1,"kind":"redact_context","redacted_text":"ok","rules_applied":[{"rule_id":"z_rule","count":1},{"rule_id":"a_rule","count":1}]}"#;
        assert_eq!(
            decode_redact_context_output(unsorted_out, &offer, &manifest).unwrap_err(),
            ContractError::UnsortedOrDuplicateList
        );

        // Zero count or unknown field rejected.
        let extra_field = br#"{"version":1,"kind":"redact_context","redacted_text":"ok","rules_applied":[],"raw_secret":"leak"}"#;
        assert_eq!(
            decode_redact_context_output(extra_field, &offer, &manifest).unwrap_err(),
            ContractError::SchemaViolation
        );

        // Bidi override in guest output rejected.
        let bidi = format!(
            r#"{{"version":1,"kind":"redact_context","redacted_text":"abc{}def","rules_applied":[]}}"#,
            '\u{202e}'
        );
        assert_eq!(
            decode_redact_context_output(bidi.as_bytes(), &offer, &manifest).unwrap_err(),
            ContractError::UnsafeText
        );
    }

    #[test]
    fn output_ceiling_is_enforced_before_json_parsing() {
        let (manifest, offer) = all_caps_manifest_and_offer(64);
        let oversized = format!(
            r#"{{"version":1,"kind":"redact_context","redacted_text":"{}","rules_applied":[]}}"#,
            "x".repeat(80)
        );
        assert_eq!(
            decode_redact_context_output(oversized.as_bytes(), &offer, &manifest).unwrap_err(),
            ContractError::OutputTooLarge
        );
    }

    #[test]
    fn format_tool_output_accepts_bounded_sections_and_rejects_control_chars() {
        let (manifest, offer) = all_caps_manifest_and_offer(4096);
        let input = FormatToolOutputInput::new("bash", "line 1\nline 2").expect("input");
        assert!(input.encode_for_offer(&offer, &manifest).is_ok());

        let valid_out = br#"{"version":1,"kind":"format_tool_output","title":"Test summary","summary":"2 checks passed","sections":[{"heading":"Details","body":"ok\nnext","collapsed":true}]}"#;
        let result = decode_format_tool_output(valid_out, &offer, &manifest).expect("result");
        assert_eq!(result.title, "Test summary");
        assert_eq!(result.sections.len(), 1);

        let newline_in_title = br#"{"version":1,"kind":"format_tool_output","title":"bad\ntitle","summary":"ok","sections":[]}"#;
        assert_eq!(
            decode_format_tool_output(newline_in_title, &offer, &manifest).unwrap_err(),
            ContractError::UnsafeText
        );
    }

    #[test]
    fn propose_review_rejects_unsafe_paths_and_zero_line_findings() {
        let (manifest, offer) = all_caps_manifest_and_offer(4096);
        for bad_path in [
            "/etc/passwd",
            "../secret.ts",
            "a/../b.ts",
            "C:\\Windows\\win.ini",
            "a//b.ts",
            "",
        ] {
            assert_eq!(
                ProposeReviewInput::new(bad_path, "let x = 1;").unwrap_err(),
                ContractError::UnsafePath
            );
        }

        let input = ProposeReviewInput::new("lib/example.ts", "const x = 1;\n").expect("input");
        assert!(input.encode_for_offer(&offer, &manifest).is_ok());

        let valid_out = br#"{"version":1,"kind":"propose_review_findings","findings":[{"line":1,"severity":"warning","code":"unused_binding","message":"Variable x is never read"}]}"#;
        let parsed = decode_propose_review_output(valid_out, &offer, &manifest).expect("parsed");
        assert_eq!(parsed.findings.len(), 1);
        assert_eq!(parsed.findings[0].severity, ReviewSeverity::Warning);

        let zero_line = br#"{"version":1,"kind":"propose_review_findings","findings":[{"line":0,"severity":"error","code":"bad","message":"Line must be 1-based"}]}"#;
        assert_eq!(
            decode_propose_review_output(zero_line, &offer, &manifest).unwrap_err(),
            ContractError::SchemaViolation
        );
    }

    #[test]
    fn schema_decoder_rejects_unnegotiated_entrypoint() {
        let json = concat!(
            r#"{"schema_version":1,"id":"pi.context.redact","version":"1.0.0","#,
            r#""kind":"core_wasm","abi":"core1_v1","#,
            r#""host_api":{"major":1,"min_minor":0,"max_minor":0},"#,
            r#""payload_bytes":1024,"#,
            r#""payload_sha256":"1111111111111111111111111111111111111111111111111111111111111111","#,
            r#""signer_id":"pi_test","#,
            r#""entrypoints":["redact_context"],"#,
            r#""required_capabilities":["redact_context"],"#,
            r#""optional_capabilities":[],"#,
            r#""ceilings":{"input_bytes":4096,"output_bytes":4096,"memory_pages":32,"fuel":100000,"wall_ms":500},"#,
            r#""license":"MIT","#,
            r#""source_sha256":"2222222222222222222222222222222222222222222222222222222222222222"}"#
        );
        let manifest = PluginManifestV1::decode_canonical(json.as_bytes()).expect("valid");
        let host = HostOffer::new(
            HostApiVersion { major: 1, minor: 0 },
            [Capability::RedactContext],
            manifest.ceilings(),
        )
        .expect("host");
        let offer = negotiate(
            &manifest,
            &host,
            &UserGrant::new([Capability::RedactContext]),
        )
        .expect("offer");

        let review_out = br#"{"version":1,"kind":"propose_review_findings","findings":[]}"#;
        assert_eq!(
            decode_propose_review_output(review_out, &offer, &manifest).unwrap_err(),
            ContractError::EntrypointNotAllowed
        );
    }
}
