//! Bounded canonical catalog schema (`catalog.json`) with anti-rollback high
//! water marks, single-step rollback records, and `InstalledInactive` /
//! `Disabled` / `RemovedTombstone` state transitions.

use std::collections::{BTreeMap, BTreeSet};

use plugin_contract::{PluginAbi, PluginId, PluginKind, PluginVersion, Sha256Hex, SignerId};
use serde::{Deserialize, Serialize};

use crate::package::{sha256_hex, SourceId, VerifiedPackage};
use crate::PackageError;

pub const CATALOG_SCHEMA_VERSION: u16 = 1;
pub const MAX_CATALOG_IDENTITIES: usize = 128;
pub const MAX_RETAINED_OBJECTS: usize = 256;
pub const MAX_TOTAL_OBJECT_BYTES: u64 = 128 * 1024 * 1024;
pub const MAX_CATALOG_BYTES: usize = 256 * 1024;

/// Authoritative installation state. There is no `Active` or `Enabled` state
/// in the package store: runtime invocation authorization lives separately.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InstallState {
    InstalledInactive,
    Disabled,
    RemovedTombstone,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RollbackRecord {
    pub version: PluginVersion,
    pub pack_sha256: Sha256Hex,
    pub manifest_sha256: Sha256Hex,
    pub payload_sha256: Sha256Hex,
    pub pack_bytes: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CatalogEntry {
    pub id: PluginId,
    pub kind: PluginKind,
    pub abi: PluginAbi,
    pub source_id: SourceId,
    pub signer_id: SignerId,
    pub signer_key_sha256: Sha256Hex,
    pub state: InstallState,
    pub current_version: Option<PluginVersion>,
    pub current_pack_sha256: Option<Sha256Hex>,
    pub current_manifest_sha256: Option<Sha256Hex>,
    pub current_payload_sha256: Option<Sha256Hex>,
    pub current_pack_bytes: u64,
    /// Monotonic anti-rollback watermark across installs, rollbacks, and removals.
    pub highest_version: PluginVersion,
    pub highest_pack_sha256: Sha256Hex,
    pub rollback: Option<RollbackRecord>,
}

impl CatalogEntry {
    pub fn referenced_pack_digests(&self) -> Vec<&Sha256Hex> {
        let mut out = Vec::with_capacity(2);
        if let Some(ref cur) = self.current_pack_sha256 {
            out.push(cur);
        }
        if let Some(ref rb) = self.rollback {
            out.push(&rb.pack_sha256);
        }
        out
    }

    fn validate(&self) -> Result<(), PackageError> {
        match (self.kind, self.abi) {
            (PluginKind::CoreWasm, PluginAbi::Core1V1)
            | (PluginKind::DataPack, PluginAbi::DataV1) => {}
            _ => return Err(PackageError::CorruptCatalog),
        }
        match self.state {
            InstallState::InstalledInactive | InstallState::Disabled => {
                let version = self
                    .current_version
                    .as_ref()
                    .ok_or(PackageError::CorruptCatalog)?;
                let cur_pack = self
                    .current_pack_sha256
                    .as_ref()
                    .ok_or(PackageError::CorruptCatalog)?;
                if self.current_manifest_sha256.is_none()
                    || self.current_payload_sha256.is_none()
                    || self.current_pack_bytes == 0
                {
                    return Err(PackageError::CorruptCatalog);
                }
                if version > &self.highest_version {
                    return Err(PackageError::CorruptCatalog);
                }
                if version == &self.highest_version && cur_pack != &self.highest_pack_sha256 {
                    return Err(PackageError::CorruptCatalog);
                }
                if let Some(ref rb) = self.rollback {
                    if rb.pack_bytes == 0 || &rb.version >= version {
                        return Err(PackageError::CorruptCatalog);
                    }
                }
            }
            InstallState::RemovedTombstone => {
                if self.current_version.is_some()
                    || self.current_pack_sha256.is_some()
                    || self.current_manifest_sha256.is_some()
                    || self.current_payload_sha256.is_some()
                    || self.current_pack_bytes != 0
                    || self.rollback.is_some()
                {
                    return Err(PackageError::CorruptCatalog);
                }
            }
        }
        Ok(())
    }
}

/// CAS stamp binding catalog revision and exact canonical bytes SHA-256.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CatalogStamp {
    pub revision: u64,
    pub state_sha256: Sha256Hex,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct CatalogWire {
    schema_version: u16,
    revision: u64,
    entries: Vec<CatalogEntry>,
}

/// In-memory validated authoritative catalog snapshot.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CatalogSnapshot {
    revision: u64,
    entries: BTreeMap<PluginId, CatalogEntry>,
    canonical_bytes: Vec<u8>,
    state_sha256: Sha256Hex,
}

