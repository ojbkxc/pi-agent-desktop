//! Private Windows candidate byte admission. No launch, install or SDK authority.
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    cell::Cell,
    cmp::Ordering,
    collections::BTreeSet,
    ffi::{c_void, OsStr},
    fs::{self, File, OpenOptions},
    io::{self, Read, Seek, SeekFrom},
    os::windows::{
        fs::{MetadataExt, OpenOptionsExt},
        io::AsRawHandle,
    },
    path::{Path, PathBuf},
};
const SCOPE: &str = "private-windows-launch-admission-not-launcher-or-installer";
const IDENTIFIER: &str = "com.ojbkxc.pi-agent-independent-dev";
const AUTHORITY: &str = "pi-compatible-standalone-not-owned-sdk";
const NATIVE: &str = "bin/pi-agent-independent-dev.exe";
const NODE: &str = "resources/node/node.exe";
const SERVER: &str = "resources/server/server.js";
const GUARD: &str = "resources/guard/independent-standalone-network.cjs";
const MANIFEST: &str = "windows-launch-admission.json";
const PROFILE: &str = ".pi-agent-independent-development";
const MAX_MANIFEST: usize = 32 * 1024 * 1024;
const MAX_FILES: usize = 30000;
const MAX_FILE: u64 = 512 * 1024 * 1024;
const MAX_TOTAL: u64 = 1024 * 1024 * 1024;
const REPARSE: u32 = 0x400;
const OPEN_REPARSE: u32 = 0x00200000;
const BACKUP_SEMANTICS: u32 = 0x02000000;
fn reject(code: &'static str) -> io::Error {
    io::Error::other(code)
}
fn lower_hex(value: &str, n: usize) -> bool {
    value.len() == n
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
}
fn git_hex(value: &str) -> bool {
    lower_hex(value, 40) || lower_hex(value, 64)
}
fn decimal(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 20
        && !value.starts_with('0')
        && value.bytes().all(|b| b.is_ascii_digit())
}
#[cfg(feature = "windows-native-workbench-rehearsal")]
fn dunce_path_for_fixture(path: &Path) -> io::Result<String> {
    let value = path
        .to_str()
        .ok_or_else(|| reject("windows-workbench-session-path"))?;
    let value = value.strip_prefix(r"\\?\").unwrap_or(value);
    let bytes = value.as_bytes();
    if bytes.len() < 3 || !bytes[0].is_ascii_alphabetic() || bytes[1] != b':' || bytes[2] != b'\\' {
        return Err(reject("windows-workbench-session-path"));
    }
    Ok(value.to_owned())
}
fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
#[derive(Debug, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Source {
    status: String,
    commit_sha: String,
    tree_sha: String,
}
#[derive(Debug, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Run {
    run_id: String,
    attempt: String,
}
#[derive(Debug, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Row {
    path: String,
    bytes: u64,
    sha256: String,
}
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Manifest {
    schema_version: u32,
    scope: String,
    source: Source,
    candidate_run: Run,
    platform: String,
    architecture: String,
    identifier: String,
    node_version: String,
    runtime_authority: String,
    native_receipt_sha256: String,
    native_readback_sha256: String,
    standalone_manifest_sha256: String,
    asset_manifest_sha256: String,
    native_sha256: String,
    node_sha256: String,
    server_sha256: String,
    guard_sha256: String,
    files: Vec<Row>,
    owned_server_enabled: bool,
    full_sdk_overlay_verified: bool,
    system_installation_performed: bool,
    signed_verified: bool,
    release_status: String,
    license_status: String,
}
// Out-of-band expected same-run proof, not signer authenticity or self-hash.
struct Expected<'a> {
    manifest_sha256: &'a str,
    source: &'a Source,
    run: &'a Run,
    native_receipt_sha256: &'a str,
    native_readback_sha256: &'a str,
    standalone_manifest_sha256: &'a str,
    asset_manifest_sha256: &'a str,
    native_sha256: &'a str,
    node_sha256: &'a str,
    server_sha256: &'a str,
    guard_sha256: &'a str,
}
#[link(name = "kernel32")]
unsafe extern "system" {
    fn CompareStringOrdinal(
        a: *const u16,
        alen: i32,
        b: *const u16,
        blen: i32,
        ignore_case: i32,
    ) -> i32;
}
fn safe_component(p: &str) -> bool {
    if p.is_empty()
        || p == "."
        || p == ".."
        || p.encode_utf16().count() > 255
        || p.ends_with(' ')
        || p.ends_with('.')
        || p.chars()
            .any(|c| c.is_control() || matches!(c, '\\' | '<' | '>' | ':' | '"' | '|' | '?' | '*'))
    {
        return false;
    }
    let lower = p.to_ascii_lowercase();
    if [
        ".git",
        ".pi",
        ".npmrc",
        ".netrc",
        ".ssh",
        ".aws",
        ".env",
        ".credentials",
        "credentials.json",
        "auth.json",
    ]
    .contains(&lower.as_str())
        || lower.starts_with(".env.")
    {
        return false;
    }
    let stem = p
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end_matches(' ')
        .to_ascii_uppercase();
    if ["CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$"].contains(&stem.as_str()) {
        return false;
    }
    if let Some(tail) = stem
        .strip_prefix("COM")
        .or_else(|| stem.strip_prefix("LPT"))
    {
        if ["1", "2", "3", "4", "5", "6", "7", "8", "9", "¹", "²", "³"].contains(&tail) {
            return false;
        }
    }
    true
}
fn safe_path(path: &str) -> bool {
    !path.is_empty() && path.encode_utf16().count() <= 4096 && path.split('/').all(safe_component)
}
fn utf16_order(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}
fn ordinal(a: &[u16], b: &[u16]) -> io::Result<Ordering> {
    match unsafe { CompareStringOrdinal(a.as_ptr(), a.len() as i32, b.as_ptr(), b.len() as i32, 1) }
    {
        1 => Ok(Ordering::Less),
        2 => Ok(Ordering::Equal),
        3 => Ok(Ordering::Greater),
        _ => Err(reject("windows-admission-case-compare")),
    }
}
fn check_aliases(rows: &[Row]) -> io::Result<()> {
    let files: BTreeSet<_> = rows.iter().map(|r| r.path.as_str()).collect();
    if files.len() != rows.len() {
        return Err(reject("windows-admission-duplicate"));
    }
    let mut prefixes = BTreeSet::new();
    let mut units = 0usize;
    prefixes.insert(MANIFEST);
    if files.contains(MANIFEST) {
        return Err(reject("windows-admission-manifest-self"));
    }
    for row in rows {
        if !safe_path(&row.path) {
            return Err(reject("windows-admission-path"));
        }
        for end in row
            .path
            .match_indices('/')
            .map(|(i, _)| i)
            .chain(Some(row.path.len()))
        {
            let part = &row.path[..end];
            if end != row.path.len() && (files.contains(part) || part == MANIFEST) {
                return Err(reject("windows-admission-path-collision"));
            }
            if prefixes.insert(part) {
                units = units
                    .checked_add(part.encode_utf16().count())
                    .ok_or_else(|| reject("windows-admission-prefix-bound"))?;
                if prefixes.len() > 200000 || units > 16 * 1024 * 1024 {
                    return Err(reject("windows-admission-prefix-bound"));
                }
            }
        }
    }
    let mut keys: Vec<_> = prefixes
        .into_iter()
        .map(|p| (p, p.encode_utf16().collect::<Vec<_>>()))
        .collect();
    let failed = Cell::new(false);
    keys.sort_by(|a, b| {
        ordinal(&a.1, &b.1).unwrap_or_else(|_| {
            failed.set(true);
            a.0.cmp(b.0)
        })
    });
    if failed.get() {
        return Err(reject("windows-admission-case-compare"));
    }
    for pair in keys.windows(2) {
        if ordinal(&pair[0].1, &pair[1].1)? == Ordering::Equal {
            return Err(reject("windows-admission-case-collision"));
        }
    }
    Ok(())
}
fn parse_manifest(bytes: &[u8], expected: &Expected<'_>) -> io::Result<Manifest> {
    if bytes.is_empty()
        || bytes.len() > MAX_MANIFEST
        || !lower_hex(expected.manifest_sha256, 64)
        || digest(bytes) != expected.manifest_sha256
    {
        return Err(reject("windows-admission-manifest-digest"));
    }
    let m: Manifest =
        serde_json::from_slice(bytes).map_err(|_| reject("windows-admission-manifest-schema"))?;
    if m.schema_version != 1
        || m.scope != SCOPE
        || m.platform != "win32"
        || m.architecture != "x64"
        || m.identifier != IDENTIFIER
        || m.node_version != "22.19.0"
        || m.runtime_authority != AUTHORITY
        || m.owned_server_enabled
        || m.full_sdk_overlay_verified
        || m.system_installation_performed
        || m.signed_verified
        || m.release_status != "blocked"
        || m.license_status != "unverified"
        || m.source.status != "clean"
        || !git_hex(&m.source.commit_sha)
        || !git_hex(&m.source.tree_sha)
        || &m.source != expected.source
        || !decimal(&m.candidate_run.run_id)
        || !decimal(&m.candidate_run.attempt)
        || &m.candidate_run != expected.run
    {
        return Err(reject("windows-admission-scope"));
    }
    for (actual, wanted) in [
        (&m.native_receipt_sha256, expected.native_receipt_sha256),
        (&m.native_readback_sha256, expected.native_readback_sha256),
        (
            &m.standalone_manifest_sha256,
            expected.standalone_manifest_sha256,
        ),
        (&m.asset_manifest_sha256, expected.asset_manifest_sha256),
        (&m.native_sha256, expected.native_sha256),
        (&m.node_sha256, expected.node_sha256),
        (&m.server_sha256, expected.server_sha256),
        (&m.guard_sha256, expected.guard_sha256),
    ] {
        if !lower_hex(actual, 64) || actual.as_str() != wanted {
            return Err(reject("windows-admission-proof-binding"));
        }
    }
    if m.files.is_empty()
        || m.files.len() > MAX_FILES
        || m.files
            .windows(2)
            .any(|p| utf16_order(&p[0].path, &p[1].path) != Ordering::Less)
    {
        return Err(reject("windows-admission-rows"));
    }
    let mut total = 0u64;
    for r in &m.files {
        if r.bytes > MAX_FILE || !lower_hex(&r.sha256, 64) {
            return Err(reject("windows-admission-row-proof"));
        }
        total = total
            .checked_add(r.bytes)
            .ok_or_else(|| reject("windows-admission-total"))?;
        if total > MAX_TOTAL {
            return Err(reject("windows-admission-total"));
        }
    }
    check_aliases(&m.files)?;
    for (path, hash) in [
        (NATIVE, &m.native_sha256),
        (NODE, &m.node_sha256),
        (SERVER, &m.server_sha256),
        (GUARD, &m.guard_sha256),
    ] {
        if !m
            .files
            .iter()
            .any(|r| r.path == path && r.bytes > 0 && &r.sha256 == hash)
        {
            return Err(reject("windows-admission-essential"));
        }
    }
    Ok(m)
}
type Handle = *mut c_void;
#[repr(C)]
#[derive(Default)]
struct FileTime {
    low: u32,
    high: u32,
}
#[repr(C)]
#[derive(Default)]
struct FileInfo {
    attributes: u32,
    creation: FileTime,
    access: FileTime,
    write: FileTime,
    volume: u32,
    size_hi: u32,
    size_lo: u32,
    links: u32,
    index_hi: u32,
    index_lo: u32,
}
#[link(name = "kernel32")]
unsafe extern "system" {
    fn GetFileInformationByHandle(file: Handle, info: *mut FileInfo) -> i32;
    fn GetFileInformationByHandleEx(file: Handle, class: i32, info: *mut c_void, size: u32) -> i32;
    fn GetVolumeInformationByHandleW(
        file: Handle,
        volume_name: *mut u16,
        volume_name_len: u32,
        serial: *mut u32,
        max_component: *mut u32,
        flags: *mut u32,
        fs_name: *mut u16,
        fs_name_len: u32,
    ) -> i32;
    fn GetDriveTypeW(root: *const u16) -> u32;
}
fn file_info(f: &File) -> io::Result<FileInfo> {
    let mut info = FileInfo::default();
    if unsafe { GetFileInformationByHandle(f.as_raw_handle().cast(), &mut info) } == 0 {
        return Err(reject("windows-admission-file-info"));
    }
    Ok(info)
}

