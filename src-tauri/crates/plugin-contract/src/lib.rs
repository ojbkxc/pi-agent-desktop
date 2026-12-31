#![forbid(unsafe_code)]

//! Pure host-independent contract for isolated Core WASM plugins and static
//! data packs in `pi-agent-desktop`.
//!
//! This crate performs no filesystem I/O, process spawning, signature
//! verification, network access, or WASM execution. It defines:
//! - Canonical signed manifest validation ([`PluginManifestV1`]) separating
//!   non-executable `data_pack` packages from bounded `core_wasm` modules.
//! - Pure capability and resource-ceiling negotiation ([`negotiate`]) over
//!   in-process trusted [`HostOffer`] and [`UserGrant`] types (never
//!   wire-deserializable).
//! - Strict bounded typed I/O schemas ([`schema`]) for initial read-only and
//!   advisory plugin entrypoints.

pub mod manifest;
pub mod schema;

use std::collections::BTreeSet;
use std::sync::Arc;

use serde::{Deserialize, Serialize};

pub use manifest::{
    HostApiRange, HostApiVersion, LicenseId, PluginId, PluginManifestV1, PluginVersion,
    ResourceCeilings, Sha256Hex, SignerId,
};
pub use schema::{
    decode_format_tool_output, decode_propose_review_output, decode_redact_context_output,
    FormatToolOutputInput, FormatToolOutputResult, FormattedSection, ProposeReviewInput,
    ProposeReviewOutput, RedactContextInput, RedactContextOutput, RedactRuleCount, ReviewFinding,
    ReviewSeverity,
};

pub const MANIFEST_SCHEMA_VERSION: u16 = 1;
pub const IO_SCHEMA_VERSION: u16 = 1;
/// Domain-separation prefix prepended to exact canonical manifest bytes before
/// detached Ed25519 signing/verification in the package layer.
pub const SIGNING_DOMAIN: &[u8] = b"pi-desktop-plugin-pack-v1\0";

pub const MAX_MANIFEST_BYTES: usize = 65_536;
pub const MAX_WASM_PAYLOAD_BYTES: u32 = 2 * 1024 * 1024;
pub const MAX_DATA_PACK_PAYLOAD_BYTES: u32 = 16 * 1024 * 1024;
pub const MAX_IO_BYTES: u32 = 65_536;
/// Guest memory ceiling in standard 64 KiB WASM pages (16 MiB total, including
/// the two dedicated non-overlapping host I/O pages appended above initial memory).
pub const MAX_MEMORY_PAGES: u32 = 256;
/// Minimum pages needed for at least 1 guest page + 2 host I/O pages.
pub const MIN_MEMORY_PAGES: u32 = 3;
pub const MAX_FUEL: u64 = 100_000_000;
pub const MAX_WALL_MS: u32 = 5_000;

pub const CORE_WASM_EXPORT_FUNCTION: &str = "pi_transform";
pub const CORE_WASM_EXPORT_MEMORY: &str = "memory";

