use std::collections::BTreeSet;
use std::fmt;
use std::sync::Arc;

use serde::{Deserialize, Deserializer, Serialize, Serializer};

use crate::{
    Capability, ContractError, Entrypoint, PluginAbi, PluginKind, MANIFEST_SCHEMA_VERSION,
    MAX_DATA_PACK_PAYLOAD_BYTES, MAX_FUEL, MAX_IO_BYTES, MAX_MANIFEST_BYTES, MAX_MEMORY_PAGES,
    MAX_WALL_MS, MAX_WASM_PAYLOAD_BYTES, MIN_MEMORY_PAGES, SIGNING_DOMAIN,
};

fn canonical_plugin_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 64
        && s.split('.').all(|segment| {
            let bytes = segment.as_bytes();
            bytes.first().is_some_and(u8::is_ascii_lowercase)
                && bytes
                    .last()
                    .is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
                && bytes
                    .iter()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
        })
}

fn canonical_signer_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 64
        && s.bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, b'-' | b'_'))
}

fn canonical_sha256_hex(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

fn canonical_license_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 64
        && s.as_bytes()[0].is_ascii_alphanumeric()
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'.' | b'+'))
}

macro_rules! validated_text {
    ($name:ident, $validator:ident) => {
        #[derive(Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
        pub struct $name(String);

        impl $name {
            pub fn parse(value: &str) -> Result<Self, ContractError> {
                if !$validator(value) {
                    return Err(ContractError::Malformed);
                }
                Ok(Self(value.to_owned()))
            }

            pub fn as_str(&self) -> &str {
                &self.0
            }
        }

        impl fmt::Debug for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str(concat!(stringify!($name), "(validated)"))
            }
        }

        impl Serialize for $name {
            fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                serializer.serialize_str(&self.0)
            }
        }

        impl<'de> Deserialize<'de> for $name {
            fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
                let value = String::deserialize(deserializer)?;
                Self::parse(&value).map_err(|_| serde::de::Error::custom("invalid bounded field"))
            }
        }
    };
}

validated_text!(PluginId, canonical_plugin_id);
validated_text!(SignerId, canonical_signer_id);
validated_text!(Sha256Hex, canonical_sha256_hex);
validated_text!(LicenseId, canonical_license_id);

impl Sha256Hex {
    pub fn bytes(&self) -> [u8; 32] {
        let mut out = [0_u8; 32];
        for (dst, pair) in out.iter_mut().zip(self.0.as_bytes().chunks_exact(2)) {
            let nibble = |c: u8| {
                if c.is_ascii_digit() {
                    c - b'0'
                } else {
                    c - b'a' + 10
                }
            };
            *dst = (nibble(pair[0]) << 4) | nibble(pair[1]);
        }
        out
    }
}

/// Strictly numeric `major.minor.patch` version. Numeric ordering prevents
/// lexical rollback attacks (e.g. `"1.10.0" > "1.2.0"`).
#[derive(Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct PluginVersion {
    parts: [u32; 3],
    value: String,
}

impl PluginVersion {
    pub fn parse(value: &str) -> Result<Self, ContractError> {
        let mut iter = value.split('.');
        let a = parse_semver_component(iter.next())?;
        let b = parse_semver_component(iter.next())?;
        let c = parse_semver_component(iter.next())?;
        if iter.next().is_some() {
            return Err(ContractError::Malformed);
        }
        Ok(Self {
            parts: [a, b, c],
            value: value.to_owned(),
        })
    }

    pub fn as_str(&self) -> &str {
        &self.value
    }

    pub const fn parts(&self) -> [u32; 3] {
        self.parts
    }
}

fn parse_semver_component(part: Option<&str>) -> Result<u32, ContractError> {
    let raw = part.ok_or(ContractError::Malformed)?;
    if raw.is_empty()
        || raw.len() > 10
        || (raw.len() > 1 && raw.starts_with('0'))
        || !raw.bytes().all(|b| b.is_ascii_digit())
    {
        return Err(ContractError::Malformed);
    }
    raw.parse::<u32>().map_err(|_| ContractError::Malformed)
}

impl fmt::Debug for PluginVersion {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("PluginVersion(validated)")
    }
}

impl Serialize for PluginVersion {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.value)
    }
}