// FileStreamInfo = 7. NTFS shares are per stream: this is a boundary check,
// not proof that alternate streams cannot be created while handles are held.
const FILE_STREAM_INFO_CLASS: i32 = 7;
const ERROR_HANDLE_EOF: i32 = 38;
fn unnamed_stream_record(bytes: &[u8], expected: u64) -> io::Result<()> {
    if bytes.len() < 38 {
        return Err(reject("windows-admission-stream-record"));
    }
    let next = u32::from_le_bytes(bytes[0..4].try_into().unwrap());
    let name_len = u32::from_le_bytes(bytes[4..8].try_into().unwrap());
    let stream_size = i64::from_le_bytes(bytes[8..16].try_into().unwrap());
    if next != 0 || name_len != 14 || stream_size < 0 || stream_size as u64 != expected {
        return Err(reject("windows-admission-alternate-stream"));
    }
    let default: [u16; 7] = [
        b':' as u16,
        b':' as u16,
        b'$' as u16,
        b'D' as u16,
        b'A' as u16,
        b'T' as u16,
        b'A' as u16,
    ];
    if bytes[24..38]
        .chunks_exact(2)
        .map(|p| u16::from_le_bytes([p[0], p[1]]))
        .ne(default)
    {
        return Err(reject("windows-admission-alternate-stream"));
    }
    Ok(())
}
fn reject_named_streams(f: &File, info: &FileInfo) -> io::Result<()> {
    let mut words = [0u64; 512];
    let directory = info.attributes & 0x10 != 0;
    let ok = unsafe {
        GetFileInformationByHandleEx(
            f.as_raw_handle().cast(),
            FILE_STREAM_INFO_CLASS,
            words.as_mut_ptr().cast(),
            std::mem::size_of_val(&words) as u32,
        )
    };
    if ok == 0 {
        let code = io::Error::last_os_error().raw_os_error();
        if directory && code == Some(ERROR_HANDLE_EOF) {
            return Ok(());
        }
        return Err(reject("windows-admission-stream-query"));
    }
    if directory {
        return Err(reject("windows-admission-directory-stream"));
    }
    let bytes = unsafe {
        std::slice::from_raw_parts(words.as_ptr().cast::<u8>(), std::mem::size_of_val(&words))
    };
    unnamed_stream_record(bytes, size(info))
}
fn same_directory_identity(a: &FileInfo, b: &FileInfo) -> bool {
    a.volume == b.volume
        && a.index_hi == b.index_hi
        && a.index_lo == b.index_lo
        && a.attributes == b.attributes
        && a.attributes & (REPARSE | 0x10) == 0x10
}

