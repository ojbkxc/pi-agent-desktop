//! Private Linux development install materializer. It copies only the exact
//! admitted portable resource tree; no platform/system installer or updater.
use super::{
    file_hash, hex, owner_metadata, profile_paths, reject, safe_path, verify_manifest, walk,
    MAX_FILE, MAX_MANIFEST, MAX_TOTAL, PACKAGE, PROFILE,
};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeSet,
    ffi::CString,
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    os::unix::{
        ffi::OsStrExt,
        fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt},
    },
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
};
const SOURCE_PREFIX: &str = "pi-independent-packaged-install-source-";
const TARGET_PREFIX: &str = "pi-independent-packaged-launch-";
const LOCK: &str = ".independent-install-rehearsal.lock";

fn owned_root(path: &Path, prefix: &str) -> io::Result<()> {
    let suffix = path
        .file_name()
        .and_then(|v| v.to_str())
        .and_then(|v| v.strip_prefix(prefix))
        .ok_or_else(|| reject("independent-install-root"))?;
    if path.parent() != Some(fs::canonicalize("/tmp")?.as_path())
        || suffix.is_empty()
        || !suffix
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        || owner_metadata(path, true)?.mode() & 0o777 != 0o700
    {
        return Err(reject("independent-install-root"));
    }
    Ok(())
}

// Admission and install/uninstall share one *exclusive* advisory flock on
// a fixed, ordinary, never-replaced inode in this exact private root. The
// launch owner takes it before desktop PID-file admission, preventing two
// simultaneous starts even before that file contains a PID. A conflicting
// launch or install never blocks/retries or touches a live package.
pub(crate) struct LaunchLease {
    file: File,
}
impl LaunchLease {
    pub(crate) fn exclusive(parent: &Path) -> io::Result<Self> {
        use std::os::fd::AsRawFd;
        owned_root(parent, TARGET_PREFIX)?;
        let path = parent.join(LOCK);
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
            .open(&path)?;
        let metadata = file.metadata()?;
        let named = owner_metadata(&path, false)?;
        if metadata.dev() != named.dev()
            || metadata.ino() != named.ino()
            || metadata.mode() & 0o777 != 0o600
            || metadata.len() != 0
        {
            return Err(reject("independent-install-lock"));
        }
        if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
            return Err(reject("independent-install-busy"));
        }
        // After acquiring, recheck the named inode to detect lock replacement.
        let named = owner_metadata(&path, false)?;
        if metadata.dev() != named.dev() || metadata.ino() != named.ino() {
            return Err(reject("independent-install-lock"));
        }
        Ok(Self { file })
    }

    // Keep the parent descriptor CLOEXEC. Only the already-verified launcher
    // may clear that flag in its forked child immediately before exact Node
    // exec, sharing the same open file description until direct child exit.
    pub(crate) fn child_fd(&self) -> io::Result<std::os::fd::RawFd> {
        use std::os::fd::AsRawFd;
        let fd = self.file.as_raw_fd();
        // Stdio setup can overwrite 0/1/2 inside the spawned child. Refuse
        // rather than clearing CLOEXEC on a potentially different file.
        let flags = unsafe { libc::fcntl(fd, libc::F_GETFD) };
        if fd < 3 || flags < 0 || flags & libc::FD_CLOEXEC == 0 {
            return Err(reject("independent-launcher-lease-descriptor"));
        }
        Ok(fd)
    }
}