impl<'de> Deserialize<'de> for PluginVersion {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = String::deserialize(deserializer)?;
        Self::parse(&value).map_err(|_| serde::de::Error::custom("invalid numeric version"))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct HostApiVersion {
    pub major: u16,
    pub minor: u16,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HostApiRange {
    pub major: u16,
    pub min_minor: u16,
    pub max_minor: u16,
}

impl HostApiRange {
    pub const fn accepts(self, host: HostApiVersion) -> bool {
        self.major == host.major && host.minor >= self.min_minor && host.minor <= self.max_minor
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ResourceCeilings {
    pub input_bytes: u32,
    pub output_bytes: u32,
    pub memory_pages: u32,
    pub fuel: u64,
    pub wall_ms: u32,
}

impl ResourceCeilings {
    pub const ZERO: Self = Self {
        input_bytes: 0,
        output_bytes: 0,
        memory_pages: 0,
        fuel: 0,
        wall_ms: 0,
    };

    pub const fn validate_for_wasm(self) -> Result<(), ContractError> {
        if self.input_bytes == 0
            || self.input_bytes > MAX_IO_BYTES
            || self.output_bytes == 0
            || self.output_bytes > MAX_IO_BYTES
            || self.memory_pages < MIN_MEMORY_PAGES
            || self.memory_pages > MAX_MEMORY_PAGES
            || self.fuel == 0
            || self.fuel > MAX_FUEL
            || self.wall_ms == 0
            || self.wall_ms > MAX_WALL_MS
        {
            return Err(ContractError::InvalidCeilings);
        }
        Ok(())
    }

    pub const fn intersect(self, other: &Self) -> Self {
        Self {
            input_bytes: min_u32(self.input_bytes, other.input_bytes),
            output_bytes: min_u32(self.output_bytes, other.output_bytes),
            memory_pages: min_u32(self.memory_pages, other.memory_pages),
            fuel: min_u64(self.fuel, other.fuel),
            wall_ms: min_u32(self.wall_ms, other.wall_ms),
        }
    }
}

const fn min_u32(a: u32, b: u32) -> u32 {
    if a < b {
        a
    } else {
        b
    }
}

const fn min_u64(a: u64, b: u64) -> u64 {
    if a < b {
        a
    } else {
        b
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct ManifestWire {
    schema_version: u16,
    id: PluginId,
    version: PluginVersion,
    kind: PluginKind,
    abi: PluginAbi,
    host_api: HostApiRange,
    payload_bytes: u32,
    payload_sha256: Sha256Hex,
    signer_id: SignerId,
    entrypoints: Vec<Entrypoint>,
    required_capabilities: Vec<Capability>,
    optional_capabilities: Vec<Capability>,
    ceilings: ResourceCeilings,
    license: LicenseId,
    source_sha256: Sha256Hex,
}

fn is_strictly_sorted_unique<T: Copy>(items: &[T], key: impl Fn(T) -> &'static str) -> bool {
    items.windows(2).all(|pair| key(pair[0]) < key(pair[1]))
}

/// Validated canonical v1 manifest retaining its exact original signed bytes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PluginManifestV1 {
    canonical_bytes: Arc<[u8]>,
    id: PluginId,
    version: PluginVersion,
    kind: PluginKind,
    abi: PluginAbi,
    host_api: HostApiRange,
    payload_bytes: u32,
    payload_sha256: Sha256Hex,
    signer_id: SignerId,
    entrypoints: Vec<Entrypoint>,
    required_capabilities: Vec<Capability>,
    optional_capabilities: Vec<Capability>,
    ceilings: ResourceCeilings,
    license: LicenseId,
    source_sha256: Sha256Hex,
}

impl PluginManifestV1 {
    /// Decode and strictly validate exact canonical compact UTF-8 JSON bytes.
    pub fn decode_canonical(bytes: &[u8]) -> Result<Self, ContractError> {
        if bytes.is_empty() {
            return Err(ContractError::EmptyInput);
        }
        if bytes.len() > MAX_MANIFEST_BYTES {
            return Err(ContractError::TooLarge);
        }
        let text = std::str::from_utf8(bytes).map_err(|_| ContractError::InvalidUtf8)?;
        let wire: ManifestWire =
            serde_json::from_str(text).map_err(|_| ContractError::Malformed)?;

        // Canonical byte check rejects trailing newlines, extra spaces,
        // reordered keys, alternative number spellings, or ASCII escapes.
        let canonical =
            serde_json::to_vec(&wire).map_err(|_| ContractError::NonCanonicalManifest)?;
        if canonical.as_slice() != bytes {
            return Err(ContractError::NonCanonicalManifest);
        }

        if wire.schema_version != MANIFEST_SCHEMA_VERSION {
            return Err(ContractError::UnsupportedSchemaVersion);
        }
        if wire.host_api.major == 0 || wire.host_api.min_minor > wire.host_api.max_minor {
            return Err(ContractError::Malformed);
        }
        if !is_strictly_sorted_unique(&wire.entrypoints, Entrypoint::wire_name)
            || !is_strictly_sorted_unique(&wire.required_capabilities, Capability::wire_name)
            || !is_strictly_sorted_unique(&wire.optional_capabilities, Capability::wire_name)
        {
            return Err(ContractError::UnsortedOrDuplicateList);
        }

        let required_set: BTreeSet<Capability> =
            wire.required_capabilities.iter().copied().collect();
        let optional_set: BTreeSet<Capability> =
            wire.optional_capabilities.iter().copied().collect();
        if !required_set.is_disjoint(&optional_set) {
            return Err(ContractError::OverlappingCapabilities);
        }

        match (wire.kind, wire.abi) {
            (PluginKind::CoreWasm, PluginAbi::Core1V1) => {
                if wire.payload_bytes == 0 || wire.payload_bytes > MAX_WASM_PAYLOAD_BYTES {
                    return Err(ContractError::TooLarge);
                }
                if wire.entrypoints.is_empty() {
                    return Err(ContractError::CapabilityEntrypointMismatch);
                }
                let declared_union: BTreeSet<Capability> =
                    required_set.union(&optional_set).copied().collect();
                let needed_union: BTreeSet<Capability> = wire
                    .entrypoints
                    .iter()
                    .flat_map(|ep| ep.required_capabilities().iter().copied())
                    .collect();
                if declared_union != needed_union {
                    return Err(ContractError::CapabilityEntrypointMismatch);
                }
                wire.ceilings.validate_for_wasm()?;
            }
            (PluginKind::DataPack, PluginAbi::DataV1) => {
                if wire.payload_bytes == 0 || wire.payload_bytes > MAX_DATA_PACK_PAYLOAD_BYTES {
                    return Err(ContractError::TooLarge);
                }
                if !wire.entrypoints.is_empty()
                    || !wire.required_capabilities.is_empty()
                    || !wire.optional_capabilities.is_empty()
                {
                    return Err(ContractError::CapabilityEntrypointMismatch);
                }
                if wire.ceilings != ResourceCeilings::ZERO {
                    return Err(ContractError::InvalidCeilings);
                }
            }
            _ => return Err(ContractError::IncompatibleKindAbi),
        }

        Ok(Self {
            canonical_bytes: Arc::from(bytes),
            id: wire.id,
            version: wire.version,
            kind: wire.kind,
            abi: wire.abi,
            host_api: wire.host_api,
            payload_bytes: wire.payload_bytes,
            payload_sha256: wire.payload_sha256,
            signer_id: wire.signer_id,
            entrypoints: wire.entrypoints,
            required_capabilities: wire.required_capabilities,
            optional_capabilities: wire.optional_capabilities,
            ceilings: wire.ceilings,
            license: wire.license,
            source_sha256: wire.source_sha256,
        })
    }

    pub fn canonical_bytes(&self) -> &[u8] {
        &self.canonical_bytes
    }

    pub(crate) fn canonical_bytes_arc(&self) -> Arc<[u8]> {
        Arc::clone(&self.canonical_bytes)
    }

    /// Exact byte sequence covered by the detached package Ed25519 signature.
    pub fn signing_message(&self) -> Vec<u8> {
        let mut msg = Vec::with_capacity(SIGNING_DOMAIN.len() + self.canonical_bytes.len());
        msg.extend_from_slice(SIGNING_DOMAIN);
        msg.extend_from_slice(&self.canonical_bytes);
        msg
    }

    pub fn id(&self) -> &PluginId {
        &self.id
    }

    pub fn version(&self) -> &PluginVersion {
        &self.version
    }

    pub const fn kind(&self) -> PluginKind {
        self.kind
    }

    pub const fn abi(&self) -> PluginAbi {
        self.abi
    }

    pub const fn host_api(&self) -> HostApiRange {
        self.host_api
    }

    pub const fn payload_bytes(&self) -> u32 {
        self.payload_bytes
    }

    pub fn payload_sha256(&self) -> &Sha256Hex {
        &self.payload_sha256
    }

    pub fn signer_id(&self) -> &SignerId {
        &self.signer_id
    }

    pub fn entrypoints(&self) -> &[Entrypoint] {
        &self.entrypoints
    }

    pub fn required_capabilities(&self) -> &[Capability] {
        &self.required_capabilities
    }

    pub fn optional_capabilities(&self) -> &[Capability] {
        &self.optional_capabilities
    }

    pub const fn ceilings(&self) -> ResourceCeilings {
        self.ceilings
    }

    pub fn license(&self) -> &LicenseId {
        &self.license
    }

    pub fn source_sha256(&self) -> &Sha256Hex {
        &self.source_sha256
    }
}