fn same_identity(a: &FileInfo, b: &FileInfo) -> bool {
    a.volume == b.volume
        && a.index_hi == b.index_hi
        && a.index_lo == b.index_lo
        && a.links == b.links
        && a.size_hi == b.size_hi
        && a.size_lo == b.size_lo
        && a.attributes == b.attributes
        && a.write.low == b.write.low
        && a.write.high == b.write.high
}
fn ordinary_dir(path: &Path) -> io::Result<PathBuf> {
    let st = fs::symlink_metadata(path)?;
    if !st.is_dir() || st.file_attributes() & REPARSE != 0 {
        return Err(reject("windows-admission-directory"));
    }
    fs::canonicalize(path)
}
fn checked_dir(path: &Path) -> io::Result<File> {
    if ordinary_dir(path)? != path {
        return Err(reject("windows-admission-directory-alias"));
    }
    let f = OpenOptions::new()
        .read(true)
        .share_mode(1)
        .custom_flags(BACKUP_SEMANTICS | OPEN_REPARSE)
        .open(path)?;
    let i = file_info(&f)?;
    if i.attributes & REPARSE != 0 || i.attributes & 0x10 == 0 {
        return Err(reject("windows-admission-directory-handle"));
    }
    reject_named_streams(&f, &i)?;
    Ok(f)
}
fn fixed_ntfs(path: &Path, f: &File) -> io::Result<()> {
    use std::path::{Component, Prefix};
    let drive = match path.components().next() {
        Some(Component::Prefix(p)) => match p.kind() {
            Prefix::Disk(c) | Prefix::VerbatimDisk(c) => c,
            _ => return Err(reject("windows-admission-drive")),
        },
        _ => return Err(reject("windows-admission-drive")),
    };
    let root = [drive as u16, b':' as u16, b'\\' as u16, 0];
    if unsafe { GetDriveTypeW(root.as_ptr()) } != 3 {
        return Err(reject("windows-admission-fixed-volume"));
    }
    let mut name = [0u16; 32];
    let result = unsafe {
        GetVolumeInformationByHandleW(
            f.as_raw_handle().cast(),
            std::ptr::null_mut(),
            0,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            name.as_mut_ptr(),
            name.len() as u32,
        )
    };
    if result == 0 || name[..5] != [b'N' as u16, b'T' as u16, b'F' as u16, b'S' as u16, 0] {
        return Err(reject("windows-admission-ntfs"));
    }
    Ok(())
}
fn locked_file(path: &Path) -> io::Result<(File, FileInfo)> {
    let st = fs::symlink_metadata(path)?;
    if !st.is_file() || st.file_attributes() & REPARSE != 0 || fs::canonicalize(path)? != path {
        return Err(reject("windows-admission-file-path"));
    }
    let f = OpenOptions::new()
        .read(true)
        .share_mode(1)
        .custom_flags(OPEN_REPARSE)
        .open(path)?;
    let i = file_info(&f)?;
    if i.attributes & (REPARSE | 0x10) != 0 || i.links != 1 {
        return Err(reject("windows-admission-file-link"));
    }
    reject_named_streams(&f, &i)?;
    Ok((f, i))
}
fn size(info: &FileInfo) -> u64 {
    (u64::from(info.size_hi) << 32) | u64::from(info.size_lo)
}

