//! Linux x64 explicitly isolated development launcher. This is not the stable
//! packaged launcher, a public installer, or a production runtime authority.
//! All resources and profile paths derive from one owned temporary directory.
#![cfg(all(target_os = "linux", target_arch = "x86_64"))]

use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    env,
    ffi::{OsStr, OsString},
    fs::{self, OpenOptions},
    io::{self, Read, Write},
    net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream},
    os::unix::{
        fs::{MetadataExt, OpenOptionsExt},
        process::{CommandExt, ExitStatusExt},
    },
    path::{Path, PathBuf},
    process::{Child, Command, ExitStatus, Stdio},
    thread,
    time::{Duration, Instant},
};

#[path = "install.rs"]
pub mod install;

pub const IDENTIFIER: &str = "com.ojbkxc.pi-agent-independent-dev";
pub const PORT: u16 = 30142;
const PACKAGE: &str = "development-package";
const PROFILE: &str = ".pi-agent-independent-development";
const NATIVE: &str = "bin/pi-agent-independent-dev";
const NODE: &str = "resources/node/node";
const SERVER: &str = "resources/server/server.js";
const NETWORK_GUARD: &str = "resources/server/independent-standalone-network.cjs";
const MAX_FILES: usize = 50_000;
const MAX_TOTAL: u64 = 1536 * 1024 * 1024;
const MAX_FILE: u64 = 512 * 1024 * 1024;
const MAX_MANIFEST: u64 = 32 * 1024 * 1024;
const NOTICE_ROOT: &str = "resources/notices/";
const NOTICE_MANIFEST: &str = "resources/notices/source-attribution-manifest.json";
const MAX_NOTICE_FILE: u64 = 8 * 1024 * 1024;
const MAX_NOTICE_BYTES: u64 = 64 * 1024 * 1024;
const MAX_NOTICE_FILES: usize = 10_000;
const NPM_ROOT: &str = "resources/node/node_modules/npm/";
const NPM_MANIFEST: &str = "resources/node/node_modules/npm/package.json";
const NPM_CLI: &str = "resources/node/node_modules/npm/bin/npm-cli.js";
const NPX_CLI: &str = "resources/node/node_modules/npm/bin/npx-cli.js";
const MAX_NPM_FILES: usize = 20_000;
const MAX_NPM_BYTES: u64 = 128 * 1024 * 1024;
const MAX_NPM_FILE: u64 = 16 * 1024 * 1024;