/// Coarse redacted error codes; never reflects untrusted caller strings.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ContractError {
    EmptyInput,
    TooLarge,
    InvalidUtf8,
    NonCanonicalManifest,
    UnsupportedSchemaVersion,
    Malformed,
    IncompatibleKindAbi,
    UnsortedOrDuplicateList,
    OverlappingCapabilities,
    CapabilityEntrypointMismatch,
    InvalidCeilings,
    NotExecutable,
    IncompatibleHostApi,
    MissingRequiredCapability,
    NoEligibleEntrypoint,
    ManifestMismatch,
    EntrypointNotAllowed,
    OutputTooLarge,
    UnsafePath,
    UnsafeText,
    SchemaViolation,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PluginKind {
    CoreWasm,
    DataPack,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PluginAbi {
    Core1V1,
    DataV1,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Capability {
    FormatToolOutput,
    ProposeReviewFindings,
    RedactContext,
}

impl Capability {
    pub const fn wire_name(self) -> &'static str {
        match self {
            Self::FormatToolOutput => "format_tool_output",
            Self::ProposeReviewFindings => "propose_review_findings",
            Self::RedactContext => "redact_context",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Entrypoint {
    FormatToolOutput,
    ProposeReviewFindings,
    RedactContext,
}

impl Entrypoint {
    pub const fn wire_name(self) -> &'static str {
        match self {
            Self::FormatToolOutput => "format_tool_output",
            Self::ProposeReviewFindings => "propose_review_findings",
            Self::RedactContext => "redact_context",
        }
    }

    pub const fn required_capabilities(self) -> &'static [Capability] {
        match self {
            Self::FormatToolOutput => &[Capability::FormatToolOutput],
            Self::ProposeReviewFindings => &[Capability::ProposeReviewFindings],
            Self::RedactContext => &[Capability::RedactContext],
        }
    }
}

/// Trusted in-process host eligibility offer. Deliberately not `Deserialize`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HostOffer {
    host_api: HostApiVersion,
    supported_capabilities: BTreeSet<Capability>,
    ceilings: ResourceCeilings,
}

impl HostOffer {
    pub fn new(
        host_api: HostApiVersion,
        supported_capabilities: impl IntoIterator<Item = Capability>,
        ceilings: ResourceCeilings,
    ) -> Result<Self, ContractError> {
        if host_api.major == 0 {
            return Err(ContractError::Malformed);
        }
        ceilings.validate_for_wasm()?;
        Ok(Self {
            host_api,
            supported_capabilities: supported_capabilities.into_iter().collect(),
            ceilings,
        })
    }

    pub const fn host_api(&self) -> HostApiVersion {
        self.host_api
    }

    pub fn supported_capabilities(&self) -> &BTreeSet<Capability> {
        &self.supported_capabilities
    }

    pub const fn ceilings(&self) -> ResourceCeilings {
        self.ceilings
    }
}

/// Trusted in-process user consent grant. Deliberately not `Deserialize`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UserGrant {
    granted_capabilities: BTreeSet<Capability>,
}

impl UserGrant {
    pub fn new(granted_capabilities: impl IntoIterator<Item = Capability>) -> Self {
        Self {
            granted_capabilities: granted_capabilities.into_iter().collect(),
        }
    }

    pub fn granted_capabilities(&self) -> &BTreeSet<Capability> {
        &self.granted_capabilities
    }
}

/// Pure eligibility result bound to exact canonical manifest bytes.
/// Deliberately not `Deserialize`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NegotiatedOffer {
    manifest_bytes: Arc<[u8]>,
    plugin_id: PluginId,
    version: PluginVersion,
    payload_sha256: Sha256Hex,
    eligible_entrypoints: BTreeSet<Entrypoint>,
    effective_capabilities: BTreeSet<Capability>,
    effective_ceilings: ResourceCeilings,
}

impl NegotiatedOffer {
    pub fn plugin_id(&self) -> &PluginId {
        &self.plugin_id
    }

    pub fn version(&self) -> &PluginVersion {
        &self.version
    }

    pub fn payload_sha256(&self) -> &Sha256Hex {
        &self.payload_sha256
    }

    pub fn eligible_entrypoints(&self) -> &BTreeSet<Entrypoint> {
        &self.eligible_entrypoints
    }

    pub fn effective_capabilities(&self) -> &BTreeSet<Capability> {
        &self.effective_capabilities
    }

    pub const fn effective_ceilings(&self) -> ResourceCeilings {
        self.effective_ceilings
    }

    pub fn canonical_manifest_bytes(&self) -> &[u8] {
        &self.manifest_bytes
    }

    /// Re-verify that `manifest` has byte-identical canonical signed bytes and
    /// that `entrypoint` was negotiated as eligible.
    pub fn allows(
        &self,
        manifest: &PluginManifestV1,
        entrypoint: Entrypoint,
    ) -> Result<(), ContractError> {
        if manifest.canonical_bytes() != self.manifest_bytes.as_ref() {
            return Err(ContractError::ManifestMismatch);
        }
        if !self.eligible_entrypoints.contains(&entrypoint) {
            return Err(ContractError::EntrypointNotAllowed);
        }
        Ok(())
    }
}

