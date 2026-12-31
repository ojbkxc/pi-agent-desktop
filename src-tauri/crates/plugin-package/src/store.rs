//! Single-authority private package store (Linux 64-bit private directory
//! implementation; explicit `UnsupportedPlatform` on non-Linux targets).

use plugin_contract::{PluginId, Sha256Hex};

use crate::catalog::{CatalogStamp, InstallState};
use crate::package::{TrustStore, VerifiedPackage};
use crate::PackageError;

/// Host-constructed explicit install/update approval. Never `Deserialize`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ApprovedInstallIntent {
    pub before_stamp: CatalogStamp,
    pub expected_current_pack_sha256: Option<Sha256Hex>,
    pub approved_new_pack_sha256: Sha256Hex,
}

/// Host-constructed explicit state-change approval (disable/reopen/remove).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ApprovedStateChangeIntent {
    pub before_stamp: CatalogStamp,
    pub plugin_id: PluginId,
}

/// Host-constructed explicit single-step rollback approval.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ApprovedRollbackIntent {
    pub before_stamp: CatalogStamp,
    pub plugin_id: PluginId,
    pub expected_current_pack_sha256: Sha256Hex,
    pub expected_rollback_pack_sha256: Sha256Hex,
}

/// Detected unpublished `catalog.next` candidate requiring explicit operator
/// discard before any further reads or writes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PendingRecovery {
    pub current_stamp: CatalogStamp,
    pub candidate_stamp: CatalogStamp,
}

/// Receipt emitted only after atomic rename, directory fsync, and exact
/// catalog stamp readback.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StoreReceipt {
    pub before_stamp: CatalogStamp,
    pub after_stamp: CatalogStamp,
    pub plugin_id: PluginId,
    pub state: InstallState,
}

/// Cryptographically re-verified installed package bound to the locked catalog
/// stamp observed when it was read.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VerifiedInstalledPackage {
    stamp: CatalogStamp,
    package: VerifiedPackage,
}

impl VerifiedInstalledPackage {
    pub fn catalog_stamp(&self) -> &CatalogStamp {
        &self.stamp
    }

    pub fn package(&self) -> &VerifiedPackage {
        &self.package
    }

    /// Re-verify that the locked store has not advanced since this package was
    /// read and that on-disk bytes still match current trust and catalog state.
    pub fn reverify(&self, store: &PluginStore, trust: &TrustStore) -> Result<(), PackageError> {
        let current = store.read_verified(self.package.manifest().id(), trust)?;
        if current.stamp != self.stamp
            || current.package.pack_sha256() != self.package.pack_sha256()
            || current.package.manifest_sha256() != self.package.manifest_sha256()
        {
            return Err(PackageError::StaleCatalogStamp);
        }
        Ok(())
    }
}

#[cfg(target_os = "linux")]
mod linux {
    use std::ffi::{CStr, CString};
    use std::fs::{self, File};
    use std::io::{Read, Write};
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
    use std::os::unix::ffi::OsStrExt;
    use std::path::{Component, Path};

    use plugin_contract::{PluginId, Sha256Hex};

    use super::{
        ApprovedInstallIntent, ApprovedRollbackIntent, ApprovedStateChangeIntent, PendingRecovery,
        StoreReceipt, VerifiedInstalledPackage,
    };
    use crate::catalog::{
        CatalogSnapshot, CatalogStamp, InstallState, MAX_CATALOG_BYTES, MAX_RETAINED_OBJECTS,
        MAX_TOTAL_OBJECT_BYTES,
    };
    use crate::package::{sha256_hex, verify_package, TrustStore, VerifiedPackage};
    use crate::PackageError;

    const LOCK_FILE: &str = "catalog.lock";
    const CATALOG_FILE: &str = "catalog.json";
    const CATALOG_NEXT_FILE: &str = "catalog.next";

    fn cstr_name(name: &str) -> Result<CString, PackageError> {
        if name.is_empty() || name.contains('/') || name.contains('\0') {
            return Err(PackageError::UnsafeDirectory);
        }
        CString::new(name).map_err(|_| PackageError::UnsafeDirectory)
    }

    fn current_ordinary_uid() -> Result<u32, PackageError> {
        // SAFETY: `getuid` and `geteuid` are always safe read-only syscalls.
        let ruid = unsafe { libc::getuid() };
        let euid = unsafe { libc::geteuid() };
        if ruid != euid || euid == 0 {
            return Err(PackageError::UnsafeOwner);
        }
        Ok(euid)
    }