// Portable destination naming contract. This is intentionally stricter than
// the Linux runtime's existing admission: refuse paths that would collapse or
// change meaning on a case-insensitive or Win32 filesystem. No claim that a
// Windows/macOS installer has been implemented or exercised.
fn portable_path(path: &str) -> bool {
    safe_path(path)
        && path.split('/').all(|part| {
            let stem = part
                .split('.')
                .next()
                .unwrap_or("")
                .trim_end_matches(' ')
                .to_ascii_uppercase();
            let reserved = matches!(
                stem.as_str(),
                "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
            ) || ["COM", "LPT"].iter().any(|prefix| {
                stem.strip_prefix(prefix).is_some_and(|s| {
                    matches!(
                        s,
                        "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                    )
                })
            });
            !reserved
                && !part.ends_with([' ', '.'])
                && !part
                    .chars()
                    .any(|c| matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*'))
                && part.encode_utf16().count() <= 255
        })
}
pub(super) fn verify_portable_names(paths: &BTreeSet<String>) -> io::Result<()> {
    // Include ancestors; Foo/a and foo/b are ambiguous even when neither
    // full path collides. A future platform still needs native Unicode/ACL
    // validation; Unicode filenames are not silently normalized or rewritten.
    let mut seen = std::collections::BTreeMap::new();
    for path in paths {
        if !portable_path(path) {
            return Err(reject("independent-install-portable-path"));
        }
        let mut ancestor = String::new();
        for part in path.split('/') {
            if !ancestor.is_empty() {
                ancestor.push('/');
            }
            ancestor.push_str(part);
            let key = ancestor.to_lowercase();
            if seen.get(&key).is_some_and(|old: &String| old != &ancestor) {
                return Err(reject("independent-install-portable-collision"));
            }
            seen.insert(key, ancestor.clone());
        }
    }
    Ok(())
}
fn absent(path: &Path) -> io::Result<()> {
    match fs::symlink_metadata(path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
        Ok(_) => Err(reject("independent-install-target-occupied")),
    }
}
fn private_dir(path: &Path) -> io::Result<()> {
    fs::DirBuilder::new()
        .mode(0o700)
        .recursive(false)
        .create(path)?;
    fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
    if owner_metadata(path, true)?.mode() & 0o777 != 0o700 {
        return Err(reject("independent-install-private-directory"));
    }
    Ok(())
}
fn ensure_profile_directory(parent: &Path, path: &Path) -> io::Result<()> {
    let relative = path
        .strip_prefix(parent)
        .map_err(|_| reject("independent-install-profile"))?;
    let mut current = parent.to_path_buf();
    for part in relative.components() {
        if !matches!(part, std::path::Component::Normal(_)) {
            return Err(reject("independent-install-profile"));
        }
        current.push(part);
        match fs::symlink_metadata(&current) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => private_dir(&current)?,
            Err(error) => return Err(error),
            Ok(_) => {
                if owner_metadata(&current, true)?.mode() & 0o777 != 0o700 {
                    return Err(reject("independent-install-profile"));
                }
            }
        }
    }
    Ok(())
}
fn validate_profile(parent: &Path) -> io::Result<()> {
    let profile = parent.join(PROFILE);
    for path in profile_paths(&profile).values() {
        // No profile data is read. Existing paths are checked, never rewritten.
        let mut current = parent.to_path_buf();
        for part in path
            .strip_prefix(parent)
            .map_err(|_| reject("independent-install-profile"))?
            .components()
        {
            if !matches!(part, std::path::Component::Normal(_)) {
                return Err(reject("independent-install-profile"));
            }
            current.push(part);
            match fs::symlink_metadata(&current) {
                Err(error) if error.kind() == io::ErrorKind::NotFound => break,
                Err(error) => return Err(error),
                Ok(_) => {
                    if owner_metadata(&current, true)?.mode() & 0o777 != 0o700 {
                        return Err(reject("independent-install-profile"));
                    }
                }
            }
        }
    }
    Ok(())
}
fn check_native_instance(parent: &Path) -> io::Result<()> {
    // Never inspect/delete a live/stale lock on behalf of an uninstall. The
    // normal launcher owns this lock, and failed proof stays blocked.
    let lock = parent
        .join(PROFILE)
        .join("home/.runtime")
        .join(super::IDENTIFIER)
        .join("pi-agent.lock");
    absent(&lock).map_err(|_| reject("independent-install-native-lock"))
}
fn copy_verified(source: &Path, target: &Path, max: u64) -> io::Result<u64> {
    let expected = file_hash(source, max)?;
    let before = owner_metadata(source, false)?;
    let mut input = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(source)?;
    let opened = input.metadata()?;
    if before.dev() != opened.dev()
        || before.ino() != opened.ino()
        || opened.nlink() != 1
        || before.len() != opened.len()
    {
        return Err(reject("independent-install-source-replaced"));
    }
    let mut output = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(target)?;
    let mut bytes = 0_u64;
    let mut hash = Sha256::new();
    let mut buffer = [0_u8; 64 * 1024];
    loop {
        let count = input.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        bytes = bytes
            .checked_add(count as u64)
            .ok_or_else(|| reject("independent-install-byte-bound"))?;
        if bytes > max {
            return Err(reject("independent-install-byte-bound"));
        }
        hash.update(&buffer[..count]);
        output.write_all(&buffer[..count])?;
    }
    let actual = (bytes, format!("{:x}", hash.finalize()), expected.2);
    let named = owner_metadata(source, false)?;
    if actual != expected
        || named.dev() != opened.dev()
        || named.ino() != opened.ino()
        || file_hash(source, max)? != expected
    {
        return Err(reject("independent-install-source-changed"));
    }
    output.set_permissions(fs::Permissions::from_mode(expected.2))?;
    output.sync_all()?;
    if file_hash(target, max)? != expected {
        return Err(reject("independent-install-copy-proof"));
    }
    Ok(bytes)
}
pub(super) fn rename_no_replace(from: &Path, to: &Path) -> io::Result<()> {
    let from = CString::new(from.as_os_str().as_bytes())
        .map_err(|_| reject("independent-install-path"))?;
    let to =
        CString::new(to.as_os_str().as_bytes()).map_err(|_| reject("independent-install-path"))?;
    if unsafe {
        libc::renameat2(
            libc::AT_FDCWD,
            from.as_ptr(),
            libc::AT_FDCWD,
            to.as_ptr(),
            libc::RENAME_NOREPLACE,
        )
    } != 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}
fn rename_exchange(from: &Path, to: &Path) -> io::Result<()> {
    let from = CString::new(from.as_os_str().as_bytes())
        .map_err(|_| reject("independent-upgrade-path"))?;
    let to =
        CString::new(to.as_os_str().as_bytes()).map_err(|_| reject("independent-upgrade-path"))?;
    if unsafe {
        libc::renameat2(
            libc::AT_FDCWD,
            from.as_ptr(),
            libc::AT_FDCWD,
            to.as_ptr(),
            libc::RENAME_EXCHANGE,
        )
    } != 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}
fn directory_identity(path: &Path) -> io::Result<(u64, u64)> {
    let metadata = owner_metadata(path, true)?;
    if metadata.mode() & 0o777 != 0o700 {
        return Err(reject("independent-upgrade-directory"));
    }
    Ok((metadata.dev(), metadata.ino()))
}
fn sync_directory(path: &Path) -> io::Result<()> {
    let identity = directory_identity(path)?;
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(path)?;
    let metadata = file.metadata()?;
    if (metadata.dev(), metadata.ino()) != identity {
        return Err(reject("independent-upgrade-directory"));
    }
    file.sync_all()?;
    if directory_identity(path)? != identity {
        return Err(reject("independent-upgrade-directory"));
    }
    Ok(())
}
fn sync_candidate_directories(root: &Path) -> io::Result<()> {
    let mut files = BTreeSet::new();
    walk(root, "", &mut files)?;
    let mut directories = BTreeSet::new();
    for path in files {
        let file = root.join(path);
        for dir in file.ancestors().skip(1).take_while(|p| *p != root) {
            directories.insert(dir.to_path_buf());
        }
    }
    let mut directories: Vec<_> = directories.into_iter().collect();
    directories.sort_by_key(|p| std::cmp::Reverse(p.components().count()));
    for path in directories {
        sync_directory(&path)?;
    }
    sync_directory(root)
}
fn private_stage(parent: &Path, label: &str) -> io::Result<PathBuf> {
    static NONCE: AtomicU64 = AtomicU64::new(0);
    let value = NONCE.fetch_add(1, Ordering::Relaxed);
    let path = parent.join(format!(".{label}-{}-{value}", std::process::id()));
    private_dir(&path)?;
    Ok(path)
}
struct Stage {
    path: PathBuf,
    device: u64,
    inode: u64,
    owned: bool,
}
impl Stage {
    fn create(parent: &Path, label: &str) -> io::Result<Self> {
        let path = private_stage(parent, label)?;
        let metadata = owner_metadata(&path, true)?;
        Ok(Self {
            path,
            device: metadata.dev(),
            inode: metadata.ino(),
            owned: true,
        })
    }
}
impl Drop for Stage {
    fn drop(&mut self) {
        if self.owned
            && owner_metadata(&self.path, true)
                .is_ok_and(|m| m.dev() == self.device && m.ino() == self.inode)
        {
            // Only our newly created private stage, never a caller-selected
            // path or an existing/promoted package.
            let _ = fs::remove_dir_all(&self.path);
        }
    }
}
#[derive(Debug, PartialEq, Eq)]
pub struct InstalledDevelopmentPackage {
    pub files: usize,
    pub bytes: u64,
}

fn stage_verified_candidate(
    source: &Path,
    target_parent: &Path,
    manifest_hash: &str,
) -> io::Result<(Stage, InstalledDevelopmentPackage)> {
    verify_manifest(source, manifest_hash)?;
    let mut paths = BTreeSet::new();
    walk(source, "", &mut paths)?;
    verify_portable_names(&paths)?;
    let stage = Stage::create(target_parent, "development-package-stage")?;
    let mut bytes = 0_u64;
    for path in &paths {
        let dest = stage.path.join(path);
        ensure_profile_directory(
            &stage.path,
            dest.parent()
                .ok_or_else(|| reject("independent-install-path"))?,
        )?;
        let cap = if path == "manifest.json" {
            MAX_MANIFEST
        } else {
            MAX_FILE
        };
        bytes = bytes
            .checked_add(copy_verified(&source.join(path), &dest, cap)?)
            .ok_or_else(|| reject("independent-install-byte-bound"))?;
        if bytes > MAX_TOTAL + MAX_MANIFEST {
            return Err(reject("independent-install-byte-bound"));
        }
    }
    verify_manifest(&stage.path, manifest_hash)?;
    verify_manifest(source, manifest_hash)?;
    Ok((
        stage,
        InstalledDevelopmentPackage {
            files: paths.len(),
            bytes,
        },
    ))
}

/// Copy exact same-run verified development bytes to one already-owned
/// synthetic target root. Neither arbitrary install paths nor an existing
/// target may be used. The digest originates from the verified candidate job.
pub fn materialize_development_package(
    source_parent: &Path,
    target_parent: &Path,
    manifest_hash: &str,
) -> io::Result<InstalledDevelopmentPackage> {
    owned_root(source_parent, SOURCE_PREFIX)?;
    owned_root(target_parent, TARGET_PREFIX)?;
    if !hex(manifest_hash) {
        return Err(reject("independent-install-manifest-digest"));
    }
    let _lease = LaunchLease::exclusive(target_parent)?;
    validate_profile(target_parent)?;
    check_native_instance(target_parent)?;
    let source = source_parent.join(PACKAGE);
    let target = target_parent.join(PACKAGE);
    absent(&target)?;
    let (mut stage, installed) = stage_verified_candidate(&source, target_parent, manifest_hash)?;
    // Profile directories may be initialized but any existing state is
    // never overwritten. Do not initialize until the package bytes pass.
    let profile = target_parent.join(PROFILE);
    for path in profile_paths(&profile).values() {
        ensure_profile_directory(target_parent, path)?;
    }
    check_native_instance(target_parent)?;
    rename_no_replace(&stage.path, &target)?;
    stage.owned = false;
    // Post-promotion proof; no repair/overwrite if anyone has changed bytes.
    verify_manifest(&target, manifest_hash)?;
    Ok(installed)
}

/// Private byte-replacement rehearsal under the same launcher lock.
/// Not an updater, not reachable by the native CLI or a public release.
/// A successful exchange atomically changes the admitted package directory;
/// the isolated profile is never modified. The caller supplies the exact
/// currently installed digest and exact new source digest. Reversing those
/// digests with the retained original source rehearses an exact rollback.
pub fn replace_development_package(
    source_parent: &Path,
    target_parent: &Path,
    old_manifest: &str,
    new_manifest: &str,
) -> io::Result<InstalledDevelopmentPackage> {
    owned_root(source_parent, SOURCE_PREFIX)?;
    owned_root(target_parent, TARGET_PREFIX)?;
    if !hex(old_manifest) || !hex(new_manifest) || old_manifest == new_manifest {
        return Err(reject("independent-upgrade-manifest-digest"));
    }
    let _lease = LaunchLease::exclusive(target_parent)?;
    validate_profile(target_parent)?;
    check_native_instance(target_parent)?;
    let source = source_parent.join(PACKAGE);
    let target = target_parent.join(PACKAGE);
    verify_manifest(&target, old_manifest)?;
    let old_identity = directory_identity(&target)?;
    let (mut stage, installed) = stage_verified_candidate(&source, target_parent, new_manifest)?;
    let new_identity = directory_identity(&stage.path)?;
    sync_candidate_directories(&stage.path)?;
    verify_manifest(&source, new_manifest)?;
    verify_manifest(&target, old_manifest)?;
    verify_manifest(&stage.path, new_manifest)?;
    validate_profile(target_parent)?;
    check_native_instance(target_parent)?;
    if directory_identity(&target)? != old_identity
        || directory_identity(&stage.path)? != new_identity
    {
        return Err(reject("independent-upgrade-directory"));
    }
    // Both names are on the same admitted private filesystem. An unsupported
    // exchange refuses before replacing anything; there is never an absent
    // target or fallback to a remove-then-install sequence.
    rename_exchange(&stage.path, &target)?;
    // The stage name now holds the pre-existing old package. Never let its
    // ordinary Stage Drop delete it, even if subsequent verification fails.
    stage.owned = false;
    let pair_intact = || {
        directory_identity(&target).is_ok_and(|id| id == new_identity)
            && directory_identity(&stage.path).is_ok_and(|id| id == old_identity)
    };
    let verified = (|| -> io::Result<()> {
        if !pair_intact() {
            return Err(reject("independent-upgrade-directory"));
        }
        verify_manifest(&target, new_manifest)?;
        verify_manifest(&stage.path, old_manifest)?;
        verify_manifest(&source, new_manifest)?;
        sync_directory(target_parent)?;
        Ok(())
    })();
    if let Err(error) = verified {
        // Exchange back only the pinned two directory identities. If custody
        // or restore is uncertain, leave both names intact for explicit
        // recovery; never remove an unknown package or profile.
        if !pair_intact() || rename_exchange(&stage.path, &target).is_err() {
            return Err(reject("independent-upgrade-recovery-required"));
        }
        if directory_identity(&target)? != old_identity
            || directory_identity(&stage.path)? != new_identity
            || verify_manifest(&target, old_manifest).is_err()
            || sync_directory(target_parent).is_err()
        {
            return Err(reject("independent-upgrade-recovery-required"));
        }
        if verify_manifest(&stage.path, new_manifest).is_ok() {
            stage.owned = true;
        }
        return Err(error);
    }
    // Old bytes are retired only after a complete admitted readback. A
    // cleanup failure is distinguishable from rollback; the verified new
    // package remains selected, no claim of a successful clean upgrade.
    if !pair_intact() || verify_manifest(&stage.path, old_manifest).is_err() {
        return Err(reject("independent-upgrade-recovery-required"));
    }
    fs::remove_dir_all(&stage.path).map_err(|_| reject("independent-upgrade-retired-cleanup"))?;
    sync_directory(target_parent).map_err(|_| reject("independent-upgrade-retired-cleanup"))?;
    verify_manifest(&target, new_manifest)?;
    Ok(installed)
}

/// Remove only a byte-exact private development package with no active
/// launch lease or native lock. The separate data profile/lock are retained.
/// A mutated package (including runtime-generated files) requires explicit
/// recovery, never recursive deletion of unknown data.
pub fn remove_development_package(target_parent: &Path, manifest_hash: &str) -> io::Result<()> {
    owned_root(target_parent, TARGET_PREFIX)?;
    let _lease = LaunchLease::exclusive(target_parent)?;
    validate_profile(target_parent)?;
    check_native_instance(target_parent)?;
    let target = target_parent.join(PACKAGE);
    verify_manifest(&target, manifest_hash)?;
    // Private destination already owned, but move to a fresh child with
    // atomic no-replace. Never delete the target in place.
    let mut custody = Stage::create(target_parent, "development-package-remove")?;
    let retired = custody.path.join(PACKAGE);
    rename_no_replace(&target, &retired)?;
    // The retired package is not unconditionally disposable. Preserve it
    // across any failed restore/deletion and never let the stage Drop remove it.
    custody.owned = false;
    if let Err(error) = verify_manifest(&retired, manifest_hash) {
        if rename_no_replace(&retired, &target).is_ok() {
            fs::remove_dir(&custody.path)?;
        }
        return Err(error);
    }
    fs::remove_dir_all(&retired)?;
    fs::remove_dir(&custody.path)?;
    Ok(())
}

/// Dedicated feature-only native CLI, reached before Tauri/browser startup.
/// The executable's validated source location supplies both roots; there is
/// deliberately no path argument, general destination, update or system install.
pub const MATERIALIZER_FLAG: &str = "--independent-development-install-rehearsal";
pub const MATERIALIZER_OPT_IN: &str = "PI_INDEPENDENT_DEVELOPMENT_INSTALL_REHEARSAL";

#[derive(Debug, PartialEq, Eq)]
enum MaterializerAction {
    Install,
    Remove,
}
fn materializer_request(
    executable: &Path,
    args: &[std::ffi::OsString],
    opt_in: Option<&std::ffi::OsStr>,
    independent: Option<&std::ffi::OsStr>,
    manifest_hash: &str,
) -> io::Result<(PathBuf, PathBuf, MaterializerAction)> {
    use std::ffi::OsStr;
    if opt_in != Some(OsStr::new("1"))
        || independent != Some(OsStr::new("1"))
        || args.len() != 2
        || args[0] != MATERIALIZER_FLAG
        || !hex(manifest_hash)
    {
        return Err(reject("independent-install-cli-scope"));
    }
    let action = match args[1].to_str() {
        Some("install") => MaterializerAction::Install,
        Some("remove") => MaterializerAction::Remove,
        _ => return Err(reject("independent-install-cli-action")),
    };
    let source = executable
        .parent()
        .and_then(Path::parent)
        .and_then(Path::parent)
        .ok_or_else(|| reject("independent-install-cli-source"))?;
    owned_root(source, SOURCE_PREFIX)?;
    if executable != source.join(PACKAGE).join(super::NATIVE) {
        return Err(reject("independent-install-cli-source"));
    }
    owner_metadata(executable, false)?;
    let suffix = source
        .file_name()
        .and_then(|n| n.to_str())
        .and_then(|n| n.strip_prefix(SOURCE_PREFIX))
        .ok_or_else(|| reject("independent-install-cli-source"))?;
    let target = source
        .parent()
        .ok_or_else(|| reject("independent-install-cli-source"))?
        .join(format!("{TARGET_PREFIX}{suffix}"));
    owned_root(&target, TARGET_PREFIX)?;
    Ok((source.to_path_buf(), target, action))
}

/// Runtime output is bounded and contains only fixed machine-readable
/// receipts, never argument text, paths, tokens or raw OS error messages.
pub fn run_materializer_current_process() -> i32 {
    let result = (|| -> io::Result<serde_json::Value> {
        // No native server/probe mode may accidentally enter the installer.
        for forbidden in [
            "PI_INDEPENDENT_PACKAGED_LAUNCH_REHEARSAL",
            "PI_INDEPENDENT_QUERY_PROBE",
            "PI_INDEPENDENT_V2_PROBE",
            "PI_INDEPENDENT_V2_SESSION_PROBE",
            "PI_INDEPENDENT_COMBINED_WORKBENCH_PROBE",
        ] {
            if std::env::var_os(forbidden).is_some() {
                return Err(reject("independent-install-cli-scope"));
            }
        }
        let executable = std::env::current_exe()?;
        let args = std::env::args_os().skip(1).collect::<Vec<_>>();
        let opt_in = std::env::var_os(MATERIALIZER_OPT_IN);
        let independent = std::env::var_os("PI_AGENT_INDEPENDENT_DEV");
        let digest = std::env::var("PI_INDEPENDENT_PACKAGED_MANIFEST_SHA256")
            .map_err(|_| reject("independent-install-cli-scope"))?;
        let (source, target, action) = materializer_request(
            &executable,
            &args,
            opt_in.as_deref(),
            independent.as_deref(),
            &digest,
        )?;
        let receipt = match action {
            MaterializerAction::Install => {
                let installed = materialize_development_package(&source, &target, &digest)?;
                serde_json::json!({"schemaVersion":1,"scope":"private-independent-development-materializer","status":"installed",
                    "manifestSha256":digest,"files":installed.files,"bytes":installed.bytes})
            }
            MaterializerAction::Remove => {
                // The executing source is independently verified before it can
                // request removal of the paired target.
                verify_manifest(&source.join(PACKAGE), &digest)?;
                remove_development_package(&target, &digest)?;
                serde_json::json!({"schemaVersion":1,"scope":"private-independent-development-materializer","status":"removed","manifestSha256":digest})
            }
        };
        Ok(receipt)
    })();
    match result {
        Ok(receipt) => {
            println!("{receipt}");
            0
        }
        Err(error) => {
            // Only these internal, fixed codes can leave the CLI. OS errors,
            // input paths and arbitrary text are never returned.
            let text = error.to_string();
            let code = match text.as_str() {
                "independent-launcher-file-set" => "unadmitted-file-set",
                "independent-install-portable-path" => "portable-path",
                "independent-install-portable-collision" => "portable-collision",
                "independent-install-busy" => "busy",
                "independent-install-target-occupied" => "occupied",
                "independent-install-native-lock" => "native-lock",
                _ => "materializer-refused",
            };
            println!(
                "{}",
                serde_json::json!({"schemaVersion":1,"scope":"private-independent-development-materializer","status":"refused","code":code})
            );
            2
        }
    }
}

#[cfg(test)]
pub(crate) fn assert_materializer_request_fixture(source: &Path, target: &Path, digest: &str) {
    use std::ffi::{OsStr, OsString};
    let exe = source.join(PACKAGE).join(super::NATIVE);
    for (op, expected) in [
        ("install", MaterializerAction::Install),
        ("remove", MaterializerAction::Remove),
    ] {
        let args = [OsString::from(MATERIALIZER_FLAG), OsString::from(op)];
        let request = materializer_request(
            &exe,
            &args,
            Some(OsStr::new("1")),
            Some(OsStr::new("1")),
            digest,
        )
        .unwrap();
        assert_eq!(
            request,
            (source.to_path_buf(), target.to_path_buf(), expected)
        );
        assert!(materializer_request(&exe, &args, None, Some(OsStr::new("1")), digest).is_err());
        assert!(materializer_request(&exe, &args, Some(OsStr::new("1")), None, digest).is_err());
        assert!(materializer_request(
            &exe,
            &args,
            Some(OsStr::new("1")),
            Some(OsStr::new("1")),
            &"x".repeat(64)
        )
        .is_err());
        assert!(materializer_request(
            &target.join(PACKAGE).join(super::NATIVE),
            &args,
            Some(OsStr::new("1")),
            Some(OsStr::new("1")),
            digest
        )
        .is_err());
        let extra = [args[0].clone(), args[1].clone(), OsString::from("/usr")];
        assert!(materializer_request(
            &exe,
            &extra,
            Some(OsStr::new("1")),
            Some(OsStr::new("1")),
            digest
        )
        .is_err());
    }
}