const FILE_FLAG_DELETE_ON_CLOSE: u32 = 0x04000000;
const GENERIC_READ: u32 = 0x80000000;
const GENERIC_WRITE: u32 = 0x40000000;
const DELETE_ACCESS: u32 = 0x00010000;
const LEASE_NAME: &str = ".pixh-windows-candidate-lease";
const MAX_LEASE_HANDLES: usize = 40000;
fn acquire_lease(base: &Path) -> io::Result<File> {
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create_new(true)
        .share_mode(0)
        .access_mode(GENERIC_READ | GENERIC_WRITE | DELETE_ACCESS)
        .custom_flags(FILE_FLAG_DELETE_ON_CLOSE | OPEN_REPARSE)
        .open(base.join(LEASE_NAME))
        .map_err(|_| reject("windows-admission-lease-unavailable"))?;
    let info = file_info(&file)?;
    if info.links != 1 || info.attributes & (REPARSE | 0x10) != 0 || size(&info) != 0 {
        return Err(reject("windows-admission-lease-file"));
    }
    Ok(file)
}
struct HeldRow {
    row: Row,
    file: File,
    info: FileInfo,
}
struct HeldDirectory {
    path: PathBuf,
    file: File,
    info: FileInfo,
}
fn hash_held_file(file: &mut File, row: &Row, original: &FileInfo) -> io::Result<()> {
    let before = file_info(file)?;
    if !same_identity(&before, original) || size(&before) != row.bytes || row.bytes > MAX_FILE {
        return Err(reject("windows-admission-held-identity"));
    }
    reject_named_streams(file, &before)?;
    file.seek(SeekFrom::Start(0))?;
    let mut hash = Sha256::new();
    let mut total = 0u64;
    let mut buf = [0u8; 65536];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        total += n as u64;
        if total > row.bytes {
            return Err(reject("windows-admission-file-size"));
        }
        hash.update(&buf[..n]);
    }
    let after = file_info(file)?;
    if total != row.bytes
        || format!("{:x}", hash.finalize()) != row.sha256
        || !same_identity(original, &after)
    {
        return Err(reject("windows-admission-file-bytes"));
    }
    reject_named_streams(file, &after)
}
fn hold_row(path: &Path, row: Row) -> io::Result<HeldRow> {
    let (mut file, info) = locked_file(path)?;
    hash_held_file(&mut file, &row, &info)?;
    Ok(HeldRow { row, file, info })
}
fn hold_directory(path: PathBuf) -> io::Result<HeldDirectory> {
    let file = checked_dir(&path)?;
    let info = file_info(&file)?;
    Ok(HeldDirectory { path, file, info })
}
fn walk(
    root: &Path,
    rel: &str,
    depth: usize,
    files: &mut BTreeSet<String>,
    dirs: &mut BTreeSet<String>,
) -> io::Result<()> {
    if depth > 64 || files.len() > MAX_FILES + 1 || dirs.len() > 200000 {
        return Err(reject("windows-admission-tree-bound"));
    }
    let here = if rel.is_empty() {
        root.to_path_buf()
    } else {
        root.join(rel)
    };
    let _hold = checked_dir(&here)?;
    for entry in fs::read_dir(&here)? {
        let entry = entry?;
        let name = entry
            .file_name()
            .into_string()
            .map_err(|_| reject("windows-admission-name-encoding"))?;
        let child = if rel.is_empty() {
            name
        } else {
            format!("{rel}/{name}")
        };
        if !safe_path(&child) {
            return Err(reject("windows-admission-path"));
        }
        let path = root.join(&child);
        let st = fs::symlink_metadata(&path)?;
        if st.file_attributes() & REPARSE != 0 {
            return Err(reject("windows-admission-reparse"));
        }
        if st.is_dir() {
            if !dirs.insert(child.clone()) {
                return Err(reject("windows-admission-duplicate-directory"));
            }
            walk(root, &child, depth + 1, files, dirs)?;
        } else if st.is_file() {
            if !files.insert(child) || files.len() > MAX_FILES + 1 {
                return Err(reject("windows-admission-tree-bound"));
            }
        } else {
            return Err(reject("windows-admission-nonordinary"));
        }
    }
    Ok(())
}
// Dormant, owned byte-stage snapshot. Test only; deliberately does not
// construct WindowsAdmission or expose a runtime/launch capability.
#[cfg(test)]
pub(crate) fn verify_actual_dormant_owned_stage() -> io::Result<()> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields, rename_all = "camelCase")]
    struct DormantManifest {
        schema_version: u32,
        scope: String,
        source: Source,
        candidate_run: Run,
        base_manifest_sha256: String,
        files: Vec<Row>,
        production_execution_authorized: bool,
        release_status: String,
    }
    let get = |key: &str| std::env::var(key).map_err(|_| reject("windows-owned-stage-scope"));
    if get("GITHUB_ACTIONS")? != "true"
        || get("RUNNER_ENVIRONMENT")? != "github-hosted"
        || get("PI_WINDOWS_ADMISSION_ACTUAL")? != "1"
        || get("PI_WINDOWS_DORMANT_OWNED_STAGE")? != "1"
        || [
            "PI_WINDOWS_CANDIDATE_SERVER",
            "PI_WINDOWS_JOB_CHILD_FIXTURE",
            "PI_INDEPENDENT_WINDOWS_WORKBENCH_REHEARSAL",
        ]
        .iter()
        .any(|key| std::env::var_os(key).is_some())
    {
        return Err(reject("windows-owned-stage-scope"));
    }
    let temp = ordinary_dir(Path::new(&get("RUNNER_TEMP")?))?;
    let scratch = ordinary_dir(Path::new(&get("PI_WINDOWS_ADMISSION_SCRATCH")?))?;
    if scratch.parent() != Some(temp.as_path())
        || !scratch
            .file_name()
            .and_then(OsStr::to_str)
            .is_some_and(|n| n.starts_with("pixh-windows-private-candidate-"))
    {
        return Err(reject("windows-owned-stage-scope"));
    }
    let _lease = acquire_lease(&scratch)?;
    let _scratch = checked_dir(&scratch)?;
    let root = scratch.join("owned-candidate");
    let root_hold = checked_dir(&root)?;
    fixed_ntfs(&root, &root_hold)?;
    let manifest_path = scratch.join("owned-stage-manifest.json");
    let (mut manifest_file, manifest_info) = locked_file(&manifest_path)?;
    let manifest_sha = get("PI_WINDOWS_DORMANT_OWNED_STAGE_SHA")?;
    if !lower_hex(&manifest_sha, 64)
        || size(&manifest_info) == 0
        || size(&manifest_info) > MAX_MANIFEST as u64
    {
        return Err(reject("windows-owned-stage-manifest"));
    }
    let mut raw = Vec::new();
    Read::by_ref(&mut manifest_file)
        .take(MAX_MANIFEST as u64 + 1)
        .read_to_end(&mut raw)?;
    if raw.len() as u64 != size(&manifest_info) || digest(&raw) != manifest_sha {
        return Err(reject("windows-owned-stage-manifest"));
    }
    let m: DormantManifest =
        serde_json::from_slice(&raw).map_err(|_| reject("windows-owned-stage-manifest"))?;
    if m.schema_version != 1
        || m.scope != "private-windows-dormant-owned-sdk-byte-stage-not-launch-authority"
        || m.source.status != "clean"
        || !git_hex(&m.source.commit_sha)
        || !git_hex(&m.source.tree_sha)
        || m.source.commit_sha != get("GITHUB_SHA")?
        || m.source.tree_sha != get("PI_WINDOWS_ADMISSION_TREE_SHA")?
        || !decimal(&m.candidate_run.run_id)
        || !decimal(&m.candidate_run.attempt)
        || m.candidate_run.run_id != get("GITHUB_RUN_ID")?
        || m.candidate_run.attempt != get("GITHUB_RUN_ATTEMPT")?
        || !lower_hex(&m.base_manifest_sha256, 64)
        || m.base_manifest_sha256 != get("PI_WINDOWS_ADMISSION_MANIFEST_SHA")?
        || m.production_execution_authorized
        || m.release_status != "blocked"
        || m.files.is_empty()
        || m.files.len() > MAX_FILES
        || m.files
            .windows(2)
            .any(|p| utf16_order(&p[0].path, &p[1].path) != Ordering::Less)
    {
        return Err(reject("windows-owned-stage-scope"));
    }
    check_aliases(&m.files)?; // also refuses any windows-launch-admission.json
    let mut total = 0_u64;
    for row in &m.files {
        if row.bytes > MAX_FILE || !lower_hex(&row.sha256, 64) {
            return Err(reject("windows-owned-stage-row"));
        }
        total = total
            .checked_add(row.bytes)
            .ok_or_else(|| reject("windows-owned-stage-bound"))?;
        if total > MAX_TOTAL {
            return Err(reject("windows-owned-stage-bound"));
        }
    }
    // Pin the original compatible manifest independently, without converting
    // it into owned admission. Named streams are rejected on both manifests.
    let base_path = scratch.join("candidate").join(MANIFEST);
    let (mut base_file, base_info) = locked_file(&base_path)?;
    let base_row = Row {
        path: MANIFEST.into(),
        bytes: size(&base_info),
        sha256: m.base_manifest_sha256,
    };
    if base_row.bytes == 0 || base_row.bytes > MAX_MANIFEST as u64 {
        return Err(reject("windows-owned-stage-base"));
    }
    hash_held_file(&mut base_file, &base_row, &base_info)?;
    let expected_files: BTreeSet<_> = m.files.iter().map(|r| r.path.clone()).collect();
    let mut expected_dirs = BTreeSet::new();
    for r in &m.files {
        for (i, _) in r.path.match_indices('/') {
            expected_dirs.insert(r.path[..i].to_owned());
        }
    }
    if expected_files
        .len()
        .checked_add(expected_dirs.len())
        .and_then(|n| n.checked_add(5))
        .is_none_or(|n| n > MAX_LEASE_HANDLES)
    {
        return Err(reject("windows-owned-stage-bound"));
    }
    let snapshot = || -> io::Result<()> {
        let (mut files, mut dirs) = (BTreeSet::new(), BTreeSet::new());
        walk(&root, "", 0, &mut files, &mut dirs)?;
        if files != expected_files || dirs != expected_dirs {
            return Err(reject("windows-owned-stage-file-set"));
        }
        Ok(())
    };
    snapshot()?;
    let mut directories = vec![HeldDirectory {
        path: root.clone(),
        info: file_info(&root_hold)?,
        file: root_hold,
    }];
    for rel in &expected_dirs {
        directories.push(hold_directory(root.join(rel))?);
    }
    let mut rows = Vec::with_capacity(m.files.len());
    for row in m.files {
        rows.push(hold_row(&root.join(&row.path), row)?);
    }
    snapshot()?;
    for d in &directories {
        let current = file_info(&d.file)?;
        let reopened = checked_dir(&d.path)?;
        if !same_directory_identity(&d.info, &current)
            || !same_directory_identity(&d.info, &file_info(&reopened)?)
        {
            return Err(reject("windows-owned-stage-directory-changed"));
        }
        reject_named_streams(&d.file, &current)?;
    }
    for held in &mut rows {
        let (reopened, info) = locked_file(&root.join(&held.row.path))?;
        if !same_identity(&held.info, &info) {
            return Err(reject("windows-owned-stage-file-changed"));
        }
        hash_held_file(&mut held.file, &held.row, &held.info)?;
        drop(reopened);
    }
    hash_held_file(
        &mut manifest_file,
        &Row {
            path: "owned-stage-manifest.json".into(),
            bytes: raw.len() as u64,
            sha256: manifest_sha,
        },
        &manifest_info,
    )?;
    hash_held_file(&mut base_file, &base_row, &base_info)?;
    snapshot()?;
    Ok(())
}

// Held ordinary stream lease plus boundary snapshots, not universal immutability.
pub(crate) struct WindowsAdmission {
    root: PathBuf,
    profile_home: PathBuf,
    profile: PathBuf,
    expected_files: BTreeSet<String>,
    expected_dirs: BTreeSet<String>,
    rows: Vec<HeldRow>,
    directories: Vec<HeldDirectory>,
    _base: File,
    files: usize,
    bytes: u64,
    _lease: File,
}

