#![cfg(windows)]
//! Real Windows-only CI fixture observations. No adapter/SQLite/native IPC.
//! Absolute paths are used only inside the trusted runner-created fixture;
//! this does NOT prove relative traversal, ACL custody, or production safety.
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Write},
    mem::size_of,
    os::windows::{fs::OpenOptionsExt, io::AsRawHandle},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    ptr::null_mut,
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use windows_sys::Win32::{
    Foundation::{ERROR_ACCESS_DENIED, ERROR_LOCK_VIOLATION, ERROR_SHARING_VIOLATION, HANDLE},
    Storage::FileSystem::{
        FileAttributeTagInfo, FileIdInfo, FileStandardInfo, GetDriveTypeW,
        GetFileInformationByHandleEx, GetFinalPathNameByHandleW, GetVolumeInformationByHandleW,
        LockFileEx, UnlockFileEx, FILE_ATTRIBUTE_REPARSE_POINT, FILE_ATTRIBUTE_TAG_INFO,
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_ID_INFO,
        FILE_INFO_BY_HANDLE_CLASS, FILE_NAME_NORMALIZED, FILE_READ_ATTRIBUTES, FILE_SHARE_READ,
        FILE_SHARE_WRITE, FILE_STANDARD_INFO, LOCKFILE_EXCLUSIVE_LOCK, LOCKFILE_FAIL_IMMEDIATELY,
        VOLUME_NAME_GUID,
    },
    System::IO::OVERLAPPED,
};
const PREFIX: &str = "pi-owned-win-fixture-";
const LEASE: &str = "owner.lock";
const TARGET: &str = "target.bin";
const COPY: &str = "copy.bin";
const HARDLINK: &str = "hardlink.bin";
const SYMLINK: &str = "symlink.bin";
const RENAME_ATTEMPT: &str = "rename-attempt.bin";
const DIRECTORY: &str = "ordinary-directory";
const SHARE: u32 = FILE_SHARE_READ | FILE_SHARE_WRITE;
const DRIVE_FIXED: u32 = 3; // Win32 GetDriveTypeW documented constant.
const CONTENT: &[u8] = b"isolated Windows fixture, never a database";
const MARKER: &str = "windows-owned-fixture-v1: local-ntfs file-id hardlink reparse-leaf fresh-create lease-cross-process crash-release cleanup verified";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Identity {
    volume: u64,
    file: [u8; 16],
}
impl Identity {
    fn wire(self) -> String {
        format!(
            "{:016x}:{}",
            self.volume,
            self.file
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect::<String>()
        )
    }
}
// FILE_STANDARD_INFO has BOOLEAN byte fields. Read raw bytes and validate
// before interpreting, rather than assuming every external value is a Rust bool.
#[repr(C)]
#[derive(Default)]
struct RawStandard {
    allocation: i64,
    end_of_file: i64,
    links: u32,
    delete_pending: u8,
    directory: u8,
}
const _: () = assert!(size_of::<RawStandard>() == size_of::<FILE_STANDARD_INFO>());
#[derive(Debug)]
struct Observation {
    identity: Identity,
    reparse_attribute: bool,
    reparse_tag: u32,
    links: u32,
    delete_pending: bool,
    directory: bool,
}
impl Observation {
    fn ordinary(&self, directory: bool, links: u32) -> bool {
        self.identity.volume != 0
            && self.identity.file != [0; 16]
            && !self.reparse_attribute
            && self.reparse_tag == 0
            && !self.delete_pending
            && self.directory == directory
            && (directory || self.links == links)
    }
}
fn native(file: &File) -> HANDLE {
    file.as_raw_handle().cast()
}
fn observe(file: &File) -> io::Result<Observation> {
    let mut id = FILE_ID_INFO::default();
    let mut tag = FILE_ATTRIBUTE_TAG_INFO::default();
    let mut standard = RawStandard::default();
    // Only these audited, correctly sized layouts reach the API.
    for (class, ptr, size) in [
        (
            FileIdInfo,
            (&mut id as *mut FILE_ID_INFO).cast(),
            size_of::<FILE_ID_INFO>(),
        ),
        (
            FileAttributeTagInfo,
            (&mut tag as *mut FILE_ATTRIBUTE_TAG_INFO).cast(),
            size_of::<FILE_ATTRIBUTE_TAG_INFO>(),
        ),
        (
            FileStandardInfo,
            (&mut standard as *mut RawStandard).cast(),
            size_of::<RawStandard>(),
        ),
    ] {
        // SAFETY: live, borrowed File handle; each output pointer points to a
        // distinct initialized struct of the exact documented size.
        if unsafe {
            GetFileInformationByHandleEx(
                native(file),
                class as FILE_INFO_BY_HANDLE_CLASS,
                ptr,
                size as u32,
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
    }
    if standard.delete_pending > 1 || standard.directory > 1 || standard.end_of_file < 0 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid file metadata",
        ));
    }
    Ok(Observation {
        identity: Identity {
            volume: id.VolumeSerialNumber,
            file: id.FileId.Identifier,
        },
        reparse_attribute: tag.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0,
        reparse_tag: tag.ReparseTag,
        links: standard.links,
        delete_pending: standard.delete_pending != 0,
        directory: standard.directory != 0,
    })
}
fn open_leaf(path: &Path) -> io::Result<File> {
    // Final object only; this flag is NOT an ancestor-traversal guarantee.
    OpenOptions::new()
        .read(true)
        .access_mode(FILE_READ_ATTRIBUTES)
        .share_mode(SHARE)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS)
        .open(path)
}
fn fresh_file(path: &Path) -> io::Result<File> {
    OpenOptions::new()
        .read(true)
        .write(true)
        .create_new(true)
        .share_mode(SHARE)
        .open(path)
}
fn lease_file(path: &Path) -> io::Result<File> {
    OpenOptions::new()
        .read(true)
        .write(true)
        .share_mode(SHARE)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
}
fn verify_ntfs_fixed(file: &File) -> io::Result<()> {
    let mut fsname = [0u16; 32];
    // SAFETY: borrowed handle; optional unused outputs are null, output
    // filesystem name is a writable bounded UTF-16 buffer.
    if unsafe {
        GetVolumeInformationByHandleW(
            native(file),
            null_mut(),
            0,
            null_mut(),
            null_mut(),
            null_mut(),
            fsname.as_mut_ptr(),
            fsname.len() as u32,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    let end = fsname.iter().position(|v| *v == 0).ok_or_else(|| {
        io::Error::new(io::ErrorKind::InvalidData, "unterminated filesystem name")
    })?;
    if String::from_utf16_lossy(&fsname[..end]) != "NTFS" {
        return Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "fixture requires NTFS",
        ));
    }
    // Use the volume GUID returned by an actual file handle, not a caller
    // drive letter. Network or non-GUID resolution must fail explicitly.
    let mut path = [0u16; 4096];
    // SAFETY: live handle and writable fixed-length UTF-16 buffer.
    let len = unsafe {
        GetFinalPathNameByHandleW(
            native(file),
            path.as_mut_ptr(),
            path.len() as u32,
            VOLUME_NAME_GUID | FILE_NAME_NORMALIZED,
        )
    } as usize;
    if len == 0 {
        return Err(io::Error::last_os_error());
    }
    if len >= path.len() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "volume path too long",
        ));
    }
    let resolved = String::from_utf16(&path[..len])
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "invalid volume path"))?;
    let Some(rest) = resolved.strip_prefix(r"\\?\Volume{") else {
        return Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "fixture requires local volume GUID",
        ));
    };
    let Some((guid, _)) = rest.split_once("}\\") else {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid volume GUID",
        ));
    };
    if guid.len() != 36 || !guid.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-') {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid volume GUID",
        ));
    }
    let volume = format!(r"\\?\Volume{{{guid}}}\");
    let wide: Vec<u16> = volume.encode_utf16().chain(Some(0)).collect();
    // SAFETY: trailing NUL-terminated volume root, borrowed buffer.
    if unsafe { GetDriveTypeW(wide.as_ptr()) } != DRIVE_FIXED {
        return Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "fixture requires fixed local drive",
        ));
    }
    Ok(())
}
fn runner_root() -> (PathBuf, File) {
    assert_eq!(
        std::env::var("PI_WINDOWS_OWNED_FIXTURE_TEST").as_deref(),
        Ok("1"),
        "explicit Windows fixture opt-in required; refusal is not a pass"
    );
    let raw = PathBuf::from(std::env::var_os("RUNNER_TEMP").expect("RUNNER_TEMP required"));
    assert!(
        raw.is_absolute() && raw.parent().is_some(),
        "fixture root must be a runner temp directory"
    );
    let initial = open_leaf(&raw).expect("open runner temp leaf");
    assert!(
        observe(&initial).unwrap().ordinary(true, 0),
        "runner temp must be ordinary directory"
    );
    let root = fs::canonicalize(&raw).expect("canonical fixture root");
    let file = open_leaf(&root).expect("open canonical runner temp leaf");
    assert_eq!(
        observe(&file).unwrap().identity,
        observe(&initial).unwrap().identity
    );
    verify_ntfs_fixed(&file).expect("actual local fixed NTFS required");
    (root, file)
}
fn fixture_component(value: &str) -> bool {
    value.strip_prefix(PREFIX).is_some_and(|tail| {
        !tail.is_empty()
            && tail.len() <= 80
            && tail.bytes().all(|b| b.is_ascii_digit() || b == b'-')
    })
}
struct Scratch {
    root: PathBuf,
    name: String,
    dir: PathBuf,
    directory: Option<File>,
    identity: Identity,
    // Hold runner temp anchor while fixture exists. Not a containment proof.
    _parent: File,
}
impl Scratch {
    fn new() -> Self {
        let (root, parent) = runner_root();
        let name = format!(
            "{PREFIX}{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        assert!(fixture_component(&name));
        let dir = root.join(&name);
        fs::create_dir(&dir).expect("exclusive fixture directory creation");
        let directory = open_leaf(&dir).expect("open fresh fixture directory");
        let check = observe(&directory).unwrap();
        assert!(check.ordinary(true, 0));
        assert_eq!(
            check.identity.volume,
            observe(&parent).unwrap().identity.volume
        );
        verify_ntfs_fixed(&directory).expect("fixture local NTFS");
        Self {
            root,
            name,
            dir,
            directory: Some(directory),
            identity: check.identity,
            _parent: parent,
        }
    }
    fn clean(&mut self) -> io::Result<()> {
        if self.directory.is_none() {
            return Ok(());
        }
        let now = open_leaf(&self.dir)?;
        let check = observe(&now)?;
        if check.identity != self.identity
            || !check.ordinary(true, 0)
            || self.dir != self.root.join(&self.name)
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "fixture identity changed; refuse cleanup",
            ));
        }
        drop(now);
        // Fixed generated filenames only; never recursively walk arbitrary
        // contents. Windows remove_file removes leaf symlink, not target.
        for name in [SYMLINK, HARDLINK, RENAME_ATTEMPT, LEASE, COPY, TARGET] {
            match fs::remove_file(self.dir.join(name)) {
                Ok(()) => (),
                Err(e) if e.kind() == io::ErrorKind::NotFound => (),
                Err(e) => return Err(e),
            }
        }
        match fs::remove_dir(self.dir.join(DIRECTORY)) {
            Ok(()) => (),
            Err(e) if e.kind() == io::ErrorKind::NotFound => (),
            Err(e) => return Err(e),
        }
        self.directory.take();
        fs::remove_dir(&self.dir)?;
        Ok(())
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = self.clean();
    }
}

