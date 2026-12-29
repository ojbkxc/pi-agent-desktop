//! Explicit admission for newly owned independent team directories. No
//! default home search, legacy import, model dispatch, writer or app IPC.
use serde::Serialize;
use std::{
    fmt,
    path::{Path, PathBuf},
};

pub const PROFILE_BASENAME: &str = ".pi-agent-independent-development";
pub const STORAGE_NAMESPACE: &str = "owned-teams-v1";

/// Named independent identity, not a database path. A team ID denotes a
/// single admitted directory; another incarnation may never reuse it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TeamIdentity {
    pub team_id: String,
    pub incarnation_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum StorageError {
    OptInRequired,
    UnsupportedPlatform,
    InvalidProfile,
    InvalidIdentity,
    Missing,
    Collision,
    UntrustedPath,
    IdentityMismatch,
    Incomplete,
    CorruptMarker,
    PathChanged,
    ReadOnly,
    Unavailable,
}
impl fmt::Display for StorageError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::OptInRequired => "opt_in_required",
            Self::UnsupportedPlatform => "unsupported_platform",
            Self::InvalidProfile => "invalid_profile",
            Self::InvalidIdentity => "invalid_identity",
            Self::Missing => "missing",
            Self::Collision => "collision",
            Self::UntrustedPath => "untrusted_path",
            Self::IdentityMismatch => "identity_mismatch",
            Self::Incomplete => "incomplete",
            Self::CorruptMarker => "corrupt_marker",
            Self::PathChanged => "path_changed",
            Self::ReadOnly => "read_only",
            Self::Unavailable => "unavailable",
        })
    }
}
impl std::error::Error for StorageError {}

#[cfg(unix)]
mod unix {
    use super::*;
    use serde::Deserialize;
    use std::{
        ffi::{CStr, CString, OsStr},
        fs::{File, Metadata},
        io::{Read, Write},
        os::{
            fd::{AsRawFd, FromRawFd},
            unix::{ffi::OsStrExt, fs::MetadataExt},
        },
        path::Component,
        sync::Arc,
    };

    const MARKER_NAME: &str = "owned-scope.json";
    const MAX_MARKER_BYTES: usize = 4096;

    fn valid_id(id: &str) -> bool {
        !id.is_empty()
            && id.len() <= 64
            && id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    }
    fn validate_identity(identity: &TeamIdentity) -> Result<(), StorageError> {
        if !valid_id(&identity.team_id) || !valid_id(&identity.incarnation_id) {
            return Err(StorageError::InvalidIdentity);
        }
        Ok(())
    }
    fn team_name(identity: &TeamIdentity) -> String {
        // Reversible lower-case hex, no separators/reserved names/Unicode
        // normalization or case-fold collisions. 5 + 2*64 bytes ≤ NAME_MAX.
        let mut name = String::from("team-");
        for byte in identity.team_id.bytes() {
            use std::fmt::Write;
            write!(&mut name, "{byte:02x}").expect("String writes do not fail");
        }
        name
    }
    fn name(value: &OsStr) -> Result<CString, StorageError> {
        CString::new(value.as_bytes()).map_err(|_| StorageError::UntrustedPath)
    }
    fn errno() -> StorageError {
        match std::io::Error::last_os_error().raw_os_error() {
            Some(libc::ENOENT) => StorageError::Missing,
            Some(libc::EEXIST) => StorageError::Collision,
            Some(libc::ELOOP | libc::ENOTDIR) => StorageError::UntrustedPath,
            _ => StorageError::Unavailable,
        }
    }
    fn fd(raw: libc::c_int) -> Result<File, StorageError> {
        if raw < 0 {
            return Err(errno());
        }
        // SAFETY: a non-negative fd was newly returned by open/openat and
        // ownership transfers exactly once into File, which closes on Drop.
        Ok(unsafe { File::from_raw_fd(raw) })
    }
    fn same(a: &Metadata, b: &Metadata) -> bool {
        a.dev() == b.dev() && a.ino() == b.ino()
    }
    fn own_directory(file: &File, private: bool) -> Result<(), StorageError> {
        let meta = file.metadata().map_err(|_| StorageError::Unavailable)?;
        // SAFETY: geteuid has no pointers or arguments.
        let owner = unsafe { libc::geteuid() };
        let forbidden = if private { 0o077 } else { 0o022 };
        if !meta.is_dir() || meta.uid() != owner || meta.mode() & forbidden != 0 {
            return Err(StorageError::UntrustedPath);
        }
        Ok(())
    }