fn reject(code: &'static str) -> io::Error {
    io::Error::other(code)
}
fn hex(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
fn safe_path(value: &str) -> bool {
    value.len() <= 4096
        && value.split('/').all(|part| {
            !part.is_empty()
                && part != "."
                && part != ".."
                && !part.chars().any(|c| c == '\\' || c.is_control())
                && !matches!(
                    part.to_ascii_lowercase().as_str(),
                    ".git"
                        | ".pi"
                        | ".npmrc"
                        | ".netrc"
                        | ".ssh"
                        | ".aws"
                        | ".credentials"
                        | "credentials.json"
                        | "auth.json"
                )
                && !part.to_ascii_lowercase().starts_with(".env")
        })
}
fn owner_metadata(path: &Path, directory: bool) -> io::Result<fs::Metadata> {
    if fs::canonicalize(path)? != path {
        return Err(reject("independent-launcher-redirected-path"));
    }
    let meta = fs::symlink_metadata(path)?;
    if meta.uid() != unsafe { libc::geteuid() }
        || meta.mode() & 0o7022 != 0
        || if directory {
            !meta.is_dir()
        } else {
            !meta.is_file() || meta.nlink() != 1
        }
    {
        return Err(reject("independent-launcher-ordinary-owned-path-required"));
    }
    Ok(meta)
}
fn file_hash(path: &Path, max: u64) -> io::Result<(u64, String, u32)> {
    let meta = owner_metadata(path, false)?;
    if meta.len() > max {
        return Err(reject("independent-launcher-file-bound"));
    }
    let mut file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(path)?;
    let opened = file.metadata()?;
    if opened.dev() != meta.dev()
        || opened.ino() != meta.ino()
        || opened.nlink() != 1
        || opened.len() != meta.len()
    {
        return Err(reject("independent-launcher-file-replaced"));
    }
    let mut hash = Sha256::new();
    let mut bytes = 0;
    let mut buffer = [0_u8; 64 * 1024];
    loop {
        let n = file.read(&mut buffer)?;
        if n == 0 {
            break;
        }
        bytes += n as u64;
        if bytes > max {
            return Err(reject("independent-launcher-file-bound"));
        }
        hash.update(&buffer[..n]);
    }
    let named = owner_metadata(path, false)?;
    if bytes != meta.len()
        || named.dev() != opened.dev()
        || named.ino() != opened.ino()
        || named.len() != opened.len()
        || named.mode() != opened.mode()
    {
        return Err(reject("independent-launcher-file-changed"));
    }
    Ok((bytes, format!("{:x}", hash.finalize()), meta.mode() & 0o777))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Row {
    path: String,
    bytes: u64,
    sha256: String,
    mode: u32,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Manifest {
    schema_version: u32,
    scope: String,
    identifier: String,
    inventory: Vec<Row>,
    installer_verified: bool,
    signed_verified: bool,
    update_feed_configured: bool,
    release_status: String,
}

// Only the already-admitted original attribution file closure is installed.
// Full legal review and public release provenance remain separate gates.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AttributionManifest {
    schema_version: u32,
    scope: String,
    license_status: String,
    release_status: String,
    files: Vec<AttributionText>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AttributionText {
    path: String,
    bytes: u64,
    sha256: String,
}
fn verify_notice_closure(root: &Path, rows: &BTreeMap<String, (u64, String)>) -> io::Result<()> {
    let (size, digest) = rows
        .get(NOTICE_MANIFEST)
        .ok_or_else(|| reject("independent-launcher-notice-manifest-missing"))?;
    let mut raw = Vec::new();
    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(root.join(NOTICE_MANIFEST))?
        .take(MAX_NOTICE_FILE + 1)
        .read_to_end(&mut raw)?;
    if raw.len() as u64 != *size || format!("{:x}", Sha256::digest(&raw)) != *digest {
        return Err(reject("independent-launcher-notice-manifest-changed"));
    }
    let manifest: AttributionManifest = serde_json::from_slice(&raw)
        .map_err(|_| reject("independent-launcher-notice-manifest-schema"))?;
    if manifest.schema_version != 1
        || manifest.scope != "candidate-original-attribution-texts-not-built-payload"
        || manifest.license_status != "unverified"
        || manifest.release_status != "blocked"
        || manifest.files.is_empty()
        || manifest.files.len() > MAX_NOTICE_FILES
        || rows.len() != manifest.files.len() + 1
    {
        return Err(reject("independent-launcher-notice-manifest-scope"));
    }
    let mut names = BTreeSet::new();
    let mut total = 0_u64;
    for row in manifest.files {
        if !hex(&row.sha256)
            || row.path != format!("texts/{}.txt", row.sha256)
            || row.bytes == 0
            || row.bytes > MAX_NOTICE_FILE
            || !names.insert(row.path.clone())
            || rows.get(&format!("{NOTICE_ROOT}{}", row.path)) != Some(&(row.bytes, row.sha256))
        {
            return Err(reject("independent-launcher-notice-closure"));
        }
        total = total
            .checked_add(row.bytes)
            .ok_or_else(|| reject("independent-launcher-notice-bound"))?;
        if total > MAX_NOTICE_BYTES {
            return Err(reject("independent-launcher-notice-bound"));
        }
    }
    Ok(())
}

#[derive(Deserialize)]
struct NpmPackage {
    name: String,
    version: String,
}
fn verify_npm_manifest(root: &Path, expected: &(u64, String)) -> io::Result<()> {
    let mut raw = Vec::new();
    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(root.join(NPM_MANIFEST))?
        .take(MAX_NPM_FILE + 1)
        .read_to_end(&mut raw)?;
    if raw.len() as u64 != expected.0 || format!("{:x}", Sha256::digest(&raw)) != expected.1 {
        return Err(reject("independent-launcher-npm-manifest-changed"));
    }
    let npm: NpmPackage = serde_json::from_slice(&raw)
        .map_err(|_| reject("independent-launcher-npm-manifest-schema"))?;
    if npm.name != "npm"
        || npm.version.is_empty()
        || npm.version.len() > 64
        || !npm
            .version
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'+'))
        || !npm.version.as_bytes()[0].is_ascii_digit()
    {
        return Err(reject("independent-launcher-npm-identity"));
    }
    Ok(())
}

fn walk(root: &Path, rel: &str, files: &mut BTreeSet<String>) -> io::Result<()> {
    let dir = if rel.is_empty() {
        root.to_path_buf()
    } else {
        root.join(rel)
    };
    owner_metadata(&dir, true)?;
    for item in fs::read_dir(dir)? {
        let item = item?;
        let name = item
            .file_name()
            .into_string()
            .map_err(|_| reject("independent-launcher-path-encoding"))?;
        let path = if rel.is_empty() {
            name
        } else {
            format!("{rel}/{name}")
        };
        if !safe_path(&path) || item.file_type()?.is_symlink() {
            return Err(reject("independent-launcher-path-admission"));
        }
        if item.file_type()?.is_dir() {
            walk(root, &path, files)?;
        } else if item.file_type()?.is_file() {
            owner_metadata(&root.join(&path), false)?;
            files.insert(path);
        } else {
            return Err(reject("independent-launcher-nonordinary-entry"));
        }
        if files.len() > MAX_FILES + 1 {
            return Err(reject("independent-launcher-file-count"));
        }
    }
    Ok(())
}

fn verify_manifest(root: &Path, expected_hash: &str) -> io::Result<()> {
    if !hex(expected_hash) {
        return Err(reject("independent-launcher-manifest-digest"));
    }
    let path = root.join("manifest.json");
    let (bytes, digest, mode) = file_hash(&path, MAX_MANIFEST)?;
    if bytes == 0 || digest != expected_hash || mode != 0o600 {
        return Err(reject("independent-launcher-manifest-digest"));
    }
    let mut raw = Vec::new();
    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(&path)?
        .take(MAX_MANIFEST + 1)
        .read_to_end(&mut raw)?;
    if raw.len() as u64 != bytes || format!("{:x}", Sha256::digest(&raw)) != digest {
        return Err(reject("independent-launcher-manifest-changed"));
    }
    let manifest: Manifest =
        serde_json::from_slice(&raw).map_err(|_| reject("independent-launcher-manifest-schema"))?;
    if manifest.schema_version != 1
        || manifest.scope != "independent-packaged-launch-rehearsal"
        || manifest.identifier != IDENTIFIER
        || manifest.installer_verified
        || manifest.signed_verified
        || manifest.update_feed_configured
        || manifest.release_status != "blocked"
        || manifest.inventory.is_empty()
        || manifest.inventory.len() > MAX_FILES
    {
        return Err(reject("independent-launcher-manifest-scope"));
    }
    let mut expected = BTreeSet::new();
    let mut total = 0_u64;
    let mut notices = BTreeMap::new();
    let mut npm = BTreeMap::new();
    let mut npm_bytes = 0_u64;
    for row in manifest.inventory {
        if !safe_path(&row.path)
            || !(row.path == NATIVE || row.path.starts_with("resources/"))
            || !expected.insert(row.path.clone())
            || !hex(&row.sha256)
            || row.mode > 0o777
        {
            return Err(reject("independent-launcher-manifest-file"));
        }
        if matches!(row.path.as_str(), NATIVE | NODE) && row.mode != 0o700 {
            return Err(reject("independent-launcher-executable-mode"));
        }
        if row.path.to_ascii_lowercase().starts_with(NOTICE_ROOT) {
            let text = format!("{NOTICE_ROOT}texts/{}.txt", row.sha256);
            if (row.path != NOTICE_MANIFEST && row.path != text)
                || row.mode != 0o600
                || row.bytes == 0
                || row.bytes > MAX_NOTICE_FILE
            {
                return Err(reject("independent-launcher-notice-file"));
            }
            notices.insert(row.path.clone(), (row.bytes, row.sha256.clone()));
        }
        if row.path.to_ascii_lowercase().starts_with(NPM_ROOT) {
            if !row.path.starts_with(NPM_ROOT) || row.mode != 0o600 || row.bytes > MAX_NPM_FILE {
                return Err(reject("independent-launcher-npm-file"));
            }
            npm_bytes = npm_bytes
                .checked_add(row.bytes)
                .ok_or_else(|| reject("independent-launcher-npm-bound"))?;
            npm.insert(row.path.clone(), (row.bytes, row.sha256.clone()));
            if npm.len() > MAX_NPM_FILES || npm_bytes > MAX_NPM_BYTES {
                return Err(reject("independent-launcher-npm-bound"));
            }
        }
        let proof = file_hash(&root.join(&row.path), MAX_FILE)?;
        if proof != (row.bytes, row.sha256, row.mode) {
            return Err(reject("independent-launcher-manifest-byte-mismatch"));
        }
        total = total
            .checked_add(row.bytes)
            .ok_or_else(|| reject("independent-launcher-total-bound"))?;
        if total > MAX_TOTAL {
            return Err(reject("independent-launcher-total-bound"));
        }
    }
    for required in [NATIVE, NODE, SERVER, NETWORK_GUARD] {
        if !expected.contains(required) {
            return Err(reject("independent-launcher-resource-missing"));
        }
    }
    verify_notice_closure(root, &notices)?;
    if !npm.contains_key(NPM_CLI) || !npm.contains_key(NPX_CLI) {
        return Err(reject("independent-launcher-npm-cli-missing"));
    }
    verify_npm_manifest(
        root,
        npm.get(NPM_MANIFEST)
            .ok_or_else(|| reject("independent-launcher-npm-manifest-missing"))?,
    )?;
    // The fixed Node distribution must be a native Linux x64 ELF, never
    // a script, host Node override or arbitrary executable path.
    let mut header = [0_u8; 64];
    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(root.join(NODE))?
        .read_exact(&mut header)?;
    if &header[..4] != b"\x7fELF"
        || header[4] != 2
        || header[5] != 1
        || u16::from_le_bytes([header[18], header[19]]) != 62
    {
        return Err(reject("independent-launcher-node-format"));
    }
    expected.insert("manifest.json".into());
    let mut actual = BTreeSet::new();
    walk(root, "", &mut actual)?;
    if expected != actual {
        return Err(reject("independent-launcher-file-set"));
    }
    Ok(())
}

fn profile_paths(root: &Path) -> BTreeMap<&'static str, PathBuf> {
    let home = root.join("home");
    let agent = home.join(".pi/agent");
    BTreeMap::from([
        ("PI_INDEPENDENT_DATA_ROOT", root.to_path_buf()),
        ("HOME", home.clone()),
        ("PI_AGENT_HOME", home.clone()),
        ("PI_CODING_AGENT_DIR", agent.clone()),
        ("PI_TEAM_DIR", agent.join("teams")),
        ("TMP", home.join("tmp")),
        ("TEMP", home.join("tmp")),
        ("TMPDIR", home.join("tmp")),
        ("XDG_CONFIG_HOME", home.join(".config")),
        ("XDG_DATA_HOME", home.join(".local/share")),
        ("XDG_STATE_HOME", home.join(".local/state")),
        ("XDG_CACHE_HOME", home.join(".cache")),
        ("XDG_RUNTIME_DIR", home.join(".runtime")),
    ])
}