    fn fstat_fd(fd: RawFd) -> Result<libc::stat, PackageError> {
        let mut st = std::mem::MaybeUninit::<libc::stat>::zeroed();
        // SAFETY: `st` is valid writable storage for `libc::fstat`.
        if unsafe { libc::fstat(fd, st.as_mut_ptr()) } != 0 {
            return Err(PackageError::IoFailure);
        }
        // SAFETY: `fstat` succeeded and initialized `st`.
        Ok(unsafe { st.assume_init() })
    }

    fn fsync_fd(fd: RawFd) -> Result<(), PackageError> {
        // SAFETY: `fd` is a valid open descriptor owned by the caller.
        if unsafe { libc::fsync(fd) } != 0 {
            return Err(PackageError::IoFailure);
        }
        Ok(())
    }

    fn open_at(
        dir_fd: RawFd,
        name: &CStr,
        flags: libc::c_int,
        mode: libc::mode_t,
    ) -> Result<OwnedFd, i32> {
        // SAFETY: `name` is a NUL-terminated C string and `dir_fd` is valid.
        let fd = unsafe { libc::openat(dir_fd, name.as_ptr(), flags, mode as libc::c_uint) };
        if fd < 0 {
            return Err(std::io::Error::last_os_error()
                .raw_os_error()
                .unwrap_or(libc::EIO));
        }
        // SAFETY: `fd` is a newly created non-negative owned file descriptor.
        Ok(unsafe { OwnedFd::from_raw_fd(fd) })
    }

    fn validate_regular_private_file(fd: RawFd, uid: u32) -> Result<libc::stat, PackageError> {
        let st = fstat_fd(fd)?;
        if (st.st_mode & libc::S_IFMT) != libc::S_IFREG {
            return Err(PackageError::UnsafeDirectory);
        }
        if st.st_uid != uid || (st.st_mode & 0o777) != 0o600 || st.st_nlink != 1 {
            return Err(PackageError::UnsafeDirectory);
        }
        Ok(st)
    }

    fn verify_root_and_ancestors(root: &Path, uid: u32) -> Result<OwnedFd, PackageError> {
        if !root.is_absolute() {
            return Err(PackageError::UnsafeDirectory);
        }
        for comp in root.components() {
            if matches!(comp, Component::CurDir | Component::ParentDir) {
                return Err(PackageError::UnsafeDirectory);
            }
        }
        let canonical = fs::canonicalize(root).map_err(|_| PackageError::UnsafeDirectory)?;
        if canonical != root {
            return Err(PackageError::UnsafeDirectory);
        }

        // Check every ancestor is owned by root or current UID and never
        // group/world-writable unless it is a root-owned sticky dir (e.g. /tmp).
        let mut cursor = root.parent();
        while let Some(ancestor) = cursor {
            let cpath = CString::new(ancestor.as_os_str().as_bytes())
                .map_err(|_| PackageError::UnsafeDirectory)?;
            // SAFETY: `cpath` is a valid NUL-terminated path string.
            let fd = unsafe {
                libc::open(
                    cpath.as_ptr(),
                    libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                )
            };
            if fd < 0 {
                return Err(PackageError::UnsafeDirectory);
            }
            // SAFETY: newly opened valid descriptor.
            let owned = unsafe { OwnedFd::from_raw_fd(fd) };
            let st = fstat_fd(owned.as_raw_fd())?;
            if (st.st_mode & libc::S_IFMT) != libc::S_IFDIR {
                return Err(PackageError::UnsafeDirectory);
            }
            let owner_ok = st.st_uid == 0 || st.st_uid == uid;
            let mode = st.st_mode & 0o7777;
            let world_or_group_writable = (mode & 0o022) != 0;
            let root_sticky = st.st_uid == 0 && (mode & libc::S_ISVTX) != 0;
            if !owner_ok || (world_or_group_writable && !root_sticky) {
                return Err(PackageError::UnsafeDirectory);
            }
            cursor = ancestor.parent();
        }

        let croot =
            CString::new(root.as_os_str().as_bytes()).map_err(|_| PackageError::UnsafeDirectory)?;
        // SAFETY: `croot` is valid NUL-terminated canonical path.
        let dir_fd = unsafe {
            libc::open(
                croot.as_ptr(),
                libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            )
        };
        if dir_fd < 0 {
            return Err(PackageError::UnsafeDirectory);
        }
        // SAFETY: newly opened owned descriptor.
        let owned_dir = unsafe { OwnedFd::from_raw_fd(dir_fd) };
        let st = fstat_fd(owned_dir.as_raw_fd())?;
        if (st.st_mode & libc::S_IFMT) != libc::S_IFDIR
            || st.st_uid != uid
            || (st.st_mode & 0o7777) != 0o700
        {
            return Err(PackageError::UnsafeDirectory);
        }
        Ok(owned_dir)
    }