    struct Directory {
        file: File,
        path: PathBuf,
    }
    impl Directory {
        fn root(path: &Path) -> Result<Self, StorageError> {
            if !path.is_absolute() {
                return Err(StorageError::UntrustedPath);
            }
            let root = CStr::from_bytes_with_nul(b"/\0").expect("root C string");
            // SAFETY: constant nul-terminated C path, flags do not require a
            // mode argument. All subsequent traversal is relative to owned fd.
            let mut file = fd(unsafe {
                libc::open(
                    root.as_ptr(),
                    libc::O_RDONLY | libc::O_CLOEXEC | libc::O_DIRECTORY | libc::O_NOFOLLOW,
                )
            })?;
            for part in path.components() {
                match part {
                    Component::RootDir => {}
                    Component::Normal(part) => {
                        file = Self::open_at(&file, &name(part)?)?;
                    }
                    _ => return Err(StorageError::UntrustedPath),
                }
            }
            Ok(Self {
                file,
                path: path.to_owned(),
            })
        }
        fn open_at(parent: &File, component: &CStr) -> Result<File, StorageError> {
            // SAFETY: parent fd remains owned for call; component C string
            // lives for call; flags disallow symlinks at every directory hop.
            fd(unsafe {
                libc::openat(
                    parent.as_raw_fd(),
                    component.as_ptr(),
                    libc::O_RDONLY | libc::O_CLOEXEC | libc::O_DIRECTORY | libc::O_NOFOLLOW,
                )
            })
        }
        fn checked(&self) -> Result<(), StorageError> {
            let current = Self::root(&self.path).map_err(|_| StorageError::PathChanged)?;
            let old = self
                .file
                .metadata()
                .map_err(|_| StorageError::Unavailable)?;
            let new = current
                .file
                .metadata()
                .map_err(|_| StorageError::Unavailable)?;
            if !same(&old, &new) {
                return Err(StorageError::PathChanged);
            }
            Ok(())
        }
        fn open_child(&self, child: &str) -> Result<Self, StorageError> {
            self.checked()?;
            let file = Self::open_at(&self.file, &name(OsStr::new(child))?)?;
            own_directory(&file, true)?;
            let directory = Self {
                file,
                path: self.path.join(child),
            };
            directory.checked()?;
            Ok(directory)
        }
        fn create_child(&self, child: &str) -> Result<Self, StorageError> {
            self.checked()?;
            let child_name = name(OsStr::new(child))?;
            // SAFETY: anchored parent fd and a fixed single C-string component.
            // mkdirat never adopts/overwrites an existing entry or symlink.
            if unsafe { libc::mkdirat(self.file.as_raw_fd(), child_name.as_ptr(), 0o700) } != 0 {
                return Err(errno());
            }
            let directory = self.open_child(child)?;
            self.file
                .sync_all()
                .map_err(|_| StorageError::Unavailable)?;
            Ok(directory)
        }
        fn marker_file(&self, create: bool) -> Result<File, StorageError> {
            self.checked()?;
            let marker = name(OsStr::new(MARKER_NAME))?;
            if !create {
                let mut stat = std::mem::MaybeUninit::<libc::stat>::uninit();
                // SAFETY: stat points to appropriately aligned writable storage;
                // parent descriptor and marker C string remain live. NOFOLLOW
                // rejects special files before opening and reading them.
                if unsafe {
                    libc::fstatat(
                        self.file.as_raw_fd(),
                        marker.as_ptr(),
                        stat.as_mut_ptr(),
                        libc::AT_SYMLINK_NOFOLLOW,
                    )
                } != 0
                {
                    return Err(errno());
                }
                // SAFETY: fstatat success initialized the struct.
                let stat = unsafe { stat.assume_init() };
                if stat.st_mode & libc::S_IFMT != libc::S_IFREG || stat.st_nlink != 1 {
                    return Err(StorageError::UntrustedPath);
                }
            }
            let flags = libc::O_CLOEXEC
                | libc::O_NOFOLLOW
                | if create {
                    libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL
                } else {
                    // Avoid indefinitely blocking on a malicious FIFO. Verify
                    // ordinary single-link file before attempting any read.
                    libc::O_RDONLY | libc::O_NONBLOCK
                };
            // SAFETY: descriptor-relative fixed C-string file name, mode
            // argument supplied for O_CREAT; O_NOFOLLOW protects final hop.
            let file =
                fd(unsafe { libc::openat(self.file.as_raw_fd(), marker.as_ptr(), flags, 0o600) })?;
            let metadata = file.metadata().map_err(|_| StorageError::Unavailable)?;
            // SAFETY: geteuid has no pointers or arguments.
            if !metadata.is_file()
                || metadata.nlink() != 1
                || metadata.uid() != unsafe { libc::geteuid() }
                || metadata.mode() & 0o077 != 0
            {
                return Err(StorageError::UntrustedPath);
            }
            Ok(file)
        }
        fn write_marker(&self, marker: &Marker) -> Result<MarkerPin, StorageError> {
            let bytes = serde_json::to_vec(marker).map_err(|_| StorageError::CorruptMarker)?;
            if bytes.len() > MAX_MARKER_BYTES {
                return Err(StorageError::CorruptMarker);
            }
            let mut file = self.marker_file(true)?;
            file.write_all(&bytes)
                .map_err(|_| StorageError::Unavailable)?;
            file.sync_all().map_err(|_| StorageError::Unavailable)?;
            self.file
                .sync_all()
                .map_err(|_| StorageError::Unavailable)?;
            let metadata = file.metadata().map_err(|_| StorageError::Unavailable)?;
            let pinned = self.read_marker(marker)?;
            if !same(&metadata, &pinned.metadata) {
                return Err(StorageError::PathChanged);
            }
            Ok(pinned)
        }
        fn read_marker(&self, expected: &Marker) -> Result<MarkerPin, StorageError> {
            let mut file = self.marker_file(false).map_err(|e| {
                if e == StorageError::Missing {
                    StorageError::Incomplete
                } else {
                    e
                }
            })?;
            let metadata = file.metadata().map_err(|_| StorageError::Unavailable)?;
            if metadata.len() > MAX_MARKER_BYTES as u64 {
                return Err(StorageError::CorruptMarker);
            }
            let mut bytes = Vec::with_capacity(metadata.len() as usize);
            (&mut file)
                .take(MAX_MARKER_BYTES as u64 + 1)
                .read_to_end(&mut bytes)
                .map_err(|_| StorageError::Unavailable)?;
            if bytes.len() > MAX_MARKER_BYTES {
                return Err(StorageError::CorruptMarker);
            }
            let marker: Marker =
                serde_json::from_slice(&bytes).map_err(|_| StorageError::CorruptMarker)?;
            if marker != *expected {
                return Err(StorageError::IdentityMismatch);
            }
            let second = self
                .marker_file(false)
                .map_err(|_| StorageError::PathChanged)?;
            if !same(
                &metadata,
                &second.metadata().map_err(|_| StorageError::Unavailable)?,
            ) {
                return Err(StorageError::PathChanged);
            }
            self.checked()?;
            Ok(MarkerPin { marker, metadata })
        }
    }