struct Lock<'a>(&'a File);
fn try_lock(file: &File) -> io::Result<Lock<'_>> {
    let mut overlapped = OVERLAPPED::default();
    // SAFETY: synchronous File (no OVERLAPPED open flag); live handle,
    // initialized OVERLAPPED with offset 0, lock exactly byte [0,1).
    if unsafe {
        LockFileEx(
            native(file),
            LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY,
            0,
            1,
            0,
            &mut overlapped,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(Lock(file))
}
impl Drop for Lock<'_> {
    fn drop(&mut self) {
        let mut overlapped = OVERLAPPED::default();
        // SAFETY: same retained handle and fixed lock range. Test caller
        // subsequently closes the File; no production lock protocol.
        let ok = unsafe { UnlockFileEx(native(self.0), 0, 1, 0, &mut overlapped) };
        // Panic during existing unwind would abort; file close still releases.
        if !thread::panicking() {
            assert_ne!(ok, 0, "fixture lease unlock failed");
        }
    }
}

fn child(scratch: &Scratch, mode: &str, identity: Identity) {
    let mut child = Command::new(std::env::current_exe().expect("test binary"))
        .args([
            "--ignored",
            "--exact",
            "windows_owned_fixture_lease_child",
            "--nocapture",
        ])
        .env("PI_WINDOWS_OWNED_FIXTURE_CHILD_COMPONENT", &scratch.name)
        .env("PI_WINDOWS_OWNED_FIXTURE_CHILD_MODE", mode)
        .env("PI_WINDOWS_OWNED_FIXTURE_CHILD_ID", identity.wire())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("run actual Windows child");
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        if child.try_wait().expect("poll child").is_some() {
            break;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            panic!("Windows fixture child timed out");
        }
        thread::sleep(Duration::from_millis(25));
    }
    let output = child.wait_with_output().expect("collect child evidence");
    assert!(
        output.status.success(),
        "Windows lease child failed: {:?}",
        output.status
    );
    let expected = format!("windows-owned-fixture-child:{mode}:verified");
    assert!(
        String::from_utf8_lossy(&output.stdout).contains(&expected),
        "missing child result"
    );
}

