//! Fixed 80-byte-header `.piwp` package framing and detached Ed25519
//! verification against an externally provisioned [`TrustStore`].
//!
//! Frame layout (exact length = `80 + manifest_len + payload_len`):
//! - `0..8`:   ASCII `PIWP` + version bytes `[0x00, 0x01, 0x00, 0x00]`
//! - `8..12`:  big-endian `u32` canonical manifest length (`1..=65536`)
//! - `12..16`: big-endian `u32` payload length (`1..=16777216`)
//! - `16..80`: raw 64-byte detached Ed25519 signature over `SIGNING_DOMAIN || manifest_bytes`
//! - `80..`:   exact canonical manifest bytes followed by exact payload bytes

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;

use plugin_contract::{
    PluginId, PluginManifestV1, Sha256Hex, SignerId, MAX_DATA_PACK_PAYLOAD_BYTES,
    MAX_MANIFEST_BYTES,
};
use ring::signature::{UnparsedPublicKey, ED25519};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use sha2::{Digest, Sha256};

use crate::PackageError;

pub const PACKAGE_MAGIC: [u8; 8] = [b'P', b'I', b'W', b'P', 0x00, 0x01, 0x00, 0x00];
pub const PACKAGE_SIGNATURE_BYTES: usize = 64;
pub const PACKAGE_HEADER_BYTES: usize = 8 + 4 + 4 + PACKAGE_SIGNATURE_BYTES;

fn valid_source_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 64
        && s.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'_'))
}

/// Validated trusted distribution source identifier with redacted `Debug`.
#[derive(Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct SourceId(String);

impl SourceId {
    pub fn parse(value: &str) -> Result<Self, PackageError> {
        if !valid_source_id(value) {
            return Err(PackageError::UntrustedSource);
        }
        Ok(Self(value.to_owned()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for SourceId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("SourceId(validated)")
    }
}

impl Serialize for SourceId {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.0)
    }
}

impl<'de> Deserialize<'de> for SourceId {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = String::deserialize(deserializer)?;
        Self::parse(&value).map_err(|_| serde::de::Error::custom("invalid source id"))
    }
}

/// Compute lowercase hex SHA-256 of exact bytes.
pub fn sha256_hex(bytes: &[u8]) -> Sha256Hex {
    let digest = Sha256::digest(bytes);
    let mut hex = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    Sha256Hex::parse(&hex).expect("SHA-256 hex is always 64 lowercase hex chars")
}

/// Known small-order / identity Ed25519 points rejected unconditionally.
fn is_weak_ed25519_public_key(key: &[u8; 32]) -> bool {
    const WEAK_POINTS: [[u8; 32]; 5] = [
        [0u8; 32],
        [
            1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
            0, 0, 0,
        ],
        [
            0xec, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
            0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
            0xff, 0xff, 0xff, 0x7f,
        ],
        [
            0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
            0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
            0x00, 0x00, 0x00, 0x80,
        ],
        [
            0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
            0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
            0x00, 0x00, 0x00, 0x80,
        ],
    ];
    WEAK_POINTS.contains(key)
}

/// Externally provisioned trusted publisher binding. Deliberately not `Deserialize`.
#[derive(Clone, PartialEq, Eq)]
pub struct TrustedSource {
    source_id: SourceId,
    signer_id: SignerId,
    public_key: [u8; 32],
    public_key_sha256: Sha256Hex,
    allowed_plugins: BTreeSet<PluginId>,
}

impl TrustedSource {
    pub fn new(
        source_id: SourceId,
        signer_id: SignerId,
        public_key: [u8; 32],
        allowed_plugins: impl IntoIterator<Item = PluginId>,
    ) -> Result<Self, PackageError> {
        if is_weak_ed25519_public_key(&public_key) {
            return Err(PackageError::InvalidPublicKey);
        }
        let allowed_plugins: BTreeSet<PluginId> = allowed_plugins.into_iter().collect();
        if allowed_plugins.is_empty() {
            return Err(PackageError::EmptyAllowlist);
        }
        let public_key_sha256 = sha256_hex(&public_key);
        Ok(Self {
            source_id,
            signer_id,
            public_key,
            public_key_sha256,
            allowed_plugins,
        })
    }

    pub fn source_id(&self) -> &SourceId {
        &self.source_id
    }

    pub fn signer_id(&self) -> &SignerId {
        &self.signer_id
    }

    pub fn public_key_sha256(&self) -> &Sha256Hex {
        &self.public_key_sha256
    }

    pub fn allows_plugin(&self, id: &PluginId) -> bool {
        self.allowed_plugins.contains(id)
    }
}

impl fmt::Debug for TrustedSource {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TrustedSource")
            .field("source_id", &self.source_id)
            .field("signer_id", &self.signer_id)
            .field("allowed_plugins_count", &self.allowed_plugins.len())
            .finish()
    }
}

/// Immutable host trust snapshot. Deliberately not `Deserialize`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct TrustStore {
    sources: BTreeMap<SourceId, TrustedSource>,
}

impl TrustStore {
    pub fn new(sources: impl IntoIterator<Item = TrustedSource>) -> Result<Self, PackageError> {
        let mut map = BTreeMap::new();
        for src in sources {
            if map.insert(src.source_id.clone(), src).is_some() {
                return Err(PackageError::DuplicateSource);
            }
        }
        Ok(Self { sources: map })
    }

    pub fn get(&self, source_id: &SourceId) -> Option<&TrustedSource> {
        self.sources.get(source_id)
    }
}