// Runtime clone is disposable, never admitted as original payload.
pub(crate) struct RuntimeClone {
    root: PathBuf,
    server: PathBuf,
    rows: Vec<Row>,
    expected_files: BTreeSet<String>,
    expected_dirs: BTreeSet<String>,
    entry_hold: Option<File>,
    removed: bool,
}
fn runtime_cleanup_tree(root: &Path, depth: usize, count: &mut usize) -> io::Result<()> {
    if depth > 64 {
        return Err(reject("windows-admission-runtime-cleanup-bound"));
    }
    let st = fs::symlink_metadata(root)?;
    if !st.is_dir() || st.file_attributes() & REPARSE != 0 || fs::canonicalize(root)? != root {
        return Err(reject("windows-admission-runtime-cleanup-reparse"));
    }
    for entry in fs::read_dir(root)? {
        let path = entry?.path();
        *count += 1;
        if *count > 40000 {
            return Err(reject("windows-admission-runtime-cleanup-bound"));
        }
        let st = fs::symlink_metadata(&path)?;
        if st.file_attributes() & REPARSE != 0 {
            return Err(reject("windows-admission-runtime-cleanup-reparse"));
        }
        if st.is_dir() {
            runtime_cleanup_tree(&path, depth + 1, count)?;
        } else if !st.is_file() {
            return Err(reject("windows-admission-runtime-cleanup-reparse"));
        }
    }
    Ok(())
}
impl RuntimeClone {
    fn audit_and_remove(mut self) -> io::Result<()> {
        let mut actual = BTreeSet::new();
        let mut dirs = BTreeSet::new();
        walk(&self.server, "", 0, &mut actual, &mut dirs)?;
        if !self.expected_files.is_subset(&actual) || !self.expected_dirs.is_subset(&dirs) {
            return Err(reject("windows-admission-runtime-clone-missing"));
        }
        for row in &self.rows {
            let file = hold_row(
                &self.server.join(&row.path),
                Row {
                    path: row.path.clone(),
                    bytes: row.bytes,
                    sha256: row.sha256.clone(),
                },
            )?;
            drop(file);
        }
        let mut generated_bytes = 0u64;
        let mut generated_files = 0;
        for path in actual.difference(&self.expected_files) {
            let (_file, info) = locked_file(&self.server.join(path))?;
            generated_files += 1;
            generated_bytes = generated_bytes
                .checked_add(size(&info))
                .ok_or_else(|| reject("windows-admission-runtime-output-bound"))?;
            if generated_files > 4096 || generated_bytes > 64 * 1024 * 1024 {
                return Err(reject("windows-admission-runtime-output-bound"));
            }
        }
        drop(self.entry_hold.take());
        runtime_cleanup_tree(&self.root, 0, &mut 0)?;
        fs::remove_dir_all(&self.root)?;
        self.removed = true;
        Ok(())
    }
    pub(crate) fn finish(self) -> io::Result<()> {
        self.audit_and_remove()
    }
}
impl Drop for RuntimeClone {
    fn drop(&mut self) {
        drop(self.entry_hold.take());
        if !self.removed && runtime_cleanup_tree(&self.root, 0, &mut 0).is_ok() {
            let _ = fs::remove_dir_all(&self.root);
        }
    }
}

impl WindowsAdmission {
    fn verify_private_scratch(
        scratch: &Path,
        runner_temp: &Path,
        expected: &Expected<'_>,
    ) -> io::Result<Self> {
        let temp = ordinary_dir(runner_temp)?;
        let base = ordinary_dir(scratch)?;
        if base.parent() != Some(temp.as_path())
            || !base
                .file_name()
                .and_then(OsStr::to_str)
                .is_some_and(|n| n.starts_with("pixh-windows-private-candidate-"))
        {
            return Err(reject("windows-admission-private-root"));
        }
        let lease = acquire_lease(&base)?;
        let base_hold = checked_dir(&base)?;
        let root = base.join("candidate");
        let profile_home = base.join("profile-home");
        let profile = profile_home.join(PROFILE);
        let root_hold = checked_dir(&root)?;
        let home_hold = checked_dir(&profile_home)?;
        let profile_hold = checked_dir(&profile)?;
        fixed_ntfs(&root, &root_hold)?;
        fixed_ntfs(&profile, &profile_hold)?;
        if file_info(&root_hold)?.volume != file_info(&profile_hold)?.volume
            || fs::read_dir(&profile)?.next().is_some()
        {
            return Err(reject("windows-admission-profile"));
        }
        let home_entries: Vec<_> = fs::read_dir(&profile_home)?.collect::<Result<Vec<_>, _>>()?;
        if home_entries.len() != 1 || home_entries[0].file_name() != OsStr::new(PROFILE) {
            return Err(reject("windows-admission-profile"));
        }
        let (mut manifest_hold, manifest_info) = locked_file(&root.join(MANIFEST))?;
        if size(&manifest_info) == 0 || size(&manifest_info) > MAX_MANIFEST as u64 {
            return Err(reject("windows-admission-manifest-size"));
        }
        let mut raw = Vec::new();
        Read::by_ref(&mut manifest_hold)
            .take(MAX_MANIFEST as u64 + 1)
            .read_to_end(&mut raw)?;
        if raw.len() as u64 != size(&manifest_info)
            || !same_identity(&manifest_info, &file_info(&manifest_hold)?)
        {
            return Err(reject("windows-admission-manifest-changed"));
        }
        let m = parse_manifest(&raw, expected)?;
        let mut expected_files: BTreeSet<_> = m.files.iter().map(|r| r.path.clone()).collect();
        expected_files.insert(MANIFEST.into());
        let mut expected_dirs = BTreeSet::new();
        for r in &m.files {
            for (i, _) in r.path.match_indices('/') {
                expected_dirs.insert(r.path[..i].to_owned());
            }
        }
        let mut files = BTreeSet::new();
        let mut dirs = BTreeSet::new();
        walk(&root, "", 0, &mut files, &mut dirs)?;
        if files != expected_files || dirs != expected_dirs {
            return Err(reject("windows-admission-file-set"));
        }

        if expected_files
            .len()
            .checked_add(expected_dirs.len())
            .and_then(|n| n.checked_add(3))
            .map_or(true, |n| n > MAX_LEASE_HANDLES)
        {
            return Err(reject("windows-admission-lease-bound"));
        }
        let file_count = m.files.len();
        let bytes = m.files.iter().map(|r| r.bytes).sum();
        let mut directories = Vec::with_capacity(expected_dirs.len() + 1);
        directories.push(HeldDirectory {
            path: root.clone(),
            info: file_info(&root_hold)?,
            file: root_hold,
        });
        for rel in &expected_dirs {
            directories.push(hold_directory(root.join(rel))?);
        }
        let mut rows = Vec::with_capacity(file_count + 1);
        let manifest_row = Row {
            path: MANIFEST.into(),
            bytes: raw.len() as u64,
            sha256: expected.manifest_sha256.into(),
        };
        hash_held_file(&mut manifest_hold, &manifest_row, &manifest_info)?;
        rows.push(HeldRow {
            row: manifest_row,
            file: manifest_hold,
            info: manifest_info,
        });
        for row in m.files {
            rows.push(hold_row(&root.join(&row.path), row)?);
        }
        drop(profile_hold);
        drop(home_hold);
        let mut admitted = Self {
            root,
            profile_home,
            profile,
            expected_files,
            expected_dirs,
            rows,
            directories,
            _base: base_hold,
            files: file_count,
            bytes,
            _lease: lease,
        };
        admitted.check_state(false)?;
        Ok(admitted)
    }
    fn check_state(&mut self, rehash: bool) -> io::Result<()> {
        let mut files = BTreeSet::new();
        let mut dirs = BTreeSet::new();
        walk(&self.root, "", 0, &mut files, &mut dirs)?;
        if files != self.expected_files || dirs != self.expected_dirs {
            return Err(reject("windows-admission-file-set"));
        }
        for held in &self.directories {
            let reopened = checked_dir(&held.path)?;
            let current = file_info(&held.file)?;
            if !same_directory_identity(&held.info, &current)
                || !same_directory_identity(&held.info, &file_info(&reopened)?)
            {
                return Err(reject("windows-admission-directory-changed"));
            }
            reject_named_streams(&held.file, &current)?;
        }
        for held in &mut self.rows {
            let (_reopened, current) = locked_file(&self.root.join(&held.row.path))?;
            if !same_identity(&held.info, &current)
                || !same_identity(&held.info, &file_info(&held.file)?)
            {
                return Err(reject("windows-admission-held-identity"));
            }
            if rehash {
                hash_held_file(&mut held.file, &held.row, &held.info)?;
            } else {
                reject_named_streams(&held.file, &held.info)?;
            }
        }
        files.clear();
        dirs.clear();
        walk(&self.root, "", 0, &mut files, &mut dirs)?;
        if files != self.expected_files || dirs != self.expected_dirs {
            return Err(reject("windows-admission-file-set"));
        }
        let _home = checked_dir(&self.profile_home)?;
        let _profile = checked_dir(&self.profile)?;
        if fs::read_dir(&self.profile)?.next().is_some() {
            return Err(reject("windows-admission-profile"));
        }
        let entries: Vec<_> = fs::read_dir(&self.profile_home)?.collect::<Result<Vec<_>, _>>()?;
        if entries.len() != 1 || entries[0].file_name() != OsStr::new(PROFILE) {
            return Err(reject("windows-admission-profile"));
        }
        Ok(())
    }