impl CatalogSnapshot {
    pub fn empty() -> Self {
        Self::from_parts(0, BTreeMap::new()).expect("empty catalog is valid")
    }

    pub(crate) fn from_parts(
        revision: u64,
        entries: BTreeMap<PluginId, CatalogEntry>,
    ) -> Result<Self, PackageError> {
        if entries.len() > MAX_CATALOG_IDENTITIES {
            return Err(PackageError::CapacityExceeded);
        }
        for entry in entries.values() {
            entry.validate()?;
        }
        let wire = CatalogWire {
            schema_version: CATALOG_SCHEMA_VERSION,
            revision,
            entries: entries.values().cloned().collect(),
        };
        let canonical_bytes =
            serde_json::to_vec(&wire).map_err(|_| PackageError::CorruptCatalog)?;
        if canonical_bytes.len() > MAX_CATALOG_BYTES {
            return Err(PackageError::CapacityExceeded);
        }
        let state_sha256 = sha256_hex(&canonical_bytes);
        Ok(Self {
            revision,
            entries,
            canonical_bytes,
            state_sha256,
        })
    }

    pub fn decode_canonical(bytes: &[u8]) -> Result<Self, PackageError> {
        if bytes.is_empty() || bytes.len() > MAX_CATALOG_BYTES {
            return Err(PackageError::CorruptCatalog);
        }
        let text = std::str::from_utf8(bytes).map_err(|_| PackageError::CorruptCatalog)?;
        let wire: CatalogWire =
            serde_json::from_str(text).map_err(|_| PackageError::CorruptCatalog)?;
        if wire.schema_version != CATALOG_SCHEMA_VERSION {
            return Err(PackageError::CorruptCatalog);
        }
        if wire.entries.len() > MAX_CATALOG_IDENTITIES {
            return Err(PackageError::CorruptCatalog);
        }
        if !wire
            .entries
            .windows(2)
            .all(|pair| pair[0].id.as_str() < pair[1].id.as_str())
        {
            return Err(PackageError::CorruptCatalog);
        }
        let mut map = BTreeMap::new();
        for entry in wire.entries {
            entry.validate()?;
            map.insert(entry.id.clone(), entry);
        }
        let canonical = serde_json::to_vec(&CatalogWire {
            schema_version: CATALOG_SCHEMA_VERSION,
            revision: wire.revision,
            entries: map.values().cloned().collect(),
        })
        .map_err(|_| PackageError::CorruptCatalog)?;
        if canonical.as_slice() != bytes {
            return Err(PackageError::CorruptCatalog);
        }
        let state_sha256 = sha256_hex(&canonical);
        Ok(Self {
            revision: wire.revision,
            entries: map,
            canonical_bytes: canonical,
            state_sha256,
        })
    }

    pub const fn revision(&self) -> u64 {
        self.revision
    }

    pub fn stamp(&self) -> CatalogStamp {
        CatalogStamp {
            revision: self.revision,
            state_sha256: self.state_sha256.clone(),
        }
    }

    pub fn canonical_bytes(&self) -> &[u8] {
        &self.canonical_bytes
    }

    pub fn entry(&self, id: &PluginId) -> Option<&CatalogEntry> {
        self.entries.get(id)
    }

    pub fn entries(&self) -> &BTreeMap<PluginId, CatalogEntry> {
        &self.entries
    }