    #[derive(Debug, Serialize, Deserialize, PartialEq, Eq)]
    #[serde(
        tag = "kind",
        rename_all = "snake_case",
        rename_all_fields = "camelCase",
        deny_unknown_fields
    )]
    enum Marker {
        Profile {
            schema_version: u16,
            profile_id: String,
        },
        Team {
            schema_version: u16,
            profile_id: String,
            team_id: String,
            incarnation_id: String,
        },
    }
    struct MarkerPin {
        marker: Marker,
        metadata: Metadata,
    }
    impl MarkerPin {
        fn checked(&self, dir: &Directory) -> Result<(), StorageError> {
            let current = dir.read_marker(&self.marker)?;
            if !same(&self.metadata, &current.metadata) {
                return Err(StorageError::PathChanged);
            }
            Ok(())
        }
    }

    struct ProfileScope {
        root: Directory,
        namespace: Directory,
        pin: MarkerPin,
        profile_id: String,
    }
    impl ProfileScope {
        fn checked(&self) -> Result<(), StorageError> {
            self.root.checked()?;
            own_directory(&self.root.file, false)?;
            self.namespace.checked()?;
            own_directory(&self.namespace.file, true)?;
            self.pin.checked(&self.namespace)
        }
        fn team_marker(&self, identity: &TeamIdentity) -> Marker {
            Marker::Team {
                schema_version: 1,
                profile_id: self.profile_id.clone(),
                team_id: identity.team_id.clone(),
                incarnation_id: identity.incarnation_id.clone(),
            }
        }
    }

    /// Holds descriptor-anchored independent app profile and namespace evidence.
    /// Constructor must be used only by the trusted edition's app-owned profile
    /// adapter, never with a client-supplied filesystem path.
    pub struct OwnedProfile {
        scope: Arc<ProfileScope>,
        allow_create: bool,
    }
    impl OwnedProfile {
        fn admit(
            root: &Path,
            profile_id: &str,
            opt_in: bool,
            create: bool,
            allow_create: bool,
        ) -> Result<Self, StorageError> {
            if !opt_in {
                return Err(StorageError::OptInRequired);
            }
            if root.file_name() != Some(OsStr::new(PROFILE_BASENAME)) || !valid_id(profile_id) {
                return Err(StorageError::InvalidProfile);
            }
            let root = Directory::root(root)?;
            own_directory(&root.file, false)?;
            let marker = Marker::Profile {
                schema_version: 1,
                profile_id: profile_id.into(),
            };
            let namespace = if create {
                root.create_child(STORAGE_NAMESPACE)?
            } else {
                root.open_child(STORAGE_NAMESPACE)?
            };
            let pin = if create {
                namespace.write_marker(&marker)?
            } else {
                namespace.read_marker(&marker)?
            };
            let scope = Arc::new(ProfileScope {
                root,
                namespace,
                pin,
                profile_id: profile_id.into(),
            });
            scope.checked()?;
            Ok(Self {
                scope,
                allow_create,
            })
        }

        /// Exclusively create the namespace in an existing, private, explicit
        /// independent profile. Never adopt an unmarked existing directory.
        pub fn create(root: &Path, profile_id: &str, opted_in: bool) -> Result<Self, StorageError> {
            Self::admit(root, profile_id, opted_in, true, true)
        }
        /// Read-only: no missing directory/marker is created. Returned
        /// capability cannot create a new team.
        pub fn open_read_only(
            root: &Path,
            profile_id: &str,
            opted_in: bool,
        ) -> Result<Self, StorageError> {
            Self::admit(root, profile_id, opted_in, false, false)
        }
        /// Explicitly re-admit an existing owned profile for *fresh* team
        /// creation; existing teams remain read-only via open_team.
        pub fn open_for_create(
            root: &Path,
            profile_id: &str,
            opted_in: bool,
        ) -> Result<Self, StorageError> {
            Self::admit(root, profile_id, opted_in, false, true)
        }
        pub fn create_team(&self, identity: &TeamIdentity) -> Result<OwnedTeam, StorageError> {
            if !self.allow_create {
                return Err(StorageError::ReadOnly);
            }
            validate_identity(identity)?;
            self.scope.checked()?;
            let marker = self.scope.team_marker(identity);
            let dir = self.scope.namespace.create_child(&team_name(identity))?;
            let pin = dir.write_marker(&marker)?;
            let team = OwnedTeam {
                scope: self.scope.clone(),
                dir,
                pin,
                identity: identity.clone(),
                fresh_write: true,
            };
            team.checked_directory()?;
            Ok(team)
        }
        pub fn open_team(&self, identity: &TeamIdentity) -> Result<OwnedTeam, StorageError> {
            validate_identity(identity)?;
            self.scope.checked()?;
            let marker = self.scope.team_marker(identity);
            let dir = self.scope.namespace.open_child(&team_name(identity))?;
            let pin = dir.read_marker(&marker)?;
            let team = OwnedTeam {
                scope: self.scope.clone(),
                dir,
                pin,
                identity: identity.clone(),
                fresh_write: false,
            };
            team.checked_directory()?;
            Ok(team)
        }
    }

    /// A verified, pinned team directory. The path accessor is only for trusted
    /// storage adapters using fixed filenames; an OS path is not a filesystem
    /// sandbox after it is returned. Never forward it over a public IPC.
    pub struct OwnedTeam {
        scope: Arc<ProfileScope>,
        dir: Directory,
        pin: MarkerPin,
        identity: TeamIdentity,
        fresh_write: bool,
    }
    impl OwnedTeam {
        pub fn identity(&self) -> &TeamIdentity {
            &self.identity
        }
        pub fn checked_directory(&self) -> Result<PathBuf, StorageError> {
            self.scope.checked()?;
            self.dir.checked()?;
            own_directory(&self.dir.file, true)?;
            self.pin.checked(&self.dir)?;
            Ok(self.dir.path.clone())
        }
        /// Fresh creation admission only; no reopening an existing active
        /// writer. Future journal adapter must still use its fixed file name
        /// and exclusive create, and not trust arbitrary child paths.
        pub fn checked_write_directory(&self) -> Result<PathBuf, StorageError> {
            if !self.fresh_write {
                return Err(StorageError::ReadOnly);
            }
            self.checked_directory()
        }
    }
}