pub struct Admission {
    package: PathBuf,
    profile: PathBuf,
    manifest_hash: String,
    token: String,
    instance: String,
    lease: install::LaunchLease,
}
impl Admission {
    // Only current_exe and the fixed environment are used in the native app.
    pub fn from_current_process() -> io::Result<Self> {
        // Do not enumerate or read the caller's unrelated credentials. The
        // admission gate needs only these fixed path/identity/opt-in values.
        let keys = [
            "PI_AGENT_INDEPENDENT_DEV",
            "PI_INDEPENDENT_PACKAGED_LAUNCH_REHEARSAL",
            "PI_INDEPENDENT_QUERY_PROBE",
            "PI_INDEPENDENT_V2_PROBE",
            "PI_INDEPENDENT_V2_SESSION_PROBE",
            "PI_INDEPENDENT_COMBINED_WORKBENCH_PROBE",
            "PI_INDEPENDENT_PACKAGED_MANIFEST_SHA256",
            "PI_DESKTOP_API_TOKEN",
            "PI_DESKTOP_INSTANCE_ID",
            "PI_INDEPENDENT_DATA_ROOT",
            "HOME",
            "PI_AGENT_HOME",
            "PI_CODING_AGENT_DIR",
            "PI_TEAM_DIR",
            "TMP",
            "TEMP",
            "TMPDIR",
            "XDG_CONFIG_HOME",
            "XDG_DATA_HOME",
            "XDG_STATE_HOME",
            "XDG_CACHE_HOME",
            "XDG_RUNTIME_DIR",
        ];
        let values: BTreeMap<OsString, OsString> = keys
            .into_iter()
            .filter_map(|key| env::var_os(key).map(|value| (key.into(), value)))
            .collect();
        Self::admit(&env::current_exe()?, &values)
    }
    fn admit(executable: &Path, env: &BTreeMap<OsString, OsString>) -> io::Result<Self> {
        let value = |key: &str| env.get(OsStr::new(key)).map(OsString::as_os_str);
        if value("PI_AGENT_INDEPENDENT_DEV") != Some(OsStr::new("1"))
            || value("PI_INDEPENDENT_PACKAGED_LAUNCH_REHEARSAL") != Some(OsStr::new("1"))
            || [
                "PI_INDEPENDENT_QUERY_PROBE",
                "PI_INDEPENDENT_V2_PROBE",
                "PI_INDEPENDENT_V2_SESSION_PROBE",
                "PI_INDEPENDENT_COMBINED_WORKBENCH_PROBE",
            ]
            .iter()
            .any(|name| value(name).is_some())
        {
            return Err(reject("independent-launcher-opt-in-required"));
        }
        let package = executable
            .parent()
            .and_then(Path::parent)
            .ok_or_else(|| reject("independent-launcher-layout"))?;
        if executable != package.join(NATIVE) || package.file_name() != Some(OsStr::new(PACKAGE)) {
            return Err(reject("independent-launcher-layout"));
        }
        let parent = package
            .parent()
            .ok_or_else(|| reject("independent-launcher-layout"))?;
        let name = parent
            .file_name()
            .and_then(OsStr::to_str)
            .ok_or_else(|| reject("independent-launcher-layout"))?;
        let suffix = name
            .strip_prefix("pi-independent-packaged-launch-")
            .ok_or_else(|| reject("independent-launcher-owned-root"))?;
        if parent.parent() != Some(fs::canonicalize("/tmp")?.as_path())
            || suffix.is_empty()
            || !suffix
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        {
            return Err(reject("independent-launcher-owned-root"));
        }
        if owner_metadata(parent, true)?.mode() & 0o777 != 0o700 {
            return Err(reject("independent-launcher-owned-root"));
        }
        owner_metadata(package, true)?;
        let profile = parent.join(PROFILE);
        for (key, path) in profile_paths(&profile) {
            if value(key) != Some(path.as_os_str()) {
                return Err(reject("independent-launcher-profile-mismatch"));
            }
            owner_metadata(&path, true)?;
        }
        let token = value("PI_DESKTOP_API_TOKEN")
            .and_then(OsStr::to_str)
            .filter(|s| hex(s))
            .ok_or_else(|| reject("independent-launcher-identity"))?
            .to_owned();
        let instance = value("PI_DESKTOP_INSTANCE_ID")
            .and_then(OsStr::to_str)
            .filter(|s| hex(s))
            .ok_or_else(|| reject("independent-launcher-identity"))?
            .to_owned();
        if token == instance {
            return Err(reject("independent-launcher-identity"));
        }
        let manifest_hash = value("PI_INDEPENDENT_PACKAGED_MANIFEST_SHA256")
            .and_then(OsStr::to_str)
            .filter(|s| hex(s))
            .ok_or_else(|| reject("independent-launcher-manifest-digest"))?
            .to_owned();
        let lease = install::LaunchLease::exclusive(parent)?;
        verify_manifest(package, &manifest_hash)?;
        Ok(Self {
            package: package.to_path_buf(),
            profile,
            manifest_hash,
            token,
            instance,
            lease,
        })
    }
    pub fn start(self) -> io::Result<OwnedServer> {
        self.start_with_timeout(Duration::from_secs(90))
    }
    fn start_with_timeout(self, timeout: Duration) -> io::Result<OwnedServer> {
        // Revalidate after admission and before spawning the exact bundled Node.
        verify_manifest(&self.package, &self.manifest_hash)?;
        let address = SocketAddr::from((Ipv4Addr::LOCALHOST, PORT));
        drop(
            TcpListener::bind(address)
                .map_err(|_| reject("independent-launcher-port-unavailable"))?,
        );
        let node = self.package.join(NODE);
        let mut command = Command::new(&node);
        command
            .env_clear()
            .arg(self.package.join(SERVER))
            .current_dir(self.package.join("resources/server"))
            .env(
                "PATH",
                node.parent()
                    .ok_or_else(|| reject("independent-launcher-layout"))?,
            )
            .env("HOSTNAME", "127.0.0.1")
            .env("PORT", PORT.to_string())
            .env("NODE_ENV", "production")
            .env("NEXT_TELEMETRY_DISABLED", "1")
            .env("PI_WEB_DESKTOP_BUILD", "1")
            .env("PI_WEB_DISABLE_RELAY", "1")
            .env("PI_WEB_DISABLE_SCHEDULER", "1")
            .env("PI_WEB_DISABLE_KEEPALIVE", "1")
            .env("PI_WEB_DISABLE_TEAMS_FALLBACK", "1")
            .env("PI_WEB_TELEMETRY", "0")
            .env("PI_WEB_DISABLE_TELEMETRY_UPLOAD", "1")
            .env("PI_WEB_DISABLE_TUNNEL", "1")
            .env("PI_INDEPENDENT_STRICT_LOOPBACK", "1")
            .env(
                "NODE_OPTIONS",
                format!("--require={}", self.package.join(NETWORK_GUARD).display()),
            )
            .env("PI_DESKTOP_API_TOKEN", &self.token)
            .env("PI_DESKTOP_INSTANCE_ID", &self.instance)
            .env("PI_WEB_PARENT_PID", std::process::id().to_string())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .process_group(0);
        for (key, path) in profile_paths(&self.profile) {
            command.env(key, path);
        }
        let parent = std::process::id() as i32;
        let lease_fd = self.lease.child_fd()?;
        // The direct child receives a death signal when its spawning parent
        // dies. It also keeps the exclusive open-file-description lease
        // across exec until the descriptor closes, so dropping the parent descriptor cannot race
        // an install/remove against a still-running direct server.
        unsafe {
            command.pre_exec(move || {
                if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL) != 0 {
                    return Err(io::Error::last_os_error());
                }
                if libc::getppid() != parent {
                    return Err(io::Error::from_raw_os_error(libc::ESRCH));
                }
                // fcntl changes only the forked child's descriptor flags,
                // not the parent's. Never opt any other descriptor into exec.
                let flags = libc::fcntl(lease_fd, libc::F_GETFD);
                if flags < 0 {
                    return Err(io::Error::last_os_error());
                }
                if flags & libc::FD_CLOEXEC == 0 {
                    return Err(io::Error::from_raw_os_error(libc::EINVAL));
                }
                if libc::fcntl(lease_fd, libc::F_SETFD, flags & !libc::FD_CLOEXEC) < 0 {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let mut owned = OwnedServer {
            cleanup_failed: false,
            lease: Some(self.lease),
            child: Some(
                command
                    .spawn()
                    .map_err(|_| reject("independent-launcher-spawn"))?,
            ),
        };
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if owned.try_wait()?.is_some() {
                return Err(reject("independent-launcher-child-exited"));
            }
            if identity_matches(address, &self.instance, deadline) && owned.try_wait()?.is_none() {
                return Ok(owned);
            }
            thread::sleep(
                deadline
                    .saturating_duration_since(Instant::now())
                    .min(Duration::from_millis(50)),
            );
        }
        Err(reject("independent-launcher-identity-timeout"))
    }
}
const IDENTITY_PROBE_TIMEOUT: Duration = Duration::from_millis(500);
const IDENTITY_HEADER_LIMIT: usize = 8192;

fn remaining_time(deadline: Instant) -> Option<Duration> {
    let remaining = deadline.saturating_duration_since(Instant::now());
    (!remaining.is_zero()).then_some(remaining)
}

fn identity_matches(address: SocketAddr, expected: &str, startup_deadline: Instant) -> bool {
    // A slow peer must not renew the timeout with every fragment. All socket
    // operations share one absolute per-probe *and* enclosing startup deadline.
    let deadline = startup_deadline.min(Instant::now() + IDENTITY_PROBE_TIMEOUT);
    let Some(remaining) = remaining_time(deadline) else {
        return false;
    };
    let Ok(mut stream) = TcpStream::connect_timeout(&address, remaining) else {
        return false;
    };
    let request = format!(
        "GET /api/desktop/identity HTTP/1.1\r\nHost: {address}\r\nConnection: close\r\n\r\n"
    );
    let mut pending = request.as_bytes();
    while !pending.is_empty() {
        let Some(remaining) = remaining_time(deadline) else {
            return false;
        };
        if stream.set_write_timeout(Some(remaining)).is_err() {
            return false;
        }
        match stream.write(pending) {
            Ok(n) if n > 0 => pending = &pending[n..],
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            _ => return false,
        }
    }
    let mut response = Vec::new();
    let mut buf = [0_u8; 512];
    let header_end = loop {
        let limit = (IDENTITY_HEADER_LIMIT - response.len()).min(buf.len());
        if limit == 0 {
            return false;
        }
        let Some(remaining) = remaining_time(deadline) else {
            return false;
        };
        if stream.set_read_timeout(Some(remaining)).is_err() {
            return false;
        }
        let n = match stream.read(&mut buf[..limit]) {
            Ok(0) => return false,
            Ok(n) => n,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => return false,
        };
        let search_from = response.len().saturating_sub(3);
        response.extend_from_slice(&buf[..n]);
        if remaining_time(deadline).is_none() {
            return false;
        }
        if let Some(index) = response[search_from..]
            .windows(4)
            .position(|w| w == b"\r\n\r\n")
        {
            break search_from + index;
        }
    };
    // 204 has no response body. Do not accept malformed/over-limit framing.
    if header_end + 4 != response.len() {
        return false;
    }
    let Ok(headers) = std::str::from_utf8(&response[..header_end]) else {
        return false;
    };
    let mut lines = headers.split("\r\n");
    if !lines.next().is_some_and(|line| {
        !line.bytes().any(|b| b.is_ascii_control())
            && (line.starts_with("HTTP/1.1 204 ") || line.starts_with("HTTP/1.0 204 "))
    }) {
        return false;
    }
    let mut identity = None;
    for line in lines {
        let Some((key, value)) = line.split_once(':') else {
            return false;
        };
        if key.is_empty()
            || !key
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b))
            || value.bytes().any(|b| b.is_ascii_control() && b != b'\t')
        {
            return false;
        }
        if key.eq_ignore_ascii_case("x-pi-desktop-instance") {
            if identity.is_some() {
                return false;
            }
            identity = Some(value.trim_matches([' ', '\t']));
        }
    }
    identity == Some(expected) && remaining_time(deadline).is_some()
}