    fn read_private_file_bounded(
        dir_fd: RawFd,
        name: &str,
        uid: u32,
        max_bytes: usize,
    ) -> Result<Option<Vec<u8>>, PackageError> {
        let cname = cstr_name(name)?;
        let fd = match open_at(
            dir_fd,
            &cname,
            libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            0,
        ) {
            Ok(fd) => fd,
            Err(libc::ENOENT) => return Ok(None),
            Err(libc::ELOOP) => return Err(PackageError::UnsafeDirectory),
            Err(_) => return Err(PackageError::IoFailure),
        };
        let st = validate_regular_private_file(fd.as_raw_fd(), uid)?;
        if st.st_size < 0 || (st.st_size as usize) > max_bytes {
            return Err(PackageError::CorruptCatalog);
        }
        let mut file = File::from(fd);
        let mut buf = Vec::with_capacity(st.st_size as usize);
        file.read_to_end(&mut buf)
            .map_err(|_| PackageError::IoFailure)?;
        if buf.len() > max_bytes {
            return Err(PackageError::CorruptCatalog);
        }
        Ok(Some(buf))
    }

    fn write_exclusive_fsync(
        dir_fd: RawFd,
        name: &str,
        uid: u32,
        bytes: &[u8],
    ) -> Result<(), PackageError> {
        let cname = cstr_name(name)?;
        let fd = open_at(
            dir_fd,
            &cname,
            libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            0o600,
        )
        .map_err(|_| PackageError::IoFailure)?;
        validate_regular_private_file(fd.as_raw_fd(), uid)?;
        let mut file = File::from(fd);
        file.write_all(bytes).map_err(|_| PackageError::IoFailure)?;
        file.sync_all().map_err(|_| PackageError::IoFailure)?;
        Ok(())
    }

    fn rename_at(dir_fd: RawFd, from: &str, to: &str) -> Result<(), PackageError> {
        let cfrom = cstr_name(from)?;
        let cto = cstr_name(to)?;
        // SAFETY: both names are valid C strings and `dir_fd` is valid.
        if unsafe { libc::renameat(dir_fd, cfrom.as_ptr(), dir_fd, cto.as_ptr()) } != 0 {
            return Err(PackageError::IoFailure);
        }
        Ok(())
    }

    fn unlink_at(dir_fd: RawFd, name: &str) -> Result<(), PackageError> {
        let cname = cstr_name(name)?;
        // SAFETY: `cname` is a valid C string and `dir_fd` is valid.
        if unsafe { libc::unlinkat(dir_fd, cname.as_ptr(), 0) } != 0 {
            return Err(PackageError::IoFailure);
        }
        Ok(())
    }

    fn pack_filename(sha: &Sha256Hex) -> String {
        format!("pack-{}.piwp", sha.as_str())
    }

    fn parse_pack_filename(name: &str) -> Option<Sha256Hex> {
        let rest = name.strip_prefix("pack-")?.strip_suffix(".piwp")?;
        Sha256Hex::parse(rest).ok()
    }

    /// Single-authority private Linux package store bound to an exclusive
    /// `catalog.lock` descriptor for its lifetime.
    pub struct PluginStore {
        root_path: std::path::PathBuf,
        dir_fd: OwnedFd,
        lock_fd: OwnedFd,
        lock_dev: u64,
        lock_ino: u64,
        uid: u32,
        catalog: CatalogSnapshot,
        pending_recovery: Option<PendingRecovery>,
        poisoned: bool,
    }