#[cfg(unix)]
pub use unix::{OwnedProfile, OwnedTeam};

// No insecure path-based fallback on a platform without the equivalent
// descriptor-relative no-follow implementation.
#[cfg(not(unix))]
mod unsupported {
    use super::*;
    pub struct OwnedProfile {
        _private: (),
    }
    pub struct OwnedTeam {
        _private: (),
    }
    impl OwnedProfile {
        pub fn create(_: &Path, _: &str, opted_in: bool) -> Result<Self, StorageError> {
            denied(opted_in)
        }
        pub fn open_read_only(_: &Path, _: &str, opted_in: bool) -> Result<Self, StorageError> {
            denied(opted_in)
        }
        pub fn open_for_create(_: &Path, _: &str, opted_in: bool) -> Result<Self, StorageError> {
            denied(opted_in)
        }
        pub fn create_team(&self, _: &TeamIdentity) -> Result<OwnedTeam, StorageError> {
            Err(StorageError::UnsupportedPlatform)
        }
        pub fn open_team(&self, _: &TeamIdentity) -> Result<OwnedTeam, StorageError> {
            Err(StorageError::UnsupportedPlatform)
        }
    }
    fn denied<T>(opted_in: bool) -> Result<T, StorageError> {
        Err(if opted_in {
            StorageError::UnsupportedPlatform
        } else {
            StorageError::OptInRequired
        })
    }
    impl OwnedTeam {
        pub fn identity(&self) -> &TeamIdentity {
            unreachable!("no supported team capability")
        }
        pub fn checked_directory(&self) -> Result<PathBuf, StorageError> {
            Err(StorageError::UnsupportedPlatform)
        }
        pub fn checked_write_directory(&self) -> Result<PathBuf, StorageError> {
            Err(StorageError::UnsupportedPlatform)
        }
    }
}
#[cfg(not(unix))]
pub use unsupported::{OwnedProfile, OwnedTeam};
