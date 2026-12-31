//! Private Windows candidate byte admission. No launch, install or SDK authority.
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    cell::Cell,
    cmp::Ordering,
    collections::BTreeSet,
    ffi::{c_void, OsStr},
    fs::{self, File, OpenOptions},
    io::{self, Read},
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
    Ok((f, i))
}
fn size(info: &FileInfo) -> u64 {
    (u64::from(info.size_hi) << 32) | u64::from(info.size_lo)
}
fn hash_row(path: &Path, row: &Row) -> io::Result<File> {
    let (mut f, before) = locked_file(path)?;
    if size(&before) != row.bytes || row.bytes > MAX_FILE {
        return Err(reject("windows-admission-file-size"));
    }
    let mut hash = Sha256::new();
    let mut total = 0u64;
    let mut buf = [0u8; 65536];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        total += n as u64;
        if total > row.bytes {
            return Err(reject("windows-admission-file-size"));
        }
        hash.update(&buf[..n]);
    }
    if total != row.bytes
        || format!("{:x}", hash.finalize()) != row.sha256
        || !same_identity(&before, &file_info(&f)?)
    {
        return Err(reject("windows-admission-file-bytes"));
    }
    Ok(f)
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
// Snapshot proof only. Original held handles deny write/delete sharing on the
// four critical files. A separate launch lease and alternate-stream proof
// are mandatory before any future execution; this is not signing authority.
struct WindowsAdmission {
    _root: File,
    _profile: File,
    _manifest: File,
    _critical: Vec<File>,
    files: usize,
    bytes: u64,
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
        let _base_hold = checked_dir(&base)?;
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
        let mut critical = Vec::new();
        let mut bytes = 0;
        for row in &m.files {
            let file = hash_row(&root.join(&row.path), row)?;
            bytes += row.bytes;
            if [NATIVE, NODE, SERVER, GUARD].contains(&row.path.as_str()) {
                critical.push(file);
            }
        }
        if critical.len() != 4 {
            return Err(reject("windows-admission-essential"));
        }
        files.clear();
        dirs.clear();
        walk(&root, "", 0, &mut files, &mut dirs)?;
        if files != expected_files
            || dirs != expected_dirs
            || !same_identity(&manifest_info, &file_info(&manifest_hold)?)
            || fs::read_dir(&profile)?.next().is_some()
        {
            return Err(reject("windows-admission-tree-changed"));
        }
        drop(home_hold);
        Ok(Self {
            _root: root_hold,
            _profile: profile_hold,
            _manifest: manifest_hold,
            _critical: critical,
            files: m.files.len(),
            bytes,
        })
    }
}
#[cfg(test)]
mod tests {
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
        let admitted = WindowsAdmission::verify_private_scratch(&scratch, &temp, &e).unwrap();
        assert_eq!(admitted.files, 4);
        assert!(admitted.bytes > 0);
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
    }
    #[test]
    #[ignore = "same-run actual candidate verifier; called only by bound producer"]
    fn actual_same_run_windows_candidate() {
        let get = |key: &str| std::env::var(key).expect("required candidate binding");
        assert!(
            get("GITHUB_ACTIONS") == "true"
                && get("RUNNER_ENVIRONMENT") == "github-hosted"
                && get("PI_WINDOWS_ADMISSION_ACTUAL") == "1"
        );
        let source = Source {
            status: "clean".into(),
            commit_sha: get("GITHUB_SHA"),
            tree_sha: get("PI_WINDOWS_ADMISSION_TREE_SHA"),
        };
        let run = Run {
            run_id: get("GITHUB_RUN_ID"),
            attempt: get("GITHUB_RUN_ATTEMPT"),
        };
        let hashes = [
            get("PI_WINDOWS_ADMISSION_MANIFEST_SHA"),
            get("PI_WINDOWS_ADMISSION_NATIVE_RECEIPT_SHA"),
            get("PI_WINDOWS_ADMISSION_NATIVE_READBACK_SHA"),
            get("PI_WINDOWS_ADMISSION_STANDALONE_SHA"),
            get("PI_WINDOWS_ADMISSION_ASSETS_SHA"),
            get("PI_WINDOWS_ADMISSION_NATIVE_SHA"),
            get("PI_WINDOWS_ADMISSION_NODE_SHA"),
            get("PI_WINDOWS_ADMISSION_SERVER_SHA"),
            get("PI_WINDOWS_ADMISSION_GUARD_SHA"),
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
        let scratch = PathBuf::from(get("PI_WINDOWS_ADMISSION_SCRATCH"));
        let temp = PathBuf::from(get("RUNNER_TEMP"));
        let admission = WindowsAdmission::verify_private_scratch(&scratch, &temp, &expected)
            .expect("same-run private candidate admission");
        assert!(admission.files > 4 && admission.bytes > 0);
        drop(admission);
        println!("windows-private-admission-v1: same-run actual candidate verified; no launch");
    }
}