#[test]
#[ignore = "actual Windows runner fixture child; parent invokes exact case"]
fn windows_owned_fixture_lease_child() {
    let (root, parent) = runner_root();
    let component = std::env::var("PI_WINDOWS_OWNED_FIXTURE_CHILD_COMPONENT")
        .expect("generated child component required");
    assert!(fixture_component(&component));
    let d = root.join(component);
    let dir = open_leaf(&d).expect("generated child fixture directory");
    assert!(observe(&dir).unwrap().ordinary(true, 0));
    assert_eq!(
        observe(&dir).unwrap().identity.volume,
        observe(&parent).unwrap().identity.volume
    );
    let file = lease_file(&d.join(LEASE)).expect("open existing fixed lease");
    let observed = observe(&file).unwrap();
    assert!(observed.ordinary(false, 1));
    assert_eq!(
        observed.identity.wire(),
        std::env::var("PI_WINDOWS_OWNED_FIXTURE_CHILD_ID").expect("expected pinned lease id")
    );
    let mode = std::env::var("PI_WINDOWS_OWNED_FIXTURE_CHILD_MODE").expect("child mode required");
    match mode.as_str() {
        "busy" => {
            match try_lock(&file) {
                Ok(_) => panic!("concurrent process unexpectedly acquired exclusive lease"),
                Err(error) => assert_eq!(error.raw_os_error(), Some(ERROR_LOCK_VIOLATION as i32)),
            }
            println!("windows-owned-fixture-child:busy:verified");
        }
        "crash" => {
            let _held = try_lock(&file).expect("child acquires exclusive lease");
            println!("windows-owned-fixture-child:crash:verified");
            io::stdout().flush().unwrap();
            // Real process exit without Rust destructors, while lock is held.
            std::process::exit(0);
        }
        _ => panic!("unrecognized child mode"),
    }
}