// Observe exit without reaping: the owned child PID stays allocated until
// shutdown, so its process-group ID cannot be recycled by another process
// between an early exit/monitor observation and our final group cleanup.
fn observe_child(child: &Child) -> io::Result<Option<ExitStatus>> {
    let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
    loop {
        let result = unsafe {
            libc::waitid(
                libc::P_PID,
                child.id(),
                &mut info,
                libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
            )
        };
        if result == 0 {
            break;
        }
        let error = io::Error::last_os_error();
        if error.kind() != io::ErrorKind::Interrupted {
            return Err(error);
        }
    }
    if unsafe { info.si_pid() } == 0 {
        return Ok(None);
    }
    let status = unsafe { info.si_status() };
    let raw = match info.si_code {
        libc::CLD_EXITED => status << 8,
        libc::CLD_KILLED => status,
        libc::CLD_DUMPED => status | 0x80,
        _ => return Err(reject("independent-launcher-unexpected-child-status")),
    };
    Ok(Some(ExitStatus::from_raw(raw)))
}
// The direct child must still be an unreaped child of this process immediately
// before any numeric group signal. This relies on single-owner wait custody,
// not on defending against a second thread deliberately reaping our child.
fn signal_owned_group(child: &Child, signal: libc::c_int) -> io::Result<()> {
    let exited = observe_child(child)?.is_some();
    let pid = child.id() as i32;
    if unsafe { libc::kill(-pid, signal) } == 0 {
        return Ok(());
    }
    let error = io::Error::last_os_error();
    // An already-exited retained leader may have no remaining group. ESRCH
    // while the leader is still running is not proof of successful cleanup.
    if error.raw_os_error() == Some(libc::ESRCH) && exited {
        Ok(())
    } else {
        Err(error)
    }
}

fn stop_owned_child(child: &mut Child) -> io::Result<()> {
    signal_owned_group(child, libc::SIGTERM)?;
    let deadline = Instant::now() + Duration::from_secs(2);
    while Instant::now() < deadline {
        match observe_child(child)? {
            Some(_) => break,
            None => thread::sleep(Duration::from_millis(50)),
        }
    }
    // Even if the leader exited early, the retained PID still anchors the
    // group. Kill any remaining group members before reaping that leader.
    signal_owned_group(child, libc::SIGKILL)?;
    child.wait().map(|_| ())
}