    impl PluginStore {
        pub fn open(root: &Path) -> Result<Self, PackageError> {
            let uid = current_ordinary_uid()?;
            let dir_fd = verify_root_and_ancestors(root, uid)?;

            let lock_name = cstr_name(LOCK_FILE)?;
            let lock_fd = open_at(
                dir_fd.as_raw_fd(),
                &lock_name,
                libc::O_RDWR | libc::O_CREAT | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                0o600,
            )
            .map_err(|e| {
                if e == libc::ELOOP {
                    PackageError::UnsafeDirectory
                } else {
                    PackageError::IoFailure
                }
            })?;
            let lock_st = validate_regular_private_file(lock_fd.as_raw_fd(), uid)?;

            // SAFETY: valid open file descriptor for non-blocking exclusive flock.
            if unsafe { libc::flock(lock_fd.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
                let err = std::io::Error::last_os_error()
                    .raw_os_error()
                    .unwrap_or(libc::EIO);
                if err == libc::EWOULDBLOCK || err == libc::EAGAIN {
                    return Err(PackageError::StoreBusy);
                }
                return Err(PackageError::IoFailure);
            }

            let catalog_bytes = read_private_file_bounded(
                dir_fd.as_raw_fd(),
                CATALOG_FILE,
                uid,
                MAX_CATALOG_BYTES,
            )?;
            let pending_bytes = read_private_file_bounded(
                dir_fd.as_raw_fd(),
                CATALOG_NEXT_FILE,
                uid,
                MAX_CATALOG_BYTES,
            )?;

            let catalog = match catalog_bytes {
                Some(bytes) => CatalogSnapshot::decode_canonical(&bytes)?,
                None => {
                    // Never silently initialize a missing catalog in a populated root.
                    let entries = fs::read_dir(root).map_err(|_| PackageError::IoFailure)?;
                    for entry in entries {
                        let entry = entry.map_err(|_| PackageError::IoFailure)?;
                        if entry.file_name() != LOCK_FILE {
                            return Err(PackageError::MissingCatalogInNonEmptyRoot);
                        }
                    }
                    let empty = CatalogSnapshot::empty();
                    write_exclusive_fsync(
                        dir_fd.as_raw_fd(),
                        CATALOG_NEXT_FILE,
                        uid,
                        empty.canonical_bytes(),
                    )?;
                    rename_at(dir_fd.as_raw_fd(), CATALOG_NEXT_FILE, CATALOG_FILE)?;
                    fsync_fd(dir_fd.as_raw_fd())?;
                    let readback = read_private_file_bounded(
                        dir_fd.as_raw_fd(),
                        CATALOG_FILE,
                        uid,
                        MAX_CATALOG_BYTES,
                    )?
                    .ok_or(PackageError::CorruptCatalog)?;
                    let verified = CatalogSnapshot::decode_canonical(&readback)?;
                    if verified.stamp() != empty.stamp() {
                        return Err(PackageError::CorruptCatalog);
                    }
                    verified
                }
            };

            let pending_recovery = match pending_bytes {
                None => None,
                Some(bytes) => {
                    let candidate = CatalogSnapshot::decode_canonical(&bytes)
                        .map_err(|_| PackageError::PendingRecoveryRequired)?;
                    Some(PendingRecovery {
                        current_stamp: catalog.stamp(),
                        candidate_stamp: candidate.stamp(),
                    })
                }
            };

            Ok(Self {
                root_path: root.to_path_buf(),
                dir_fd,
                lock_fd,
                lock_dev: lock_st.st_dev,
                lock_ino: lock_st.st_ino,
                uid,
                catalog,
                pending_recovery,
                poisoned: false,
            })
        }

        fn ensure_usable(&self) -> Result<(), PackageError> {
            if self.poisoned {
                return Err(PackageError::StorePoisoned);
            }
            if self.pending_recovery.is_some() {
                return Err(PackageError::PendingRecoveryRequired);
            }
            self.verify_lock_identity()
        }

        fn verify_lock_identity(&self) -> Result<(), PackageError> {
            let lock_name = cstr_name(LOCK_FILE)?;
            let fd = open_at(
                self.dir_fd.as_raw_fd(),
                &lock_name,
                libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                0,
            )
            .map_err(|_| PackageError::UnsafeDirectory)?;
            let st = validate_regular_private_file(fd.as_raw_fd(), self.uid)?;
            if st.st_dev != self.lock_dev || st.st_ino != self.lock_ino {
                return Err(PackageError::UnsafeDirectory);
            }
            let _ = self.lock_fd.as_raw_fd();
            Ok(())
        }

        pub fn pending_recovery(&self) -> Option<&PendingRecovery> {
            self.pending_recovery.as_ref()
        }

        /// Explicitly discard an unpublished `catalog.next` candidate after
        /// verifying both current and candidate stamps, never auto-replaying it.
        pub fn discard_unpublished(
            &mut self,
            expected: &PendingRecovery,
        ) -> Result<CatalogStamp, PackageError> {
            if self.poisoned {
                return Err(PackageError::StorePoisoned);
            }
            self.verify_lock_identity()?;
            let actual = self
                .pending_recovery
                .as_ref()
                .ok_or(PackageError::NoPendingRecovery)?;
            if actual != expected {
                return Err(PackageError::StaleCatalogStamp);
            }
            unlink_at(self.dir_fd.as_raw_fd(), CATALOG_NEXT_FILE)?;
            fsync_fd(self.dir_fd.as_raw_fd())?;

            let readback = read_private_file_bounded(
                self.dir_fd.as_raw_fd(),
                CATALOG_FILE,
                self.uid,
                MAX_CATALOG_BYTES,
            )?
            .ok_or(PackageError::CorruptCatalog)?;
            let verified = CatalogSnapshot::decode_canonical(&readback)?;
            if verified.stamp() != expected.current_stamp {
                self.poisoned = true;
                return Err(PackageError::CorruptCatalog);
            }
            self.catalog = verified;
            self.pending_recovery = None;
            Ok(self.catalog.stamp())
        }

        pub fn snapshot(&self) -> Result<&CatalogSnapshot, PackageError> {
            self.ensure_usable()?;
            Ok(&self.catalog)
        }

        pub fn stamp(&self) -> Result<CatalogStamp, PackageError> {
            self.ensure_usable()?;
            Ok(self.catalog.stamp())
        }

        fn check_object_capacity(&self, extra_bytes: u64) -> Result<(), PackageError> {
            let mut count = 0usize;
            let mut total_bytes = 0u64;
            let entries = fs::read_dir(&self.root_path).map_err(|_| PackageError::IoFailure)?;
            for entry in entries {
                let entry = entry.map_err(|_| PackageError::IoFailure)?;
                let name = entry.file_name();
                let Some(name_str) = name.to_str() else {
                    continue;
                };
                if parse_pack_filename(name_str).is_none() {
                    continue;
                }
                let cname = cstr_name(name_str)?;
                let fd = open_at(
                    self.dir_fd.as_raw_fd(),
                    &cname,
                    libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                    0,
                )
                .map_err(|_| PackageError::UnsafeDirectory)?;
                let st = validate_regular_private_file(fd.as_raw_fd(), self.uid)?;
                count += 1;
                total_bytes = total_bytes
                    .checked_add(st.st_size.max(0) as u64)
                    .ok_or(PackageError::CapacityExceeded)?;
            }
            if count >= MAX_RETAINED_OBJECTS
                || total_bytes
                    .checked_add(extra_bytes)
                    .is_none_or(|v| v > MAX_TOTAL_OBJECT_BYTES)
            {
                return Err(PackageError::CapacityExceeded);
            }
            Ok(())
        }

        fn stage_immutable_pack(&self, pkg: &VerifiedPackage) -> Result<(), PackageError> {
            let final_name = pack_filename(pkg.pack_sha256());
            let max_frame = crate::package::PACKAGE_HEADER_BYTES
                + plugin_contract::MAX_MANIFEST_BYTES
                + plugin_contract::MAX_DATA_PACK_PAYLOAD_BYTES as usize;
            if let Some(existing) = read_private_file_bounded(
                self.dir_fd.as_raw_fd(),
                &final_name,
                self.uid,
                max_frame,
            )? {
                if &sha256_hex(&existing) != pkg.pack_sha256() {
                    return Err(PackageError::ObjectMissingOrTampered);
                }
                return Ok(());
            }

            self.check_object_capacity(pkg.frame_bytes().len() as u64)?;
            let tmp_name = format!("pack-{}.stage", pkg.pack_sha256().as_str());
            write_exclusive_fsync(
                self.dir_fd.as_raw_fd(),
                &tmp_name,
                self.uid,
                pkg.frame_bytes(),
            )?;
            if let Err(err) = rename_at(self.dir_fd.as_raw_fd(), &tmp_name, &final_name) {
                let _ = unlink_at(self.dir_fd.as_raw_fd(), &tmp_name);
                return Err(err);
            }
            fsync_fd(self.dir_fd.as_raw_fd())?;

            let readback = read_private_file_bounded(
                self.dir_fd.as_raw_fd(),
                &final_name,
                self.uid,
                max_frame,
            )?
            .ok_or(PackageError::ObjectMissingOrTampered)?;
            if &sha256_hex(&readback) != pkg.pack_sha256() {
                return Err(PackageError::ObjectMissingOrTampered);
            }
            Ok(())
        }

        fn commit_catalog(
            &mut self,
            next: CatalogSnapshot,
        ) -> Result<(CatalogStamp, CatalogStamp), PackageError> {
            let before = self.catalog.stamp();
            if write_exclusive_fsync(
                self.dir_fd.as_raw_fd(),
                CATALOG_NEXT_FILE,
                self.uid,
                next.canonical_bytes(),
            )
            .is_err()
            {
                self.poisoned = true;
                return Err(PackageError::IoFailure);
            }
            let staged_readback = read_private_file_bounded(
                self.dir_fd.as_raw_fd(),
                CATALOG_NEXT_FILE,
                self.uid,
                MAX_CATALOG_BYTES,
            );
            let Ok(Some(staged_bytes)) = staged_readback else {
                self.poisoned = true;
                return Err(PackageError::CorruptCatalog);
            };
            if staged_bytes.as_slice() != next.canonical_bytes() {
                self.poisoned = true;
                return Err(PackageError::CorruptCatalog);
            }
            if rename_at(self.dir_fd.as_raw_fd(), CATALOG_NEXT_FILE, CATALOG_FILE).is_err()
                || fsync_fd(self.dir_fd.as_raw_fd()).is_err()
            {
                self.poisoned = true;
                return Err(PackageError::IoFailure);
            }
            let committed = read_private_file_bounded(
                self.dir_fd.as_raw_fd(),
                CATALOG_FILE,
                self.uid,
                MAX_CATALOG_BYTES,
            );
            let Ok(Some(committed_bytes)) = committed else {
                self.poisoned = true;
                return Err(PackageError::CorruptCatalog);
            };
            let verified = match CatalogSnapshot::decode_canonical(&committed_bytes) {
                Ok(v) if v.stamp() == next.stamp() => v,
                _ => {
                    self.poisoned = true;
                    return Err(PackageError::CorruptCatalog);
                }
            };
            let after = verified.stamp();
            self.catalog = verified;
            Ok((before, after))
        }

        pub fn install_or_update(
            &mut self,
            pkg: &VerifiedPackage,
            intent: &ApprovedInstallIntent,
        ) -> Result<StoreReceipt, PackageError> {
            self.ensure_usable()?;
            if self.catalog.stamp() != intent.before_stamp {
                return Err(PackageError::StaleCatalogStamp);
            }
            if *pkg.pack_sha256() != intent.approved_new_pack_sha256 {
                return Err(PackageError::StaleCatalogStamp);
            }
            let current_pack = self
                .catalog
                .entry(pkg.manifest().id())
                .and_then(|e| e.current_pack_sha256.clone());
            if current_pack != intent.expected_current_pack_sha256 {
                return Err(PackageError::StaleCatalogStamp);
            }

            let next = self.catalog.plan_install_or_update(pkg)?;
            let plugin_id = pkg.manifest().id().clone();
            let final_state = next
                .entry(&plugin_id)
                .ok_or(PackageError::CorruptCatalog)?
                .state;
            self.stage_immutable_pack(pkg)?;
            let (before_stamp, after_stamp) = self.commit_catalog(next)?;

            Ok(StoreReceipt {
                before_stamp,
                after_stamp,
                plugin_id,
                state: final_state,
            })
        }

        pub fn disable(
            &mut self,
            intent: &ApprovedStateChangeIntent,
        ) -> Result<StoreReceipt, PackageError> {
            self.ensure_usable()?;
            if self.catalog.stamp() != intent.before_stamp {
                return Err(PackageError::StaleCatalogStamp);
            }
            let next = self.catalog.plan_disable(&intent.plugin_id)?;
            let (before_stamp, after_stamp) = self.commit_catalog(next)?;
            Ok(StoreReceipt {
                before_stamp,
                after_stamp,
                plugin_id: intent.plugin_id.clone(),
                state: InstallState::Disabled,
            })
        }

        pub fn reopen_inactive(
            &mut self,
            intent: &ApprovedStateChangeIntent,
        ) -> Result<StoreReceipt, PackageError> {
            self.ensure_usable()?;
            if self.catalog.stamp() != intent.before_stamp {
                return Err(PackageError::StaleCatalogStamp);
            }
            let next = self.catalog.plan_reopen_inactive(&intent.plugin_id)?;
            let (before_stamp, after_stamp) = self.commit_catalog(next)?;
            Ok(StoreReceipt {
                before_stamp,
                after_stamp,
                plugin_id: intent.plugin_id.clone(),
                state: InstallState::InstalledInactive,
            })
        }

        pub fn remove(
            &mut self,
            intent: &ApprovedStateChangeIntent,
        ) -> Result<StoreReceipt, PackageError> {
            self.ensure_usable()?;
            if self.catalog.stamp() != intent.before_stamp {
                return Err(PackageError::StaleCatalogStamp);
            }
            let next = self.catalog.plan_remove(&intent.plugin_id)?;
            let (before_stamp, after_stamp) = self.commit_catalog(next)?;
            Ok(StoreReceipt {
                before_stamp,
                after_stamp,
                plugin_id: intent.plugin_id.clone(),
                state: InstallState::RemovedTombstone,
            })
        }

        /// Restore the retained immediately-prior version if its on-disk pack
        /// still cryptographically verifies under `trust`. Preserves `Disabled`
        /// state and keeps the anti-rollback high-water mark unchanged.
        pub fn rollback(
            &mut self,
            intent: &ApprovedRollbackIntent,
            trust: &TrustStore,
        ) -> Result<StoreReceipt, PackageError> {
            self.ensure_usable()?;
            if self.catalog.stamp() != intent.before_stamp {
                return Err(PackageError::StaleCatalogStamp);
            }
            let entry = self
                .catalog
                .entry(&intent.plugin_id)
                .ok_or(PackageError::NotInstalled)?;
            if entry.current_pack_sha256.as_ref() != Some(&intent.expected_current_pack_sha256) {
                return Err(PackageError::StaleCatalogStamp);
            }
            let rb = entry
                .rollback
                .as_ref()
                .ok_or(PackageError::NoRollbackAvailable)?;
            if rb.pack_sha256 != intent.expected_rollback_pack_sha256 {
                return Err(PackageError::StaleCatalogStamp);
            }

            // Re-verify the rollback artifact cryptographically under current trust
            // BEFORE committing the rollback transaction.
            let max_frame = crate::package::PACKAGE_HEADER_BYTES
                + plugin_contract::MAX_MANIFEST_BYTES
                + plugin_contract::MAX_DATA_PACK_PAYLOAD_BYTES as usize;
            let bytes = read_private_file_bounded(
                self.dir_fd.as_raw_fd(),
                &pack_filename(&rb.pack_sha256),
                self.uid,
                max_frame,
            )?
            .ok_or(PackageError::ObjectMissingOrTampered)?;
            if sha256_hex(&bytes) != rb.pack_sha256 {
                return Err(PackageError::ObjectMissingOrTampered);
            }
            let verified = verify_package(&entry.source_id, &bytes, trust)?;
            if verified.manifest().id() != &entry.id
                || verified.manifest().version() != &rb.version
                || verified.signer_key_sha256() != &entry.signer_key_sha256
                || verified.manifest_sha256() != &rb.manifest_sha256
                || verified.manifest().payload_sha256() != &rb.payload_sha256
            {
                return Err(PackageError::ObjectMissingOrTampered);
            }

            let (next, _) = self.catalog.plan_rollback(&intent.plugin_id)?;
            let final_state = next
                .entry(&intent.plugin_id)
                .ok_or(PackageError::CorruptCatalog)?
                .state;
            let (before_stamp, after_stamp) = self.commit_catalog(next)?;

            Ok(StoreReceipt {
                before_stamp,
                after_stamp,
                plugin_id: intent.plugin_id.clone(),
                state: final_state,
            })
        }

        /// Re-read and cryptographically verify an `InstalledInactive` package
        /// under current `trust`. Refuses `Disabled` and `RemovedTombstone`.
        pub fn read_verified(
            &self,
            plugin_id: &PluginId,
            trust: &TrustStore,
        ) -> Result<VerifiedInstalledPackage, PackageError> {
            self.ensure_usable()?;
            let entry = self
                .catalog
                .entry(plugin_id)
                .ok_or(PackageError::NotInstalled)?;
            if entry.state != InstallState::InstalledInactive {
                return Err(PackageError::NotInstalled);
            }
            let pack_sha = entry
                .current_pack_sha256
                .as_ref()
                .ok_or(PackageError::CorruptCatalog)?;
            let max_frame = crate::package::PACKAGE_HEADER_BYTES
                + plugin_contract::MAX_MANIFEST_BYTES
                + plugin_contract::MAX_DATA_PACK_PAYLOAD_BYTES as usize;
            let bytes = read_private_file_bounded(
                self.dir_fd.as_raw_fd(),
                &pack_filename(pack_sha),
                self.uid,
                max_frame,
            )?
            .ok_or(PackageError::ObjectMissingOrTampered)?;
            if &sha256_hex(&bytes) != pack_sha {
                return Err(PackageError::ObjectMissingOrTampered);
            }
            let verified = verify_package(&entry.source_id, &bytes, trust)?;
            if verified.manifest().id() != &entry.id
                || Some(verified.manifest().version()) != entry.current_version.as_ref()
                || verified.signer_key_sha256() != &entry.signer_key_sha256
                || Some(verified.manifest_sha256()) != entry.current_manifest_sha256.as_ref()
                || Some(verified.manifest().payload_sha256())
                    != entry.current_payload_sha256.as_ref()
            {
                return Err(PackageError::ObjectMissingOrTampered);
            }

            Ok(VerifiedInstalledPackage {
                stamp: self.catalog.stamp(),
                package: verified,
            })
        }

        /// Explicitly remove content-addressed `pack-<sha256>.piwp` files no
        /// longer referenced by any current or rollback entry.
        pub fn purge_unreferenced(&mut self) -> Result<usize, PackageError> {
            self.ensure_usable()?;
            let referenced = self.catalog.referenced_pack_digests();
            let mut removed = 0usize;
            let entries = fs::read_dir(&self.root_path).map_err(|_| PackageError::IoFailure)?;
            for entry in entries {
                let entry = entry.map_err(|_| PackageError::IoFailure)?;
                let name = entry.file_name();
                let Some(name_str) = name.to_str() else {
                    continue;
                };
                let Some(sha) = parse_pack_filename(name_str) else {
                    continue;
                };
                if referenced.contains(&sha) {
                    continue;
                }
                let cname = cstr_name(name_str)?;
                let fd = open_at(
                    self.dir_fd.as_raw_fd(),
                    &cname,
                    libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                    0,
                )
                .map_err(|_| PackageError::UnsafeDirectory)?;
                validate_regular_private_file(fd.as_raw_fd(), self.uid)?;
                drop(fd);
                unlink_at(self.dir_fd.as_raw_fd(), name_str)?;
                removed += 1;
            }
            if removed > 0 {
                fsync_fd(self.dir_fd.as_raw_fd())?;
            }
            Ok(removed)
        }
    }
}

#[cfg(not(target_os = "linux"))]
mod unsupported {
    use std::path::Path;