/// Intersect a validated `core_wasm` manifest against the host's supported
/// offer and the user's explicit grant.
///
/// Static `data_pack` manifests are always rejected here because they are
/// non-executable by contract.
pub fn negotiate(
    manifest: &PluginManifestV1,
    host_offer: &HostOffer,
    user_grant: &UserGrant,
) -> Result<NegotiatedOffer, ContractError> {
    if manifest.kind() != PluginKind::CoreWasm || manifest.abi() != PluginAbi::Core1V1 {
        return Err(ContractError::NotExecutable);
    }
    if !manifest.host_api().accepts(host_offer.host_api()) {
        return Err(ContractError::IncompatibleHostApi);
    }

    let available: BTreeSet<Capability> = host_offer
        .supported_capabilities()
        .intersection(user_grant.granted_capabilities())
        .copied()
        .collect();

    if !manifest
        .required_capabilities()
        .iter()
        .all(|cap| available.contains(cap))
    {
        return Err(ContractError::MissingRequiredCapability);
    }

    let declared_caps: BTreeSet<Capability> = manifest
        .required_capabilities()
        .iter()
        .chain(manifest.optional_capabilities().iter())
        .copied()
        .collect();

    let eligible_entrypoints: BTreeSet<Entrypoint> = manifest
        .entrypoints()
        .iter()
        .copied()
        .filter(|ep| {
            ep.required_capabilities()
                .iter()
                .all(|cap| available.contains(cap) && declared_caps.contains(cap))
        })
        .collect();

    if eligible_entrypoints.is_empty() {
        return Err(ContractError::NoEligibleEntrypoint);
    }

    // Keep only capabilities reachable from actually eligible entrypoints.
    let effective_capabilities: BTreeSet<Capability> = eligible_entrypoints
        .iter()
        .flat_map(|ep| ep.required_capabilities().iter().copied())
        .collect();

    let effective_ceilings = manifest.ceilings().intersect(&host_offer.ceilings());
    effective_ceilings.validate_for_wasm()?;

    Ok(NegotiatedOffer {
        manifest_bytes: manifest.canonical_bytes_arc(),
        plugin_id: manifest.id().clone(),
        version: manifest.version().clone(),
        payload_sha256: manifest.payload_sha256().clone(),
        eligible_entrypoints,
        effective_capabilities,
        effective_ceilings,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn canonical_wasm_manifest_json(
        entrypoints: &str,
        required: &str,
        optional: &str,
        ceilings: &str,
    ) -> String {
        format!(
            concat!(
                r#"{{"schema_version":1,"id":"pi.context.redact","version":"1.2.3","#,
                r#""kind":"core_wasm","abi":"core1_v1","#,
                r#""host_api":{{"major":1,"min_minor":0,"max_minor":2}},"#,
                r#""payload_bytes":8192,"#,
                r#""payload_sha256":"1111111111111111111111111111111111111111111111111111111111111111","#,
                r#""signer_id":"pi_official_preview","#,
                r#""entrypoints":[{}],"#,
                r#""required_capabilities":[{}],"#,
                r#""optional_capabilities":[{}],"#,
                r#""ceilings":{},"#,
                r#""license":"MIT","#,
                r#""source_sha256":"2222222222222222222222222222222222222222222222222222222222222222"}}"#
            ),
            entrypoints, required, optional, ceilings
        )
    }

    fn default_ceilings_json() -> &'static str {
        r#"{"input_bytes":65536,"output_bytes":32768,"memory_pages":128,"fuel":5000000,"wall_ms":1500}"#
    }

    fn default_host_offer() -> HostOffer {
        HostOffer::new(
            HostApiVersion { major: 1, minor: 1 },
            [
                Capability::RedactContext,
                Capability::FormatToolOutput,
                Capability::ProposeReviewFindings,
            ],
            ResourceCeilings {
                input_bytes: 32_768,
                output_bytes: 16_384,
                memory_pages: 64,
                fuel: 2_000_000,
                wall_ms: 1_000,
            },
        )
        .expect("valid host offer")
    }

    #[test]
    fn canonical_wasm_manifest_roundtrips_and_negotiates_effective_intersection() {
        let json = canonical_wasm_manifest_json(
            r#""format_tool_output","redact_context""#,
            r#""redact_context""#,
            r#""format_tool_output""#,
            default_ceilings_json(),
        );
        let manifest = PluginManifestV1::decode_canonical(json.as_bytes()).expect("valid manifest");
        assert_eq!(manifest.id().as_str(), "pi.context.redact");
        assert_eq!(manifest.version().as_str(), "1.2.3");
        assert!(manifest.signing_message().starts_with(SIGNING_DOMAIN));
        assert_eq!(
            &manifest.signing_message()[SIGNING_DOMAIN.len()..],
            json.as_bytes()
        );

        let host = default_host_offer();
        let grant = UserGrant::new([Capability::RedactContext]);
        let offer = negotiate(&manifest, &host, &grant).expect("negotiated");

        assert_eq!(
            offer.eligible_entrypoints(),
            &BTreeSet::from([Entrypoint::RedactContext])
        );
        assert_eq!(
            offer.effective_capabilities(),
            &BTreeSet::from([Capability::RedactContext])
        );
        assert_eq!(
            offer.effective_ceilings(),
            ResourceCeilings {
                input_bytes: 32_768,
                output_bytes: 16_384,
                memory_pages: 64,
                fuel: 2_000_000,
                wall_ms: 1_000,
            }
        );
        assert_eq!(offer.allows(&manifest, Entrypoint::RedactContext), Ok(()));
        assert_eq!(
            offer.allows(&manifest, Entrypoint::FormatToolOutput),
            Err(ContractError::EntrypointNotAllowed)
        );
    }

    #[test]
    fn data_pack_manifest_is_valid_but_never_executable() {
        let json = concat!(
            r#"{"schema_version":1,"id":"pi.skills.playbook","version":"0.2.0","#,
            r#""kind":"data_pack","abi":"data_v1","#,
            r#""host_api":{"major":1,"min_minor":0,"max_minor":0},"#,
            r#""payload_bytes":4096,"#,
            r#""payload_sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","#,
            r#""signer_id":"pi_catalog","#,
            r#""entrypoints":[],"required_capabilities":[],"optional_capabilities":[],"#,
            r#""ceilings":{"input_bytes":0,"output_bytes":0,"memory_pages":0,"fuel":0,"wall_ms":0},"#,
            r#""license":"Apache-2.0","#,
            r#""source_sha256":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}"#
        );
        let manifest = PluginManifestV1::decode_canonical(json.as_bytes()).expect("valid pack");
        assert_eq!(manifest.kind(), PluginKind::DataPack);
        assert_eq!(manifest.abi(), PluginAbi::DataV1);

        let err = negotiate(
            &manifest,
            &default_host_offer(),
            &UserGrant::new([Capability::RedactContext]),
        )
        .unwrap_err();
        assert_eq!(err, ContractError::NotExecutable);
    }

    #[test]
    fn manifest_rejects_noncanonical_whitespace_trailing_newline_and_reordered_keys() {
        let json = canonical_wasm_manifest_json(
            r#""redact_context""#,
            r#""redact_context""#,
            "",
            default_ceilings_json(),
        );
        let with_newline = format!("{json}\n");
        assert_eq!(
            PluginManifestV1::decode_canonical(with_newline.as_bytes()).unwrap_err(),
            ContractError::NonCanonicalManifest
        );
        let with_space = json.replacen(":", ": ", 1);
        assert_eq!(
            PluginManifestV1::decode_canonical(with_space.as_bytes()).unwrap_err(),
            ContractError::NonCanonicalManifest
        );
        let reordered = json.replace(
            r#""schema_version":1,"id":"pi.context.redact""#,
            r#""id":"pi.context.redact","schema_version":1"#,
        );
        assert_eq!(
            PluginManifestV1::decode_canonical(reordered.as_bytes()).unwrap_err(),
            ContractError::NonCanonicalManifest
        );
    }

    #[test]
    fn manifest_rejects_unsorted_overlapping_or_mismatched_capabilities() {
        let unsorted = canonical_wasm_manifest_json(
            r#""redact_context","format_tool_output""#,
            r#""format_tool_output","redact_context""#,
            "",
            default_ceilings_json(),
        );
        assert_eq!(
            PluginManifestV1::decode_canonical(unsorted.as_bytes()).unwrap_err(),
            ContractError::UnsortedOrDuplicateList
        );

        let overlapping = canonical_wasm_manifest_json(
            r#""redact_context""#,
            r#""redact_context""#,
            r#""redact_context""#,
            default_ceilings_json(),
        );
        assert_eq!(
            PluginManifestV1::decode_canonical(overlapping.as_bytes()).unwrap_err(),
            ContractError::OverlappingCapabilities
        );

        let excess_cap = canonical_wasm_manifest_json(
            r#""redact_context""#,
            r#""format_tool_output","redact_context""#,
            "",
            default_ceilings_json(),
        );
        assert_eq!(
            PluginManifestV1::decode_canonical(excess_cap.as_bytes()).unwrap_err(),
            ContractError::CapabilityEntrypointMismatch
        );
    }

    #[test]
    fn manifest_rejects_invalid_kind_abi_and_out_of_bounds_ceilings() {
        let bad_pair = canonical_wasm_manifest_json(
            r#""redact_context""#,
            r#""redact_context""#,
            "",
            default_ceilings_json(),
        )
        .replace(r#""abi":"core1_v1""#, r#""abi":"data_v1""#);
        assert_eq!(
            PluginManifestV1::decode_canonical(bad_pair.as_bytes()).unwrap_err(),
            ContractError::IncompatibleKindAbi
        );

        let too_many_pages = canonical_wasm_manifest_json(
            r#""redact_context""#,
            r#""redact_context""#,
            "",
            r#"{"input_bytes":65536,"output_bytes":32768,"memory_pages":257,"fuel":5000000,"wall_ms":1500}"#,
        );
        assert_eq!(
            PluginManifestV1::decode_canonical(too_many_pages.as_bytes()).unwrap_err(),
            ContractError::InvalidCeilings
        );

        let too_few_pages = canonical_wasm_manifest_json(
            r#""redact_context""#,
            r#""redact_context""#,
            "",
            r#"{"input_bytes":65536,"output_bytes":32768,"memory_pages":2,"fuel":5000000,"wall_ms":1500}"#,
        );
        assert_eq!(
            PluginManifestV1::decode_canonical(too_few_pages.as_bytes()).unwrap_err(),
            ContractError::InvalidCeilings
        );
    }

    #[test]
    fn negotiate_rejects_missing_required_capability_and_incompatible_host_api() {
        let json = canonical_wasm_manifest_json(
            r#""redact_context""#,
            r#""redact_context""#,
            "",
            default_ceilings_json(),
        );
        let manifest = PluginManifestV1::decode_canonical(json.as_bytes()).expect("valid");

        assert_eq!(
            negotiate(&manifest, &default_host_offer(), &UserGrant::new([])).unwrap_err(),
            ContractError::MissingRequiredCapability
        );

        let wrong_major = HostOffer::new(
            HostApiVersion { major: 2, minor: 0 },
            [Capability::RedactContext],
            default_host_offer().ceilings(),
        )
        .expect("valid host");
        assert_eq!(
            negotiate(
                &manifest,
                &wrong_major,
                &UserGrant::new([Capability::RedactContext])
            )
            .unwrap_err(),
            ContractError::IncompatibleHostApi
        );
    }

    #[test]
    fn negotiated_offer_rejects_different_signed_manifest_with_same_payload_hash() {
        let json_a = canonical_wasm_manifest_json(
            r#""redact_context""#,
            r#""redact_context""#,
            "",
            default_ceilings_json(),
        );
        let json_b = json_a.replace(r#""version":"1.2.3""#, r#""version":"1.2.4""#);
        let manifest_a = PluginManifestV1::decode_canonical(json_a.as_bytes()).expect("a");
        let manifest_b = PluginManifestV1::decode_canonical(json_b.as_bytes()).expect("b");
        assert_eq!(manifest_a.payload_sha256(), manifest_b.payload_sha256());

        let offer = negotiate(
            &manifest_a,
            &default_host_offer(),
            &UserGrant::new([Capability::RedactContext]),
        )
        .expect("offer for a");
        assert_eq!(
            offer.allows(&manifest_b, Entrypoint::RedactContext),
            Err(ContractError::ManifestMismatch)
        );
    }

    #[test]
    fn version_ordering_is_numeric_and_debug_output_is_redacted() {
        let v1_2 = PluginVersion::parse("1.2.0").expect("v1.2.0");
        let v1_10 = PluginVersion::parse("1.10.0").expect("v1.10.0");
        assert!(v1_10 > v1_2);
        assert_eq!(
            PluginVersion::parse("01.2.0"),
            Err(ContractError::Malformed)
        );
        assert_eq!(
            PluginVersion::parse("1.2.0-beta.1"),
            Err(ContractError::Malformed)
        );

        let id = PluginId::parse("pi.secret.sentinel").expect("id");
        let signer = SignerId::parse("signer_sentinel").expect("signer");
        let sha = Sha256Hex::parse(&"a".repeat(64)).expect("sha");
        assert!(!format!("{id:?}").contains("sentinel"));
        assert!(!format!("{signer:?}").contains("sentinel"));
        assert!(!format!("{sha:?}").contains("aaaa"));
        assert_eq!(sha.bytes(), [0xaa; 32]);
    }
}