pub struct OwnedServer {
    child: Option<Child>,
    lease: Option<install::LaunchLease>,
    cleanup_failed: bool,
}
impl OwnedServer {
    pub fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
        if self.cleanup_failed {
            return Err(reject("independent-launcher-cleanup-unconfirmed"));
        }
        match self.child.as_ref() {
            Some(child) => observe_child(child),
            None => Ok(None),
        }
    }
    pub fn stop(&mut self) -> io::Result<()> {
        if self.cleanup_failed {
            return Err(reject("independent-launcher-cleanup-unconfirmed"));
        }
        let Some(mut child) = self.child.take() else {
            return Ok(());
        };
        let result = stop_owned_child(&mut child);
        if result.is_ok() {
            self.lease.take();
        } else {
            // A subsequent stop/Drop cannot retry against a potentially stale
            // PID or report success. Retain the lease while this owner lives.
            self.cleanup_failed = true;
        }
        result
    }
}
impl Drop for OwnedServer {
    fn drop(&mut self) {
        let _ = self.stop();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::os::unix::fs::{symlink, PermissionsExt};

    #[test]
    fn identity_probe_rejects_slow_trickle() {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let address = listener.local_addr().unwrap();
        let peer = thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            let mut request = [0; 512];
            assert!(socket.read(&mut request).unwrap() > 0);
            for part in [
                b"HTTP/1.1 204 No Content\r\n".as_slice(),
                b"X-Pi-Desktop-Instance: expected\r\n",
                b"\r\n",
            ] {
                if socket.write_all(part).is_err() {
                    break;
                }
                thread::sleep(Duration::from_millis(300));
            }
        });
        let start = Instant::now();
        let matched =
            identity_matches(address, "expected", Instant::now() + Duration::from_secs(2));
        let elapsed = start.elapsed();
        peer.join().unwrap();
        assert!(
            !matched,
            "a trickling response cannot satisfy the probe after its total deadline"
        );
        assert!(
            elapsed < Duration::from_millis(800),
            "probe took {elapsed:?}"
        );
    }

    #[test]
    fn identity_probe_respects_outer_deadline_and_exact_header_bound() {
        fn probe(response: Vec<u8>, wait: Duration, budget: Duration) -> (bool, Duration) {
            let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
            let address = listener.local_addr().unwrap();
            let peer = thread::spawn(move || {
                let (mut socket, _) = listener.accept().unwrap();
                socket
                    .set_read_timeout(Some(Duration::from_secs(2)))
                    .unwrap();
                let mut request = [0; 512];
                assert!(socket.read(&mut request).unwrap() > 0);
                thread::sleep(wait);
                let _ = socket.write_all(&response);
            });
            let start = Instant::now();
            let matched = identity_matches(address, "expected", start + budget);
            let elapsed = start.elapsed();
            peer.join().unwrap();
            (matched, elapsed)
        }

        let valid = b"HTTP/1.1 204 No Content\r\nX-Pi-Desktop-Instance: expected\r\n\r\n";
        assert!(probe(valid.to_vec(), Duration::ZERO, Duration::from_secs(2)).0);
        let (matched, elapsed) = probe(
            valid.to_vec(),
            Duration::from_millis(350),
            Duration::from_millis(100),
        );
        assert!(!matched);
        assert!(
            elapsed < Duration::from_millis(300),
            "outer deadline ignored: {elapsed:?}"
        );

        // The terminator is split across reads at the exact byte limit.
        let prefix = b"HTTP/1.1 204 No Content\r\nX-Pi-Desktop-Instance: expected\r\nX-Padding: ";
        for (size, expected) in [
            (IDENTITY_HEADER_LIMIT, true),
            (IDENTITY_HEADER_LIMIT + 1, false),
        ] {
            let mut header = prefix.to_vec();
            header.resize(size - 4, b'a');
            header.extend_from_slice(b"\r\n\r\n");
            assert_eq!(
                probe(header, Duration::ZERO, Duration::from_secs(2)).0,
                expected
            );
        }
        let duplicate = b"HTTP/1.1 204 No Content\r\nX-Pi-Desktop-Instance: expected\r\nx-pi-desktop-instance: expected\r\n\r\n";
        assert!(!probe(duplicate.to_vec(), Duration::ZERO, Duration::from_secs(2)).0);
        let malformed = b"HTTP/1.1 204 No Content\r\n X-Padding: bad\r\nX-Pi-Desktop-Instance: expected\r\n\r\n";
        assert!(!probe(malformed.to_vec(), Duration::ZERO, Duration::from_secs(2)).0);
        assert!(
            !probe(
                valid[..valid.len() - 1].to_vec(),
                Duration::ZERO,
                Duration::from_secs(2)
            )
            .0
        );
    }

    #[test]
    fn stop_does_not_signal_group_after_direct_child_custody_is_lost() {
        // Both real processes are our own test children. The sibling remains
        // in the original group after its leader is reaped, so the stale
        // numeric group ID is still signalable without risking another app.
        let mut leader = Command::new("/bin/sleep")
            .arg("30")
            .process_group(0)
            .spawn()
            .unwrap();
        let mut sibling = Command::new("/bin/sleep")
            .arg("30")
            .process_group(leader.id() as i32)
            .spawn()
            .unwrap();
        leader.kill().unwrap();
        leader.wait().unwrap();
        let mut server = OwnedServer {
            child: Some(leader),
            lease: None,
            cleanup_failed: false,
        };
        let result = server.stop();
        thread::sleep(Duration::from_millis(100));
        let sibling_was_alive = sibling.try_wait().unwrap().is_none();
        // Always clean up our own sibling before assertions.
        let _ = sibling.kill();
        sibling.wait().unwrap();
        assert_eq!(result.unwrap_err().raw_os_error(), Some(libc::ECHILD));
        assert_eq!(
            server.stop().unwrap_err().to_string(),
            "independent-launcher-cleanup-unconfirmed"
        );
        assert!(server.try_wait().is_err());
        assert!(
            sibling_was_alive,
            "stop signalled a group after losing direct-child ownership"
        );
    }

    #[test]
    fn stop_signals_remaining_owned_group_before_reaping_leader() {
        use std::io::{BufRead, BufReader};
        let leader = Command::new("/bin/sleep")
            .arg("30")
            .process_group(0)
            .spawn()
            .unwrap();
        let mut sibling = Command::new("/bin/sh")
            .args(["-c", "trap '' TERM; printf 'ready\n'; exec /bin/sleep 30"])
            .process_group(leader.id() as i32)
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut line = String::new();
        BufReader::new(sibling.stdout.take().unwrap())
            .read_line(&mut line)
            .unwrap();
        assert_eq!(line, "ready\n");
        let pid = leader.id() as i32;
        let mut server = OwnedServer {
            child: Some(leader),
            lease: None,
            cleanup_failed: false,
        };
        // A historical monitor observation must not reap the leader.
        assert!(server.try_wait().unwrap().is_none());
        let result = server.stop();
        let deadline = Instant::now() + Duration::from_secs(1);
        let mut exit = None;
        while Instant::now() < deadline {
            exit = sibling.try_wait().unwrap();
            if exit.is_some() {
                break;
            }
            thread::sleep(Duration::from_millis(20));
        }
        // Always reap our own fixture child, even if the regression returns.
        let _ = sibling.kill();
        sibling.wait().unwrap();
        result.unwrap();
        assert_eq!(exit.and_then(|status| status.signal()), Some(libc::SIGKILL));
        assert_eq!(
            unsafe { libc::waitpid(pid, std::ptr::null_mut(), libc::WNOHANG) },
            -1
        );
        assert_eq!(
            io::Error::last_os_error().raw_os_error(),
            Some(libc::ECHILD)
        );
        assert!(server.stop().is_ok());
    }

    struct Fixture {
        parent: PathBuf,
        package: PathBuf,
        profile: PathBuf,
        env: BTreeMap<OsString, OsString>,
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.parent);
        }
    }
    fn permissions(path: &Path, mode: u32) {
        fs::set_permissions(path, fs::Permissions::from_mode(mode)).unwrap();
    }
    fn put(root: &Path, path: &str, bytes: &[u8], mode: u32) {
        let target = root.join(path);
        fs::create_dir_all(target.parent().unwrap()).unwrap();
        fs::write(&target, bytes).unwrap();
        permissions(&target, mode);
    }
    fn refresh_manifest(f: &mut Fixture) {
        let mut paths = BTreeSet::new();
        walk(&f.package, "", &mut paths).unwrap();
        paths.remove("manifest.json");
        let rows: Vec<_> = paths
            .iter()
            .map(|p| {
                let (bytes, sha256, mode) = file_hash(&f.package.join(p), MAX_FILE).unwrap();
                json!({"path":p,"bytes":bytes,"sha256":sha256,"mode":mode})
            })
            .collect();
        let manifest=serde_json::to_vec(&json!({"schemaVersion":1,"scope":"independent-packaged-launch-rehearsal","identifier":IDENTIFIER,
            "inventory":rows,"installerVerified":false,"signedVerified":false,"updateFeedConfigured":false,"releaseStatus":"blocked"})).unwrap();
        put(&f.package, "manifest.json", &manifest, 0o600);
        f.env.insert(
            "PI_INDEPENDENT_PACKAGED_MANIFEST_SHA256".into(),
            format!("{:x}", Sha256::digest(&manifest)).into(),
        );
    }
    fn fixture(node: &Path, expected: &str) -> Fixture {
        let nonce = format!(
            "{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        let parent =
            PathBuf::from("/tmp").join(format!("pi-independent-packaged-install-source-{nonce}"));
        fs::create_dir(&parent).unwrap();
        permissions(&parent, 0o700);
        let package = parent.join(PACKAGE);
        let profile = parent.join(PROFILE);
        fs::create_dir(&package).unwrap();
        permissions(&package, 0o700);
        for path in profile_paths(&profile).values() {
            fs::create_dir_all(path).unwrap();
            permissions(path, 0o700);
        }
        // Native fixture denotes the fixed path only; it is never executed.
        put(
            &package,
            NATIVE,
            b"synthetic native path fixture, not an executable",
            0o700,
        );
        fs::create_dir_all(package.join("resources/node")).unwrap();
        fs::copy(node, package.join(NODE)).unwrap();
        permissions(&package.join(NODE), 0o700);
        assert_eq!(
            file_hash(&package.join(NODE), MAX_FILE).unwrap().1,
            expected
        );
        put(
            &package,
            NETWORK_GUARD,
            include_bytes!("../../../../scripts/independent-standalone-network.cjs"),
            0o600,
        );
        let script = r#"
          const http=require('node:http'),fs=require('node:fs'),path=require('node:path');
          const receipt={isolated:process.env.HOME===process.env.PI_AGENT_HOME&&process.env.PI_CODING_AGENT_DIR===path.join(process.env.HOME,'.pi','agent'),
            noStableFallback:!process.env.PI_DESKTOP_NODE&&!process.env.GITHUB_TOKEN&&process.env.PATH===path.dirname(process.execPath),
            fixedPort:process.env.PORT==='30142',noCredentialInheritance:!process.env.OPENAI_API_KEY};
          fs.writeFileSync(path.join(process.env.HOME,'receipt.json'),JSON.stringify(receipt));
          http.createServer((req,res)=>{if(req.url==='/api/desktop/identity'){res.writeHead(204,{'x-pi-desktop-instance':process.env.PI_DESKTOP_INSTANCE_ID});res.end();}else{res.writeHead(404);res.end();}}).listen(30142,'127.0.0.1');
        "#;
        put(&package, SERVER, script.as_bytes(), 0o600);
        // Synthetic layout-only npm fixture. Actual npm/npx execution happens
        // through the separately admitted pinned distribution in candidate CI.
        put(
            &package,
            NPM_MANIFEST,
            br#"{"name":"npm","version":"10.9.3"}"#,
            0o600,
        );
        put(
            &package,
            NPM_CLI,
            b"synthetic npm entrypoint; never executed",
            0o600,
        );
        put(
            &package,
            NPX_CLI,
            b"synthetic npx entrypoint; never executed",
            0o600,
        );

        let text = b"synthetic original attribution notice fixture";
        let digest = format!("{:x}", Sha256::digest(text));
        let path = format!("texts/{digest}.txt");
        put(&package, &format!("{NOTICE_ROOT}{path}"), text, 0o600);
        put(
            &package,
            NOTICE_MANIFEST,
            &serde_json::to_vec(&json!({
                "schemaVersion":1, "scope":"candidate-original-attribution-texts-not-built-payload",
                "licenseStatus":"unverified","releaseStatus":"blocked",
                "files":[{"path":path,"bytes":text.len(),"sha256":digest}]
            }))
            .unwrap(),
            0o600,
        );

        let mut env: BTreeMap<OsString, OsString> = profile_paths(&profile)
            .into_iter()
            .map(|(k, v)| (k.into(), v.into_os_string()))
            .collect();
        for (key, value) in [
            ("PI_AGENT_INDEPENDENT_DEV", "1"),
            ("PI_INDEPENDENT_PACKAGED_LAUNCH_REHEARSAL", "1"),
            ("PI_DESKTOP_API_TOKEN", &"a".repeat(64)),
            ("PI_DESKTOP_INSTANCE_ID", &"b".repeat(64)),
            ("GITHUB_TOKEN", "synthetic-canary"),
            ("OPENAI_API_KEY", "synthetic-canary"),
            ("PI_DESKTOP_NODE", "/usr/bin/node"),
        ] {
            env.insert(key.into(), value.into());
        }
        let mut f = Fixture {
            parent,
            package,
            profile,
            env,
        };
        refresh_manifest(&mut f);
        f
    }

    #[test]
    fn actual_owned_node_launch_and_fail_closed_boundaries() {
        // Explicit test-only pin, never guesses an installed Node or uses a
        // user's runtime configuration. CI supplies the separately pinned Node
        // runner executable and its expected digest.
        let node = env::var("PI_INDEPENDENT_LAUNCHER_TEST_NODE")
            .expect("set explicit test-only Node executable");
        let hash = env::var("PI_INDEPENDENT_LAUNCHER_TEST_NODE_SHA256")
            .expect("set explicit test-only Node digest");
        let node = fs::canonicalize(node).unwrap();
        assert!(hex(&hash));
        let source = fixture(&node, &hash);
        let mut next_source = fixture(&node, &hash);
        let mut next_script = fs::read(next_source.package.join(SERVER)).unwrap();
        next_script.extend_from_slice(b"\n// synthetic private replacement revision\n");
        put(&next_source.package, SERVER, &next_script, 0o600);
        refresh_manifest(&mut next_source);
        let next_manifest = next_source.env[OsStr::new("PI_INDEPENDENT_PACKAGED_MANIFEST_SHA256")]
            .to_str()
            .unwrap()
            .to_owned();
        let suffix = source
            .parent
            .file_name()
            .unwrap()
            .to_str()
            .unwrap()
            .strip_prefix("pi-independent-packaged-install-source-")
            .unwrap();
        let parent = PathBuf::from("/tmp").join(format!("pi-independent-packaged-launch-{suffix}"));
        fs::create_dir(&parent).unwrap();
        permissions(&parent, 0o700);
        let profile = parent.join(PROFILE);
        let mut env = source.env.clone();
        for (key, path) in profile_paths(&profile) {
            env.insert(key.into(), path.into_os_string());
        }
        let mut f = Fixture {
            package: parent.join(PACKAGE),
            parent,
            profile,
            env,
        };
        let manifest = f.env[OsStr::new("PI_INDEPENDENT_PACKAGED_MANIFEST_SHA256")]
            .to_str()
            .unwrap()
            .to_owned();
        install::assert_materializer_request_fixture(&source.parent, &f.parent, &manifest);
        let portable_cases = [
            ["resources/server/Readme", "resources/server/README"],
            ["resources/server/Foo/a", "resources/server/foo/b"],
            ["resources/server/CON.txt", "resources/server/x"],
            ["resources/server/x.", "resources/server/y"],
            ["resources/server/x:stream", "resources/server/y"],
            ["resources/server/.env", "resources/server/y"],
        ];
        for pair in portable_cases {
            assert!(
                install::verify_portable_names(&pair.into_iter().map(str::to_owned).collect())
                    .is_err()
            );
        }
        let no_replace_a = f.parent.join("atomic-a");
        let no_replace_b = f.parent.join("atomic-b");
        fs::create_dir(&no_replace_a).unwrap();
        fs::create_dir(&no_replace_b).unwrap();
        fs::write(no_replace_a.join("a"), b"a").unwrap();
        fs::write(no_replace_b.join("b"), b"b").unwrap();
        assert!(install::rename_no_replace(&no_replace_a, &no_replace_b).is_err());
        assert_eq!(fs::read(no_replace_a.join("a")).unwrap(), b"a");
        assert_eq!(fs::read(no_replace_b.join("b")).unwrap(), b"b");
        fs::remove_dir_all(no_replace_a).unwrap();
        fs::remove_dir_all(no_replace_b).unwrap();
        let install_parent = f.parent.clone();
        let install =
            || install::materialize_development_package(&source.parent, &install_parent, &manifest);
        assert!(install::materialize_development_package(
            &source.parent,
            &f.parent,
            &"0".repeat(64)
        )
        .is_err());
        assert!(!f.package.exists() && !f.profile.exists());
        let unadmitted = source.package.join("resources/server/extra.js");
        fs::write(&unadmitted, b"not in manifest").unwrap();
        assert!(install().is_err());
        fs::remove_file(&unadmitted).unwrap();
        symlink(&source.profile, &f.profile).unwrap();
        assert!(install().is_err());
        fs::remove_file(&f.profile).unwrap();
        let installed = install().unwrap();
        assert_eq!(installed.files, 10);
        assert_eq!(
            fs::read(source.package.join(NOTICE_MANIFEST)).unwrap(),
            fs::read(f.package.join(NOTICE_MANIFEST)).unwrap()
        );
        assert!(installed.bytes > 0);
        assert_ne!(
            fs::metadata(source.package.join(NODE)).unwrap().ino(),
            fs::metadata(f.package.join(NODE)).unwrap().ino()
        );
        assert!(install().is_err());
        verify_manifest(&source.package, &manifest).unwrap();
        let executable = f.package.join(NATIVE);
        // Even a freshly rehashed outer manifest cannot smuggle an arbitrary
        // notice, executable mode, or text omitted by the attribution manifest.
        let original_notices = fs::read(f.package.join(NOTICE_MANIFEST)).unwrap();
        put(&f.package, NOTICE_MANIFEST, br#"{"schemaVersion":1,"scope":"candidate-original-attribution-texts-not-built-payload","licenseStatus":"unverified","releaseStatus":"blocked","files":[]}"#, 0o600);
        refresh_manifest(&mut f);
        assert!(Admission::admit(&executable, &f.env).is_err());
        put(&f.package, NOTICE_MANIFEST, &original_notices, 0o700);
        refresh_manifest(&mut f);
        assert!(Admission::admit(&executable, &f.env).is_err());
        put(&f.package, NOTICE_MANIFEST, &original_notices, 0o600);
        put(
            &f.package,
            "resources/notices/arbitrary.txt",
            b"not an original notice",
            0o600,
        );
        refresh_manifest(&mut f);
        assert!(Admission::admit(&executable, &f.env).is_err());
        fs::remove_file(f.package.join("resources/notices/arbitrary.txt")).unwrap();
        let original_npm_manifest = fs::read(f.package.join(NPM_MANIFEST)).unwrap();
        put(
            &f.package,
            NPM_MANIFEST,
            br#"{"name":"untrusted","version":"10.9.3"}"#,
            0o600,
        );
        refresh_manifest(&mut f);
        assert!(Admission::admit(&executable, &f.env).is_err());
        put(&f.package, NPM_MANIFEST, &original_npm_manifest, 0o600);
        let original_npm_cli = fs::read(f.package.join(NPM_CLI)).unwrap();
        put(&f.package, NPM_CLI, &original_npm_cli, 0o700);
        refresh_manifest(&mut f);
        assert!(Admission::admit(&executable, &f.env).is_err());
        put(&f.package, NPM_CLI, &original_npm_cli, 0o600);
        let original_npx_cli = fs::read(f.package.join(NPX_CLI)).unwrap();
        fs::remove_file(f.package.join(NPX_CLI)).unwrap();
        refresh_manifest(&mut f);
        assert!(Admission::admit(&executable, &f.env).is_err());
        put(&f.package, NPX_CLI, &original_npx_cli, 0o600);
        // Outer manifest must be restored to exact installed bytes.
        fs::copy(
            source.package.join("manifest.json"),
            f.package.join("manifest.json"),
        )
        .unwrap();
        f.env.insert(
            "PI_INDEPENDENT_PACKAGED_MANIFEST_SHA256".into(),
            manifest.clone().into(),
        );
        let admitted = || Admission::admit(&executable, &f.env);
        // The private fixed-root launcher must hold one kernel admission
        // before the ordinary desktop PID file or socket startup is attempted.
        let first = admitted().unwrap();
        assert_eq!(
            admitted().err().map(|error| error.to_string()).as_deref(),
            Some("independent-install-busy")
        );
        drop(first);
        // Both racing paths retain their result until the caller collects it.
        // Exactly one can own this fixed inode; no PID file is needed.
        let (one, two) = thread::scope(|scope| {
            let ready = std::sync::Barrier::new(3);
            // A scoped barrier must outlive both child threads, so borrow it
            // from the enclosing scope through an Arc.
            let ready = std::sync::Arc::new(ready);
            let a = ready.clone();
            let b = ready.clone();
            let admit = &admitted;
            let one = scope.spawn(move || {
                a.wait();
                admit()
            });
            let two = scope.spawn(move || {
                b.wait();
                admit()
            });
            ready.wait();
            (one.join().unwrap(), two.join().unwrap())
        });
        match (one, two) {
            (Ok(_), Err(error)) | (Err(error), Ok(_)) => {
                assert_eq!(error.to_string(), "independent-install-busy")
            }
            _ => panic!("expected exactly one native launch owner"),
        }
        // No raw provider configuration may influence launch.
        let mut wrong = f.env.clone();
        wrong.insert("HOME".into(), "/".into());
        assert!(Admission::admit(&executable, &wrong).is_err());
        let mut wrong = f.env.clone();
        wrong.remove(OsStr::new("PI_INDEPENDENT_PACKAGED_LAUNCH_REHEARSAL"));
        assert!(Admission::admit(&executable, &wrong).is_err());
        let mut wrong = f.env.clone();
        wrong.insert(
            "PI_INDEPENDENT_PACKAGED_MANIFEST_SHA256".into(),
            "0".repeat(64).into(),
        );
        assert!(Admission::admit(&executable, &wrong).is_err());
        let fixture_path = f.package.join(SERVER);
        let original = fs::read(&fixture_path).unwrap();
        fs::remove_file(&fixture_path).unwrap();
        symlink("/tmp", &fixture_path).unwrap();
        assert!(admitted().is_err());
        fs::remove_file(&fixture_path).unwrap();
        put(&f.package, SERVER, &original, 0o600);
        let extra = f.package.join("resources/server/extra.js");
        fs::hard_link(&fixture_path, &extra).unwrap();
        assert!(admitted().is_err());
        fs::remove_file(&extra).unwrap();
        put(
            &f.package,
            "resources/server/extra.js",
            b"unadmitted",
            0o600,
        );
        assert!(admitted().is_err());
        fs::remove_file(&extra).unwrap();
        assert!(Admission::admit(Path::new("/usr/bin/pi-agent"), &f.env).is_err());
        let occupied = TcpListener::bind((Ipv4Addr::LOCALHOST, PORT)).unwrap();
        assert_eq!(
            admitted()
                .unwrap()
                .start_with_timeout(Duration::from_secs(1))
                .err()
                .unwrap()
                .to_string(),
            "independent-launcher-port-unavailable"
        );
        drop(occupied);
        let mut child = admitted()
            .unwrap()
            .start_with_timeout(Duration::from_secs(10))
            .unwrap();
        assert!(identity_matches(
            SocketAddr::from((Ipv4Addr::LOCALHOST, PORT)),
            &"b".repeat(64),
            Instant::now() + Duration::from_secs(1),
        ));
        let receipt: serde_json::Value =
            serde_json::from_slice(&fs::read(f.profile.join("home/receipt.json")).unwrap())
                .unwrap();
        assert_eq!(
            receipt,
            json!({"isolated":true,"noStableFallback":true,"fixedPort":true,"noCredentialInheritance":true})
        );
        let owned_pid = child.child.as_ref().unwrap().id() as i32;
        assert_eq!(
            install::remove_development_package(&f.parent, &manifest)
                .unwrap_err()
                .to_string(),
            "independent-install-busy"
        );
        assert_eq!(
            install::replace_development_package(
                &next_source.parent,
                &f.parent,
                &manifest,
                &next_manifest
            )
            .unwrap_err()
            .to_string(),
            "independent-install-busy"
        );
        // Exercise the actual child-held kernel lease, not merely a
        // parent-side flag. Even loss of the parent's descriptor must leave
        // both second admission and removal blocked while Node is live.
        assert_eq!(
            admitted().err().map(|error| error.to_string()).as_deref(),
            Some("independent-install-busy")
        );
        let parent_lease = child.lease.take().unwrap();
        let parent_fd = parent_lease.child_fd().unwrap();
        assert!(unsafe { libc::fcntl(parent_fd, libc::F_GETFD) } & libc::FD_CLOEXEC != 0);
        drop(parent_lease);
        assert_eq!(
            admitted().err().map(|error| error.to_string()).as_deref(),
            Some("independent-install-busy")
        );
        assert_eq!(
            install::remove_development_package(&f.parent, &manifest)
                .unwrap_err()
                .to_string(),
            "independent-install-busy"
        );
        assert_eq!(
            install::replace_development_package(
                &next_source.parent,
                &f.parent,
                &manifest,
                &next_manifest
            )
            .unwrap_err()
            .to_string(),
            "independent-install-busy"
        );
        child.stop().unwrap();
        // Direct child exit releases its final inherited lock description.
        // A fresh admission can now verify exactly the same installed root.
        drop(admitted().unwrap());
        assert!(child.child.is_none());
        println!("independent-exclusive-launch-custody-v1: second admission refused before spawn; actual Node retains lease after parent descriptor drop; direct exit permits exact reopen");
        assert_eq!(
            unsafe { libc::waitpid(owned_pid, std::ptr::null_mut(), libc::WNOHANG) },
            -1
        );
        assert_eq!(
            io::Error::last_os_error().raw_os_error(),
            Some(libc::ECHILD)
        );
        child.stop().unwrap();
        assert!(TcpListener::bind((Ipv4Addr::LOCALHOST, PORT)).is_ok());
        let retained = fs::read(f.profile.join("home/receipt.json")).unwrap();
        let native_lock_dir = f.profile.join("home/.runtime").join(IDENTIFIER);
        fs::create_dir(&native_lock_dir).unwrap();
        permissions(&native_lock_dir, 0o700);
        let native_lock = native_lock_dir.join("pi-agent.lock");
        fs::write(&native_lock, b"synthetic stale lock").unwrap();
        assert_eq!(
            install::remove_development_package(&f.parent, &manifest)
                .unwrap_err()
                .to_string(),
            "independent-install-native-lock"
        );
        assert_eq!(fs::read(&native_lock).unwrap(), b"synthetic stale lock");
        fs::remove_file(native_lock).unwrap();
        fs::remove_dir(native_lock_dir).unwrap();
        // An unadmitted runtime output cannot trigger recursive removal.
        let extra = f.package.join("resources/server/generated.txt");
        fs::write(&extra, b"unadmitted local output").unwrap();
        assert!(install::remove_development_package(&f.parent, &manifest).is_err());
        assert!(extra.exists() && f.package.exists());
        fs::remove_file(&extra).unwrap();
        install::remove_development_package(&f.parent, &manifest).unwrap();
        assert!(!f.package.exists());
        assert_eq!(
            fs::read(f.profile.join("home/receipt.json")).unwrap(),
            retained
        );
        assert_eq!(install().unwrap(), installed);
        assert_eq!(
            fs::read(f.profile.join("home/receipt.json")).unwrap(),
            retained
        );
        verify_manifest(&source.package, &manifest).unwrap();
        println!("independent-development-install-v1: exact portable source and atomic no-replace materialization, shared launch lease, byte-scoped removal, preserved profile and reinstall verified");
        // Two distinct *real* independently admitted package trees (same
        // pinned Node, different server bytes). Fail-closed upgrade compares
        // exact old/new digests, never edits live state or guesses a version.
        let profile_identity = fs::metadata(&f.profile).unwrap().ino();
        let old_package_identity = fs::metadata(&f.package).unwrap().ino();
        let old_script = fs::read(source.package.join(SERVER)).unwrap();
        assert_ne!(manifest, next_manifest);
        assert_ne!(old_script, next_script);
        assert!(install::replace_development_package(
            &next_source.parent,
            &f.parent,
            &next_manifest,
            &manifest
        )
        .is_err());
        let foreign = next_source.package.join("resources/server/foreign.txt");
        fs::write(&foreign, b"unadmitted replacement").unwrap();
        assert!(install::replace_development_package(
            &next_source.parent,
            &f.parent,
            &manifest,
            &next_manifest
        )
        .is_err());
        assert_eq!(
            fs::metadata(&f.package).unwrap().ino(),
            old_package_identity
        );
        fs::remove_file(&foreign).unwrap();
        let foreign = f.package.join("resources/server/foreign.txt");
        fs::write(&foreign, b"unadmitted installed output").unwrap();
        assert!(install::replace_development_package(
            &next_source.parent,
            &f.parent,
            &manifest,
            &next_manifest
        )
        .is_err());
        assert_eq!(fs::read(&foreign).unwrap(), b"unadmitted installed output");
        fs::remove_file(&foreign).unwrap();
        verify_manifest(&f.package, &manifest).unwrap();
        let upgraded = install::replace_development_package(
            &next_source.parent,
            &f.parent,
            &manifest,
            &next_manifest,
        )
        .unwrap();
        assert_eq!(upgraded.files, installed.files);
        assert_ne!(
            fs::metadata(&f.package).unwrap().ino(),
            old_package_identity
        );
        verify_manifest(&f.package, &next_manifest).unwrap();
        assert_eq!(fs::read(f.package.join(SERVER)).unwrap(), next_script);
        assert_eq!(fs::metadata(&f.profile).unwrap().ino(), profile_identity);
        assert_eq!(
            fs::read(f.profile.join("home/receipt.json")).unwrap(),
            retained
        );
        assert!(Admission::admit(&executable, &f.env).is_err()); // old manifest must not launch new bytes
        let mut upgraded_env = f.env.clone();
        upgraded_env.insert(
            "PI_INDEPENDENT_PACKAGED_MANIFEST_SHA256".into(),
            next_manifest.clone().into(),
        );
        drop(Admission::admit(&executable, &upgraded_env).unwrap());
        assert_eq!(
            install::replace_development_package(
                &source.parent,
                &f.parent,
                &next_manifest,
                &manifest
            )
            .unwrap(),
            installed
        );
        verify_manifest(&f.package, &manifest).unwrap();
        assert_eq!(fs::read(f.package.join(SERVER)).unwrap(), old_script);
        assert_eq!(fs::metadata(&f.profile).unwrap().ino(), profile_identity);
        assert_eq!(
            fs::read(f.profile.join("home/receipt.json")).unwrap(),
            retained
        );
        assert!(Admission::admit(&executable, &upgraded_env).is_err());
        drop(Admission::admit(&executable, &f.env).unwrap());
        verify_manifest(&source.package, &manifest).unwrap();
        verify_manifest(&next_source.package, &next_manifest).unwrap();
        println!("independent-private-upgrade-v1: atomic exact old-new exchange, live lease and stale/foreign refusal, retained profile, digest-selected rollback verified");

        // Correct files but wrong HTTP server identity can never satisfy startup.
        put(&f.package,SERVER,b"require('node:http').createServer((q,s)=>{s.writeHead(204,{'x-pi-desktop-instance':'wrong'});s.end()}).listen(30142,'127.0.0.1');",0o600);
        refresh_manifest(&mut f);
        let result = Admission::admit(&executable, &f.env)
            .unwrap()
            .start_with_timeout(Duration::from_secs(1));
        assert_eq!(
            result.err().unwrap().to_string(),
            "independent-launcher-identity-timeout"
        );
        assert!(TcpListener::bind((Ipv4Addr::LOCALHOST, PORT)).is_ok());
        // Exact manifest admits the script but immediate exit is still failure.
        put(&f.package, SERVER, b"process.exit(2);", 0o600);
        refresh_manifest(&mut f);
        assert_eq!(
            Admission::admit(&executable, &f.env)
                .unwrap()
                .start_with_timeout(Duration::from_secs(2))
                .err()
                .unwrap()
                .to_string(),
            "independent-launcher-child-exited"
        );
        assert!(TcpListener::bind((Ipv4Addr::LOCALHOST, PORT)).is_ok());
        println!("independent-packaged-launcher-v1: actual pinned Node fixture, isolated environment, fixed port, exact identity, symlink/digest/occupancy/early-exit refusal, owned child cleanup verified");
    }
}