    use plugin_contract::PluginId;

    use super::{
        ApprovedInstallIntent, ApprovedRollbackIntent, ApprovedStateChangeIntent, PendingRecovery,
        StoreReceipt, VerifiedInstalledPackage,
    };
    use crate::catalog::{CatalogSnapshot, CatalogStamp};
    use crate::package::{TrustStore, VerifiedPackage};
    use crate::PackageError;

    pub struct PluginStore;

    impl PluginStore {
        pub fn open(_root: &Path) -> Result<Self, PackageError> {
            Err(PackageError::UnsupportedPlatform)
        }

        pub fn pending_recovery(&self) -> Option<&PendingRecovery> {
            None
        }

        pub fn discard_unpublished(
            &mut self,
            _expected: &PendingRecovery,
        ) -> Result<CatalogStamp, PackageError> {
            Err(PackageError::UnsupportedPlatform)
        }

        pub fn snapshot(&self) -> Result<&CatalogSnapshot, PackageError> {
            Err(PackageError::UnsupportedPlatform)
        }

        pub fn stamp(&self) -> Result<CatalogStamp, PackageError> {
            Err(PackageError::UnsupportedPlatform)
        }

        pub fn install_or_update(
            &mut self,
            _pkg: &VerifiedPackage,
            _intent: &ApprovedInstallIntent,
        ) -> Result<StoreReceipt, PackageError> {
            Err(PackageError::UnsupportedPlatform)
        }

