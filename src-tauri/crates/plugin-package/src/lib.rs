//! Signed `.piwp` plugin package framing, detached Ed25519 verification, and
//! single-authority private Linux content-addressed package store.
//!
//! This crate performs no WASM execution, no network downloads, no automatic
//! activation, and no signing private-key storage. Installed or updated
//! packages always land in `InstalledInactive` until an explicit host/user
//! runtime authorization grants execution.

pub mod catalog;
pub mod package;
pub mod store;

pub use catalog::{
    CatalogEntry, CatalogSnapshot, CatalogStamp, InstallState, RollbackRecord,
    CATALOG_SCHEMA_VERSION, MAX_CATALOG_BYTES, MAX_CATALOG_IDENTITIES, MAX_RETAINED_OBJECTS,
    MAX_TOTAL_OBJECT_BYTES,
};
pub use package::{
    assemble_verified, sha256_hex, verify_package, SourceId, TrustStore, TrustedSource,
    VerifiedPackage, PACKAGE_HEADER_BYTES, PACKAGE_MAGIC, PACKAGE_SIGNATURE_BYTES,
};
pub use store::{
    ApprovedInstallIntent, ApprovedRollbackIntent, ApprovedStateChangeIntent, PendingRecovery,
    PluginStore, StoreReceipt, VerifiedInstalledPackage,
};

use plugin_contract::ContractError;

/// Coarse redacted errors; never reflects untrusted raw bytes or paths.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PackageError {
    Contract(ContractError),
    InvalidHeader,
    FrameLengthMismatch,
    PayloadDigestMismatch,
    UntrustedSource,
    UntrustedSigner,
    PluginNotAllowedBySource,
    InvalidPublicKey,
    InvalidSignature,
    DuplicateSource,
    EmptyAllowlist,
    UnsupportedPlatform,
    UnsafeOwner,
    UnsafeDirectory,
    StoreBusy,
    CorruptCatalog,
    MissingCatalogInNonEmptyRoot,
    PendingRecoveryRequired,
    NoPendingRecovery,
    StaleCatalogStamp,
    SignerKeyChanged,
    SourceChanged,
    KindOrAbiChanged,
    RollbackOrDowngradeRejected,
    SameVersionDifferentBytes,
    NotInstalled,
    AlreadyDisabled,
    NotDisabled,
    NoRollbackAvailable,
    CapacityExceeded,
    ObjectMissingOrTampered,
    IoFailure,
    StorePoisoned,
}

impl From<ContractError> for PackageError {
    fn from(value: ContractError) -> Self {
        Self::Contract(value)
    }
}