    /// Fresh dedicated native Tauri profile, independent of server execution clone.
    /// Caller cannot select an arbitrary writable OS/user path.
    #[cfg(feature = "windows-native-workbench-rehearsal")]
    pub(crate) fn hold_dedicated_workbench_binary(&self) -> io::Result<File> {
        let base = self.scratch_path()?;
        let path = base.join("workbench-native.exe");
        if std::env::current_exe()?.canonicalize()? != path {
            return Err(reject("windows-workbench-binary-path"));
        }
        let expected = std::env::var("PI_WINDOWS_WORKBENCH_NATIVE_SHA")
            .map_err(|_| reject("windows-workbench-binary-proof"))?;
        let bytes = std::env::var("PI_WINDOWS_WORKBENCH_NATIVE_BYTES")
            .ok()
            .and_then(|s| s.parse::<u64>().ok())
            .filter(|n| *n > 0 && *n <= MAX_FILE)
            .ok_or_else(|| reject("windows-workbench-binary-proof"))?;
        if !lower_hex(&expected, 64) {
            return Err(reject("windows-workbench-binary-proof"));
        }
        Ok(hold_row(
            &path,
            Row {
                path: "workbench-native.exe".into(),
                bytes,
                sha256: expected,
            },
        )?
        .file)
    }
    #[cfg(feature = "windows-native-workbench-rehearsal")]
    pub(crate) fn seed_workbench_session(&self) -> io::Result<()> {
        use std::io::Write;
        let base = self.scratch_path()?;
        let agent = base
            .join("candidate-runtime/profile-home")
            .join(PROFILE)
            .join("home/.pi/agent");
        if ordinary_dir(&agent)? != agent {
            return Err(reject("windows-workbench-session-root"));
        }
        let sessions = agent.join("sessions");
        if fs::read_dir(&sessions)?.next().is_some() {
            return Err(reject("windows-workbench-session-not-empty"));
        }
        let cwd = agent.join("chats/fixed-combined-fixture");
        fs::create_dir(agent.join("chats"))?;
        fs::create_dir(&cwd)?;
        let dir = sessions.join("combined-workbench-fixture");
        fs::create_dir(&dir)?;
        let timestamp = "2026-01-01T00:00:00.000Z";
        let ms = 1767225600000_i64;
        let id = "independent-combined-workbench-fixture";
        let rows = [
            serde_json::json!({"type":"session","version":3,"id":id,"timestamp":timestamp,"cwd":dunce_path_for_fixture(&cwd)?}),
            serde_json::json!({"type":"message","id":"combined-user","parentId":null,"timestamp":timestamp,"message":{"role":"user","content":"combined-workbench-fixed-synthetic-session","timestamp":ms}}),
            serde_json::json!({"type":"message","id":"combined-assistant","parentId":"combined-user","timestamp":timestamp,"message":{"role":"assistant","content":[{"type":"text","text":"combined-workbench-fixed-synthetic-reply"}],"timestamp":ms,"stopReason":"stop","provider":"synthetic","model":"synthetic","api":"synthetic"}}),
        ];
        let mut output = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(dir.join(format!("2026-01-01T00-00-00.000Z_{id}.jsonl")))?;
        for row in rows {
            writeln!(output, "{}", row)?;
        }
        output.sync_all()?;
        Ok(())
    }
    pub(crate) fn prepare_native_workbench_profile(&self) -> io::Result<PathBuf> {
        let base = self.scratch_path()?;
        let home = base.join("native-workbench-profile");
        let root = home.join(PROFILE);
        let supplied = PathBuf::from(
            std::env::var_os("PI_INDEPENDENT_DATA_ROOT")
                .ok_or_else(|| reject("windows-admission-native-profile"))?,
        );
        if ordinary_dir(&supplied)? != root {
            return Err(reject("windows-admission-native-profile"));
        }
        let _home = checked_dir(&home)?;
        let _root = checked_dir(&root)?;
        fixed_ntfs(&root, &_root)?;
        let inner_home = root.join("home");
        let agent = inner_home.join(".pi").join("agent");
        let expected_paths = [
            ("HOME", inner_home.clone()),
            ("USERPROFILE", inner_home.clone()),
            ("PI_AGENT_HOME", inner_home.clone()),
            ("PI_CODING_AGENT_DIR", agent.clone()),
            ("PI_TEAM_DIR", agent.join("teams")),
            ("APPDATA", inner_home.join("AppData/Roaming")),
            ("LOCALAPPDATA", inner_home.join("AppData/Local")),
            ("TMP", inner_home.join("tmp")),
            ("TEMP", inner_home.join("tmp")),
            ("TMPDIR", inner_home.join("tmp")),
            ("XDG_CONFIG_HOME", inner_home.join(".config")),
            ("XDG_DATA_HOME", inner_home.join(".local/share")),
            ("XDG_STATE_HOME", inner_home.join(".local/state")),
            ("XDG_CACHE_HOME", inner_home.join(".cache")),
            ("XDG_RUNTIME_DIR", inner_home.join(".runtime")),
            ("CARGO_TARGET_DIR", root.join("cargo-target")),
        ];
        for (name, expected) in expected_paths {
            let value = PathBuf::from(
                std::env::var_os(name)
                    .ok_or_else(|| reject("windows-admission-native-profile-env"))?,
            );
            if !value.is_absolute()
                || ordinary_dir(&value)? != expected
                || ordinary_dir(&expected)? != expected
            {
                return Err(reject("windows-admission-native-profile-env"));
            }
        }
        for path in [
            inner_home.join(".pi"),
            inner_home.join("AppData"),
            inner_home.join(".local"),
        ] {
            if ordinary_dir(&path)? != path {
                return Err(reject("windows-admission-native-profile-env"));
            }
        }

        let directory = root.join("native-webview");
        fs::create_dir(&directory)?;
        let _directory = checked_dir(&directory)?;
        Ok(directory)
    }