        pub fn disable(
            &mut self,
            _intent: &ApprovedStateChangeIntent,
        ) -> Result<StoreReceipt, PackageError> {
            Err(PackageError::UnsupportedPlatform)
        }

        pub fn reopen_inactive(
            &mut self,
            _intent: &ApprovedStateChangeIntent,
        ) -> Result<StoreReceipt, PackageError> {
            Err(PackageError::UnsupportedPlatform)
        }

        pub fn remove(
            &mut self,
            _intent: &ApprovedStateChangeIntent,
        ) -> Result<StoreReceipt, PackageError> {
            Err(PackageError::UnsupportedPlatform)
        }

        pub fn rollback(
            &mut self,
            _intent: &ApprovedRollbackIntent,
            _trust: &TrustStore,
        ) -> Result<StoreReceipt, PackageError> {
            Err(PackageError::UnsupportedPlatform)
        }

        pub fn read_verified(
            &self,
            _plugin_id: &PluginId,
            _trust: &TrustStore,
        ) -> Result<VerifiedInstalledPackage, PackageError> {
            Err(PackageError::UnsupportedPlatform)
        }

        pub fn purge_unreferenced(&mut self) -> Result<usize, PackageError> {
            Err(PackageError::UnsupportedPlatform)
        }
    }
}

#[cfg(target_os = "linux")]
pub use linux::PluginStore;
#[cfg(not(target_os = "linux"))]
pub use unsupported::PluginStore;