#[test]
#[ignore = "requires actual Windows local fixed NTFS CI, explicit opt-in"]
fn windows_owned_fixture_real() {
    let mut scratch = Scratch::new();
    let target = scratch.dir.join(TARGET);
    let copy = scratch.dir.join(COPY);
    let hardlink = scratch.dir.join(HARDLINK);
    let symlink = scratch.dir.join(SYMLINK);
    let mut f = fresh_file(&target).expect("exclusive known target creation");
    f.write_all(CONTENT).unwrap();
    f.sync_all().unwrap();
    assert_eq!(
        fresh_file(&target).unwrap_err().kind(),
        io::ErrorKind::AlreadyExists
    );
    let initial = observe(&f).unwrap();
    assert!(initial.ordinary(false, 1));
    assert_eq!(initial.identity.volume, scratch.identity.volume);
    drop(f);
    fs::copy(&target, &copy).unwrap();
    let first = open_leaf(&target).unwrap();
    let second = open_leaf(&copy).unwrap();
    let first_info = observe(&first).unwrap();
    let second_info = observe(&second).unwrap();
    assert!(first_info.ordinary(false, 1) && second_info.ordinary(false, 1));
    assert_eq!(first_info.identity, initial.identity);
    assert_ne!(
        first_info.identity, second_info.identity,
        "copied file cannot use target ID"
    );
    drop((first, second));
    fs::hard_link(&target, &hardlink).expect("actual NTFS hardlink required");
    let first = open_leaf(&target).unwrap();
    let alias = open_leaf(&hardlink).unwrap();
    let a = observe(&first).unwrap();
    let b = observe(&alias).unwrap();
    assert_eq!(a.identity, b.identity);
    assert_eq!((a.links, b.links), (2, 2));
    assert!(
        !a.ordinary(false, 1) && !b.ordinary(false, 1),
        "hardlinked file must fail single-link policy"
    );
    drop((first, alias));
    fs::remove_file(&hardlink).unwrap();
    let original = open_leaf(&target).unwrap();
    assert!(observe(&original).unwrap().ordinary(false, 1));
    assert_eq!(observe(&original).unwrap().identity, initial.identity);
    // Actual symlink is confined to this generated fixture. Lack of required
    // Windows privilege is a failed gate, not a skipped/passing reparse test.
    std::os::windows::fs::symlink_file(&target, &symlink)
        .expect("actual symlink privilege required for leaf no-follow gate");
    let link = open_leaf(&symlink).expect("open actual reparse leaf without following");
    let link_info = observe(&link).unwrap();
    assert!(link_info.reparse_attribute && link_info.reparse_tag != 0);
    assert!(!link_info.ordinary(false, 1));
    assert_ne!(
        link_info.identity, initial.identity,
        "leaf handle must identify link, not target"
    );
    drop((link, original));
    fs::remove_file(&symlink).unwrap();
    assert_eq!(fs::read(&target).unwrap(), CONTENT);
    // Actual share-delete refusal on ordinary generated file, not a claim
    // that this prevents all metadata or parent namespace changes.
    let pinned = OpenOptions::new()
        .read(true)
        .share_mode(SHARE)
        .open(&target)
        .unwrap();
    let denied = fs::rename(&target, scratch.dir.join(RENAME_ATTEMPT))
        .expect_err("delete sharing must be denied");
    assert!(
        matches!(denied.raw_os_error(), Some(code) if code == ERROR_SHARING_VIOLATION as i32 || code == ERROR_ACCESS_DENIED as i32)
    );
    assert_eq!(observe(&pinned).unwrap().identity, initial.identity);
    assert!(!scratch.dir.join(RENAME_ATTEMPT).exists());
    drop(pinned);
    let ordinary_dir = scratch.dir.join(DIRECTORY);
    fs::create_dir(&ordinary_dir).unwrap();
    let directory = open_leaf(&ordinary_dir).unwrap();
    assert!(observe(&directory).unwrap().ordinary(true, 0));
    drop(directory);

    let lease = scratch.dir.join(LEASE);
    let mut lease_handle = fresh_file(&lease).unwrap();
    lease_handle.write_all(&[0]).unwrap();
    lease_handle.sync_all().unwrap();
    let id = observe(&lease_handle).unwrap().identity;
    let guard = try_lock(&lease_handle).expect("parent lock acquired");
    child(&scratch, "busy", id);
    drop(guard);
    drop(lease_handle);
    child(&scratch, "crash", id);
    // Process termination may release a lock asynchronously. Explicit
    // bounded observation in *this test* only; never steal/delete the file.
    let recovered = lease_file(&lease).unwrap();
    assert_eq!(observe(&recovered).unwrap().identity, id);
    let deadline = Instant::now() + Duration::from_secs(5);
    let lock = loop {
        match try_lock(&recovered) {
            Ok(lock) => break lock,
            Err(error)
                if error.raw_os_error() == Some(ERROR_LOCK_VIOLATION as i32)
                    && Instant::now() < deadline =>
            {
                thread::sleep(Duration::from_millis(25))
            }
            Err(error) => panic!("actual process-exit lease release not observed: {error}"),
        }
    };
    drop(lock);
    drop(recovered);
    assert_eq!(fs::read(&target).unwrap(), CONTENT);
    scratch.clean().expect("generated fixture cleanup");
    assert!(!scratch.dir.exists());
    println!("{MARKER}");
}