    pub fn referenced_pack_digests(&self) -> BTreeSet<Sha256Hex> {
        self.entries
            .values()
            .flat_map(|entry| entry.referenced_pack_digests().into_iter().cloned())
            .collect()
    }

    /// Compute the next catalog after installing or upgrading `pkg`.
    pub(crate) fn plan_install_or_update(
        &self,
        pkg: &VerifiedPackage,
    ) -> Result<Self, PackageError> {
        let mut next = self.entries.clone();
        let manifest = pkg.manifest();
        let id = manifest.id();
        let new_bytes = pkg.frame_bytes().len() as u64;

        match next.get(id) {
            None => {
                if next.len() >= MAX_CATALOG_IDENTITIES {
                    return Err(PackageError::CapacityExceeded);
                }
                let entry = CatalogEntry {
                    id: id.clone(),
                    kind: manifest.kind(),
                    abi: manifest.abi(),
                    source_id: pkg.source_id().clone(),
                    signer_id: manifest.signer_id().clone(),
                    signer_key_sha256: pkg.signer_key_sha256().clone(),
                    state: InstallState::InstalledInactive,
                    current_version: Some(manifest.version().clone()),
                    current_pack_sha256: Some(pkg.pack_sha256().clone()),
                    current_manifest_sha256: Some(pkg.manifest_sha256().clone()),
                    current_payload_sha256: Some(manifest.payload_sha256().clone()),
                    current_pack_bytes: new_bytes,
                    highest_version: manifest.version().clone(),
                    highest_pack_sha256: pkg.pack_sha256().clone(),
                    rollback: None,
                };
                next.insert(id.clone(), entry);
            }
            Some(existing) => {
                if existing.source_id != *pkg.source_id() {
                    return Err(PackageError::SourceChanged);
                }
                if existing.signer_id != *manifest.signer_id()
                    || existing.signer_key_sha256 != *pkg.signer_key_sha256()
                {
                    return Err(PackageError::SignerKeyChanged);
                }
                if existing.kind != manifest.kind() || existing.abi != manifest.abi() {
                    return Err(PackageError::KindOrAbiChanged);
                }
                if manifest.version() < &existing.highest_version {
                    return Err(PackageError::RollbackOrDowngradeRejected);
                }
                if manifest.version() == &existing.highest_version {
                    if pkg.pack_sha256() != &existing.highest_pack_sha256 {
                        return Err(PackageError::SameVersionDifferentBytes);
                    }
                    // Allow idempotent re-install from tombstone of the exact highest verified bytes,
                    // or reject redundant same-bytes install while already installed.
                    if existing.state != InstallState::RemovedTombstone {
                        return Err(PackageError::RollbackOrDowngradeRejected);
                    }
                }

                // Preserve Disabled across upgrades; fresh/reinstalled tombstone lands in InstalledInactive.
                let next_state = match existing.state {
                    InstallState::Disabled => InstallState::Disabled,
                    InstallState::InstalledInactive | InstallState::RemovedTombstone => {
                        InstallState::InstalledInactive
                    }
                };
                let rollback = match (
                    existing.state,
                    &existing.current_version,
                    &existing.current_pack_sha256,
                    &existing.current_manifest_sha256,
                    &existing.current_payload_sha256,
                ) {
                    (
                        InstallState::InstalledInactive | InstallState::Disabled,
                        Some(ver),
                        Some(pack),
                        Some(man),
                        Some(pay),
                    ) => Some(RollbackRecord {
                        version: ver.clone(),
                        pack_sha256: pack.clone(),
                        manifest_sha256: man.clone(),
                        payload_sha256: pay.clone(),
                        pack_bytes: existing.current_pack_bytes,
                    }),
                    _ => None,
                };

                let entry = CatalogEntry {
                    id: id.clone(),
                    kind: existing.kind,
                    abi: existing.abi,
                    source_id: existing.source_id.clone(),
                    signer_id: existing.signer_id.clone(),
                    signer_key_sha256: existing.signer_key_sha256.clone(),
                    state: next_state,
                    current_version: Some(manifest.version().clone()),
                    current_pack_sha256: Some(pkg.pack_sha256().clone()),
                    current_manifest_sha256: Some(pkg.manifest_sha256().clone()),
                    current_payload_sha256: Some(manifest.payload_sha256().clone()),
                    current_pack_bytes: new_bytes,
                    highest_version: manifest.version().clone(),
                    highest_pack_sha256: pkg.pack_sha256().clone(),
                    rollback,
                };
                next.insert(id.clone(), entry);
            }
        }

        let next_rev = self
            .revision
            .checked_add(1)
            .ok_or(PackageError::CapacityExceeded)?;
        Self::from_parts(next_rev, next)
    }