    pub(crate) fn scratch_path(&self) -> io::Result<PathBuf> {
        self.root
            .parent()
            .map(Path::to_path_buf)
            .ok_or_else(|| reject("windows-admission-runtime-root"))
    }
    pub(crate) fn prepare_compatible_runtime_clone(&mut self) -> io::Result<RuntimeClone> {
        let base = self.scratch_path()?;
        let root = base.join("candidate-runtime");
        fs::create_dir(&root)?;
        let server = root.join("server");
        let mut runtime = RuntimeClone {
            root,
            server,
            rows: Vec::new(),
            expected_files: BTreeSet::new(),
            expected_dirs: BTreeSet::new(),
            entry_hold: None,
            removed: false,
        };
        fs::create_dir(&runtime.server)?;
        let profile = runtime.root.join("profile-home").join(PROFILE);
        let home = profile.join("home");
        let agent = home.join(".pi").join("agent");
        for dir in [
            &agent.join("teams"),
            &agent.join("sessions"),
            &agent.join("skills"),
            &agent.join("extensions"),
            &agent.join("pi-web"),
            &home.join(".agents"),
            &home.join(".claude"),
            &home.join(".config"),
            &home.join(".local/share"),
            &home.join(".local/state"),
            &home.join(".cache"),
            &home.join(".runtime"),
            &home.join("tmp"),
            &home.join("AppData/Roaming"),
            &home.join("AppData/Local"),
            &profile.join("cargo-target"),
        ] {
            fs::create_dir_all(dir)?;
        }
        for held in &mut self.rows {
            let Some(relative) = held.row.path.strip_prefix("resources/server/") else {
                continue;
            };
            let row = Row {
                path: relative.to_owned(),
                bytes: held.row.bytes,
                sha256: held.row.sha256.clone(),
            };
            let destination = runtime.server.join(relative);
            fs::create_dir_all(
                destination
                    .parent()
                    .ok_or_else(|| reject("windows-admission-runtime-root"))?,
            )?;
            let mut output = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&destination)?;
            held.file.seek(SeekFrom::Start(0))?;
            let copied = io::copy(
                &mut Read::by_ref(&mut held.file).take(row.bytes + 1),
                &mut output,
            )?;
            drop(output);
            if copied != row.bytes {
                return Err(reject("windows-admission-runtime-clone-bytes"));
            }
            let reread = hold_row(
                &destination,
                Row {
                    path: row.path.clone(),
                    bytes: row.bytes,
                    sha256: row.sha256.clone(),
                },
            )?;
            if relative == "server.js" {
                runtime.entry_hold = Some(reread.file);
            } else {
                drop(reread);
            }
            runtime.expected_files.insert(relative.to_owned());
            for (i, _) in relative.match_indices('/') {
                runtime.expected_dirs.insert(relative[..i].to_owned());
            }
            runtime.rows.push(row);
        }
        if runtime.entry_hold.is_none() || runtime.rows.is_empty() {
            return Err(reject("windows-admission-runtime-entry"));
        }
        let mut files = BTreeSet::new();
        let mut dirs = BTreeSet::new();
        walk(&runtime.server, "", 0, &mut files, &mut dirs)?;
        if files != runtime.expected_files || dirs != runtime.expected_dirs {
            return Err(reject("windows-admission-runtime-clone-set"));
        }
        self.check_state(false)?;
        Ok(runtime)
    }

    pub(crate) fn revalidate(&mut self) -> io::Result<()> {
        self.check_state(true)
    }
    pub(crate) fn prove_critical_write_denial(&self) -> io::Result<()> {
        for path in [NATIVE, NODE, SERVER, GUARD, MANIFEST] {
            match OpenOptions::new().write(true).open(self.root.join(path)) {
                Err(e) if e.raw_os_error() == Some(32) => {}
                _ => return Err(reject("windows-admission-write-sharing")),
            }
        }
        Ok(())
    }
}
pub(crate) fn current_admission() -> io::Result<WindowsAdmission> {
    let get =
        |key: &str| std::env::var(key).map_err(|_| reject("windows-admission-current-binding"));
    if get("GITHUB_ACTIONS")? != "true"
        || get("RUNNER_ENVIRONMENT")? != "github-hosted"
        || get("PI_WINDOWS_ADMISSION_ACTUAL")? != "1"
    {
        return Err(reject("windows-admission-current-binding"));
    }
    let source = Source {
        status: "clean".into(),
        commit_sha: get("GITHUB_SHA")?,
        tree_sha: get("PI_WINDOWS_ADMISSION_TREE_SHA")?,
    };
    let run = Run {
        run_id: get("GITHUB_RUN_ID")?,
        attempt: get("GITHUB_RUN_ATTEMPT")?,
    };
    let hashes = [
        get("PI_WINDOWS_ADMISSION_MANIFEST_SHA")?,
        get("PI_WINDOWS_ADMISSION_NATIVE_RECEIPT_SHA")?,
        get("PI_WINDOWS_ADMISSION_NATIVE_READBACK_SHA")?,
        get("PI_WINDOWS_ADMISSION_STANDALONE_SHA")?,
        get("PI_WINDOWS_ADMISSION_ASSETS_SHA")?,
        get("PI_WINDOWS_ADMISSION_NATIVE_SHA")?,
        get("PI_WINDOWS_ADMISSION_NODE_SHA")?,
        get("PI_WINDOWS_ADMISSION_SERVER_SHA")?,
        get("PI_WINDOWS_ADMISSION_GUARD_SHA")?,
    ];
    let expected = Expected {
        manifest_sha256: &hashes[0],
        source: &source,
        run: &run,
        native_receipt_sha256: &hashes[1],
        native_readback_sha256: &hashes[2],
        standalone_manifest_sha256: &hashes[3],
        asset_manifest_sha256: &hashes[4],
        native_sha256: &hashes[5],
        node_sha256: &hashes[6],
        server_sha256: &hashes[7],
        guard_sha256: &hashes[8],
    };
    let scratch = PathBuf::from(get("PI_WINDOWS_ADMISSION_SCRATCH")?);
    let temp = PathBuf::from(get("RUNNER_TEMP")?);
    let admission = WindowsAdmission::verify_private_scratch(&scratch, &temp, &expected)?;
    if admission.files <= 4 || admission.bytes == 0 {
        return Err(reject("windows-admission-current-binding"));
    }
    Ok(admission)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use serde_json::{json, Value};
    use std::sync::atomic::{AtomicU64, Ordering as AtomicOrdering};
    const PROOFS: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    static ID: AtomicU64 = AtomicU64::new(0);
    fn fixture() -> (Value, Source, Run, Vec<(&'static str, &'static [u8])>) {
        let source = Source {
            status: "clean".into(),
            commit_sha: "1".repeat(40),
            tree_sha: "2".repeat(40),
        };
        let run = Run {
            run_id: "123".into(),
            attempt: "1".into(),
        };
        let data: Vec<(&str, &[u8])> = vec![
            (NATIVE, b"synthetic native"),
            (GUARD, b"synthetic guard"),
            (NODE, b"synthetic node"),
            (SERVER, b"synthetic server"),
        ];
        let rows: Vec<_> = data
            .iter()
            .map(|(path, bytes)| json!({"path":path,"bytes":bytes.len(),"sha256":digest(bytes)}))
            .collect();
        let value = json!({"schemaVersion":1,"scope":SCOPE,"source":{"status":&source.status,"commitSha":&source.commit_sha,"treeSha":&source.tree_sha},"candidateRun":{"runId":&run.run_id,"attempt":&run.attempt},"platform":"win32","architecture":"x64","identifier":IDENTIFIER,"nodeVersion":"22.19.0","runtimeAuthority":AUTHORITY,"nativeReceiptSha256":PROOFS,"nativeReadbackSha256":PROOFS,"standaloneManifestSha256":PROOFS,"assetManifestSha256":PROOFS,"nativeSha256":digest(data[0].1),"guardSha256":digest(data[1].1),"nodeSha256":digest(data[2].1),"serverSha256":digest(data[3].1),"files":rows,"ownedServerEnabled":false,"fullSdkOverlayVerified":false,"systemInstallationPerformed":false,"signedVerified":false,"releaseStatus":"blocked","licenseStatus":"unverified"});
        (value, source, run, data)
    }
    fn expected<'a>(
        hash: &'a str,
        s: &'a Source,
        r: &'a Run,
        fixed: &'a [String; 4],
    ) -> Expected<'a> {
        Expected {
            manifest_sha256: hash,
            source: s,
            run: r,
            native_receipt_sha256: PROOFS,
            native_readback_sha256: PROOFS,
            standalone_manifest_sha256: PROOFS,
            asset_manifest_sha256: PROOFS,
            native_sha256: &fixed[0],
            guard_sha256: &fixed[1],
            node_sha256: &fixed[2],
            server_sha256: &fixed[3],
        }
    }
    #[test]
    fn manifest_source_runtime_and_windows_aliases_fail_closed() {
        let (value, source, run, data) = fixture();
        let fixed = [
            digest(data[0].1),
            digest(data[1].1),
            digest(data[2].1),
            digest(data[3].1),
        ];
        let raw = serde_json::to_vec(&value).unwrap();
        let hash = digest(&raw);
        assert!(parse_manifest(&raw, &expected(&hash, &source, &run, &fixed)).is_ok());
        for i in 0..6 {
            let mut changed = value.clone();
            match i {
                0 => changed["ownedServerEnabled"] = json!(true),
                1 => changed["source"]["commitSha"] = json!("3".repeat(40)),
                2 => changed["nodeSha256"] = json!(PROOFS),
                3 => changed["files"][0]["path"] = json!("../native"),
                4 => changed["files"][1]["path"] = json!("bin/PI-AGENT-INDEPENDENT-DEV.EXE"),
                _ => changed["unknown"] = json!(false),
            };
            let raw = serde_json::to_vec(&changed).unwrap();
            let h = digest(&raw);
            assert!(parse_manifest(&raw, &expected(&h, &source, &run, &fixed)).is_err());
        }
        let rows = vec![
            Row {
                path: "resources/A/x".into(),
                bytes: 1,
                sha256: PROOFS.into(),
            },
            Row {
                path: "resources/a/y".into(),
                bytes: 1,
                sha256: PROOFS.into(),
            },
        ];
        assert!(check_aliases(&rows).is_err());
        for path in [
            "windows-launch-admission.json/foreign",
            "WINDOWS-LAUNCH-ADMISSION.JSON",
        ] {
            assert!(check_aliases(&[Row {
                path: path.into(),
                bytes: 1,
                sha256: PROOFS.into()
            }])
            .is_err());
        }
        for bad in [
            "C:/x",
            "a\\b",
            "resources/AUX.txt",
            "x/.npmrc",
            "x/auth.json",
            "x/COM¹.txt",
            "x/trailing.",
            "x/x:stream",
        ] {
            assert!(!safe_path(bad), "fixed bad path accepted");
        }
    }
    fn fixture_stream(path: &Path) -> PathBuf {
        let mut value = path.as_os_str().to_os_string();
        value.push(":pixh-fixture-stream:$DATA");
        PathBuf::from(value)
    }
    #[test]
    fn actual_ntfs_candidate_snapshot_and_foreign_bytes_links_profile_refused() {
        assert!(
            std::env::var_os("GITHUB_ACTIONS").as_deref() == Some(OsStr::new("true"))
                && std::env::var_os("RUNNER_ENVIRONMENT").as_deref()
                    == Some(OsStr::new("github-hosted"))
                && std::env::var_os("PI_WINDOWS_ADMISSION_FIXTURE").as_deref()
                    == Some(OsStr::new("1"))
        );
        let temp = ordinary_dir(Path::new(
            &std::env::var_os("RUNNER_TEMP").expect("private runner temp"),
        ))
        .unwrap();
        let scratch = temp.join(format!(
            "pixh-windows-private-candidate-test-{}-{}",
            std::process::id(),
            ID.fetch_add(1, AtomicOrdering::Relaxed)
        ));
        fs::create_dir(&scratch).unwrap();
        struct Cleanup(PathBuf);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }
        let cleanup = Cleanup(scratch.clone());
        let root = scratch.join("candidate");
        fs::create_dir(&root).unwrap();
        let profile = scratch.join("profile-home").join(PROFILE);
        fs::create_dir_all(&profile).unwrap();
        let (value, s, r, data) = fixture();
        let fixed = [
            digest(data[0].1),
            digest(data[1].1),
            digest(data[2].1),
            digest(data[3].1),
        ];
        for (path, bytes) in &data {
            let full = root.join(path);
            fs::create_dir_all(full.parent().unwrap()).unwrap();
            fs::write(full, bytes).unwrap();
        }
        let raw = serde_json::to_vec(&value).unwrap();
        let hash = digest(&raw);
        fs::write(root.join(MANIFEST), raw).unwrap();
        let e = expected(&hash, &s, &r, &fixed);
        let mut admitted = WindowsAdmission::verify_private_scratch(&scratch, &temp, &e).unwrap();
        assert_eq!(admitted.files, 4);
        assert!(admitted.bytes > 0);
        assert_eq!(admitted.rows.len(), 5);
        admitted.prove_critical_write_denial().unwrap();
        assert!(WindowsAdmission::verify_private_scratch(&scratch, &temp, &e).is_err());
        let late_stream = fixture_stream(&root.join(NODE));
        match fs::write(&late_stream, b"synthetic alternate stream") {
            Ok(()) => {
                assert!(admitted.revalidate().is_err());
                drop(admitted);
                fs::remove_file(&late_stream).unwrap();
            }
            Err(error) => {
                assert!(matches!(error.raw_os_error(), Some(5) | Some(32)));
                drop(admitted);
            }
        }
        let mut admitted = WindowsAdmission::verify_private_scratch(&scratch, &temp, &e).unwrap();
        let extra = root.join("foreign-extra");
        match OpenOptions::new().write(true).create_new(true).open(&extra) {
            Ok(file) => {
                drop(file);
                assert!(admitted.revalidate().is_err());
                drop(admitted);
                fs::remove_file(&extra).unwrap();
            }
            Err(error) => {
                assert!(matches!(error.raw_os_error(), Some(5) | Some(32)));
                drop(admitted);
            }
        }
        for host in [root.join(NODE), root.join("resources"), root.join(MANIFEST)] {
            let stream = fixture_stream(&host);
            fs::write(&stream, b"synthetic preexisting stream")
                .expect("hosted NTFS named stream fixture");
            assert!(WindowsAdmission::verify_private_scratch(&scratch, &temp, &e).is_err());
            fs::remove_file(stream).unwrap();
        }
        let admitted = WindowsAdmission::verify_private_scratch(&scratch, &temp, &e).unwrap();
        drop(admitted);
        fs::write(root.join(NODE), b"foreign node").unwrap();
        assert!(WindowsAdmission::verify_private_scratch(&scratch, &temp, &e).is_err());
        fs::write(root.join(NODE), data[2].1).unwrap();
        let link = scratch.join("foreign-link");
        fs::hard_link(root.join(NODE), &link).unwrap();
        assert!(WindowsAdmission::verify_private_scratch(&scratch, &temp, &e).is_err());
        fs::remove_file(link).unwrap();
        fs::write(profile.join("foreign"), b"synthetic").unwrap();
        assert!(WindowsAdmission::verify_private_scratch(&scratch, &temp, &e).is_err());
        fs::remove_file(profile.join("foreign")).unwrap();
        let outside = scratch.join("outside");
        fs::write(&outside, data[3].1).unwrap();
        fs::remove_file(root.join(SERVER)).unwrap();
        std::os::windows::fs::symlink_file(&outside, root.join(SERVER))
            .expect("hosted synthetic reparse fixture");
        assert!(WindowsAdmission::verify_private_scratch(&scratch, &temp, &e).is_err());
        fs::remove_file(root.join(SERVER)).unwrap();
        fs::write(root.join(SERVER), data[3].1).unwrap();
        assert!(WindowsAdmission::verify_private_scratch(&scratch, &temp, &e).is_ok());
        fs::remove_dir_all(&scratch).unwrap();
        drop(cleanup);
        println!("windows-private-admission-v1: exact manifest and ordinary NTFS bytes, foreign runtime, hardlink, reparse and profile refusal verified; no launch");
        println!("windows-private-admission-v2: held ordinary streams deny incompatible writes, exclusive lease, NTFS named streams and namespace change refusal verified; no launch");
    }
    pub(crate) fn same_run_admission() -> WindowsAdmission {
        current_admission().expect("same-run private candidate admission")
    }
    #[test]
    #[ignore = "same-run actual candidate verifier; called only by bound producer"]
    fn actual_same_run_windows_candidate() {
        let admission = same_run_admission();
        drop(admission);
        println!("windows-private-admission-v1: same-run actual candidate verified; no launch");
    }
}