/// Cryptographically verified `.piwp` package bytes bound to a selected source.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VerifiedPackage {
    source_id: SourceId,
    signer_key_sha256: Sha256Hex,
    pack_sha256: Sha256Hex,
    manifest_sha256: Sha256Hex,
    manifest: PluginManifestV1,
    signature: [u8; PACKAGE_SIGNATURE_BYTES],
    payload: Vec<u8>,
    frame_bytes: Vec<u8>,
}

impl VerifiedPackage {
    pub fn source_id(&self) -> &SourceId {
        &self.source_id
    }

    pub fn signer_key_sha256(&self) -> &Sha256Hex {
        &self.signer_key_sha256
    }

    pub fn pack_sha256(&self) -> &Sha256Hex {
        &self.pack_sha256
    }

    pub fn manifest_sha256(&self) -> &Sha256Hex {
        &self.manifest_sha256
    }

    pub fn manifest(&self) -> &PluginManifestV1 {
        &self.manifest
    }

    pub fn signature(&self) -> &[u8; PACKAGE_SIGNATURE_BYTES] {
        &self.signature
    }

    pub fn payload(&self) -> &[u8] {
        &self.payload
    }

    pub fn frame_bytes(&self) -> &[u8] {
        &self.frame_bytes
    }
}

/// Assemble a canonical `.piwp` binary frame from an externally signed
/// manifest and payload, and immediately run full cryptographic admission.
pub fn assemble_verified(
    source_id: &SourceId,
    manifest_bytes: &[u8],
    payload: &[u8],
    signature: [u8; PACKAGE_SIGNATURE_BYTES],
    trust: &TrustStore,
) -> Result<VerifiedPackage, PackageError> {
    if manifest_bytes.is_empty() || manifest_bytes.len() > MAX_MANIFEST_BYTES {
        return Err(PackageError::InvalidHeader);
    }
    if payload.is_empty() || payload.len() > MAX_DATA_PACK_PAYLOAD_BYTES as usize {
        return Err(PackageError::InvalidHeader);
    }

    let manifest_len =
        u32::try_from(manifest_bytes.len()).map_err(|_| PackageError::InvalidHeader)?;
    let payload_len = u32::try_from(payload.len()).map_err(|_| PackageError::InvalidHeader)?;

    let mut frame = Vec::with_capacity(PACKAGE_HEADER_BYTES + manifest_bytes.len() + payload.len());
    frame.extend_from_slice(&PACKAGE_MAGIC);
    frame.extend_from_slice(&manifest_len.to_be_bytes());
    frame.extend_from_slice(&payload_len.to_be_bytes());
    frame.extend_from_slice(&signature);
    frame.extend_from_slice(manifest_bytes);
    frame.extend_from_slice(payload);

    verify_package(source_id, &frame, trust)
}

/// Parse and cryptographically verify a complete `.piwp` frame against the
/// caller-selected trusted source in `trust`.
pub fn verify_package(
    source_id: &SourceId,
    frame: &[u8],
    trust: &TrustStore,
) -> Result<VerifiedPackage, PackageError> {
    let source = trust.get(source_id).ok_or(PackageError::UntrustedSource)?;

    if frame.len() < PACKAGE_HEADER_BYTES {
        return Err(PackageError::InvalidHeader);
    }
    if frame[0..8] != PACKAGE_MAGIC {
        return Err(PackageError::InvalidHeader);
    }
    let manifest_len = u32::from_be_bytes([frame[8], frame[9], frame[10], frame[11]]) as usize;
    let payload_len = u32::from_be_bytes([frame[12], frame[13], frame[14], frame[15]]) as usize;
    if manifest_len == 0
        || manifest_len > MAX_MANIFEST_BYTES
        || payload_len == 0
        || payload_len > MAX_DATA_PACK_PAYLOAD_BYTES as usize
    {
        return Err(PackageError::InvalidHeader);
    }
    let expected_len = PACKAGE_HEADER_BYTES
        .checked_add(manifest_len)
        .and_then(|v| v.checked_add(payload_len))
        .ok_or(PackageError::FrameLengthMismatch)?;
    if frame.len() != expected_len {
        return Err(PackageError::FrameLengthMismatch);
    }

    let mut signature = [0u8; PACKAGE_SIGNATURE_BYTES];
    signature.copy_from_slice(&frame[16..PACKAGE_HEADER_BYTES]);

    let manifest_start = PACKAGE_HEADER_BYTES;
    let manifest_end = manifest_start + manifest_len;
    let manifest_slice = &frame[manifest_start..manifest_end];
    let payload_slice = &frame[manifest_end..];

    let manifest = PluginManifestV1::decode_canonical(manifest_slice)?;

    if manifest.signer_id() != source.signer_id() {
        return Err(PackageError::UntrustedSigner);
    }
    if !source.allows_plugin(manifest.id()) {
        return Err(PackageError::PluginNotAllowedBySource);
    }

    let signing_message = manifest.signing_message();
    let verifier = UnparsedPublicKey::new(&ED25519, &source.public_key);
    verifier
        .verify(&signing_message, &signature)
        .map_err(|_| PackageError::InvalidSignature)?;

    if manifest.payload_bytes() as usize != payload_slice.len() {
        return Err(PackageError::PayloadDigestMismatch);
    }
    let actual_payload_sha = sha256_hex(payload_slice);
    if &actual_payload_sha != manifest.payload_sha256() {
        return Err(PackageError::PayloadDigestMismatch);
    }

    Ok(VerifiedPackage {
        source_id: source.source_id.clone(),
        signer_key_sha256: source.public_key_sha256.clone(),
        pack_sha256: sha256_hex(frame),
        manifest_sha256: sha256_hex(manifest_slice),
        manifest,
        signature,
        payload: payload_slice.to_vec(),
        frame_bytes: frame.to_vec(),
    })
}