    pub(crate) fn plan_disable(&self, id: &PluginId) -> Result<Self, PackageError> {
        let mut next = self.entries.clone();
        let entry = next.get_mut(id).ok_or(PackageError::NotInstalled)?;
        match entry.state {
            InstallState::InstalledInactive => {
                entry.state = InstallState::Disabled;
            }
            InstallState::Disabled => return Err(PackageError::AlreadyDisabled),
            InstallState::RemovedTombstone => return Err(PackageError::NotInstalled),
        }
        let next_rev = self
            .revision
            .checked_add(1)
            .ok_or(PackageError::CapacityExceeded)?;
        Self::from_parts(next_rev, next)
    }

    pub(crate) fn plan_reopen_inactive(&self, id: &PluginId) -> Result<Self, PackageError> {
        let mut next = self.entries.clone();
        let entry = next.get_mut(id).ok_or(PackageError::NotInstalled)?;
        match entry.state {
            InstallState::Disabled => {
                entry.state = InstallState::InstalledInactive;
            }
            InstallState::InstalledInactive => return Err(PackageError::NotDisabled),
            InstallState::RemovedTombstone => return Err(PackageError::NotInstalled),
        }
        let next_rev = self
            .revision
            .checked_add(1)
            .ok_or(PackageError::CapacityExceeded)?;
        Self::from_parts(next_rev, next)
    }

    pub(crate) fn plan_remove(&self, id: &PluginId) -> Result<Self, PackageError> {
        let mut next = self.entries.clone();
        let entry = next.get_mut(id).ok_or(PackageError::NotInstalled)?;
        if entry.state == InstallState::RemovedTombstone {
            return Err(PackageError::NotInstalled);
        }
        // Retain anti-rollback watermark as tombstone; drop active & rollback refs.
        entry.state = InstallState::RemovedTombstone;
        entry.current_version = None;
        entry.current_pack_sha256 = None;
        entry.current_manifest_sha256 = None;
        entry.current_payload_sha256 = None;
        entry.current_pack_bytes = 0;
        entry.rollback = None;

        let next_rev = self
            .revision
            .checked_add(1)
            .ok_or(PackageError::CapacityExceeded)?;
        Self::from_parts(next_rev, next)
    }

    /// Consume the retained single-step rollback record, preserving `Disabled`
    /// state and leaving `highest_version` + `highest_pack_sha256` intact.
    pub(crate) fn plan_rollback(&self, id: &PluginId) -> Result<(Self, Sha256Hex), PackageError> {
        let mut next = self.entries.clone();
        let entry = next.get_mut(id).ok_or(PackageError::NotInstalled)?;
        if entry.state == InstallState::RemovedTombstone {
            return Err(PackageError::NotInstalled);
        }
        let rb = entry
            .rollback
            .take()
            .ok_or(PackageError::NoRollbackAvailable)?;
        let restored_pack = rb.pack_sha256.clone();
        entry.current_version = Some(rb.version);
        entry.current_pack_sha256 = Some(rb.pack_sha256);
        entry.current_manifest_sha256 = Some(rb.manifest_sha256);
        entry.current_payload_sha256 = Some(rb.payload_sha256);
        entry.current_pack_bytes = rb.pack_bytes;

        let next_rev = self
            .revision
            .checked_add(1)
            .ok_or(PackageError::CapacityExceeded)?;
        Ok((Self::from_parts(next_rev, next)?, restored_pack))
    }
}
