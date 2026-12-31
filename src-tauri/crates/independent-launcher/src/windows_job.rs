//! Private Windows x64 custody foundation. No path/command admission or spawn.
use std::{
    ffi::c_void,
    io, mem,
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    ptr, thread,
    time::{Duration, Instant},
};

type Handle = *mut c_void;
const KILL_ON_JOB_CLOSE: u32 = 0x2000;
const EXTENDED_LIMIT: i32 = 9;
const BASIC_ACCOUNTING: i32 = 1;
const PROCESS_IDS: i32 = 3;
const WAIT_OBJECT_0: u32 = 0;
const WAIT_TIMEOUT: u32 = 258;
const STOP_MS: u32 = 5000;
fn reject(code: &'static str) -> io::Error {
    io::Error::other(code)
}

#[repr(C)]
#[derive(Default)]
struct BasicLimit {
    per_process_time: i64,
    per_job_time: i64,
    flags: u32,
    minimum_working_set: usize,
    maximum_working_set: usize,
    active_process_limit: u32,
    affinity: usize,
    priority_class: u32,
    scheduling_class: u32,
}
#[repr(C)]
#[derive(Default)]
struct IoCounters {
    values: [u64; 6],
}
#[repr(C)]
#[derive(Default)]
struct ExtendedLimit {
    basic: BasicLimit,
    io: IoCounters,
    process_memory: usize,
    job_memory: usize,
    peak_process_memory: usize,
    peak_job_memory: usize,
}
#[repr(C)]
#[derive(Default)]
struct Accounting {
    total_user_time: i64,
    total_kernel_time: i64,
    period_user_time: i64,
    period_kernel_time: i64,
    faults: u32,
    processes: u32,
    active: u32,
    terminated: u32,
}
#[repr(C)]
#[derive(Default)]
struct ProcessIdList {
    assigned: u32,
    reported: u32,
    ids: [usize; 8],
}

// Information class and buffer layout cannot be selected independently.
trait JobInfo: Default {
    const CLASS: i32;
}
impl JobInfo for ExtendedLimit {
    const CLASS: i32 = EXTENDED_LIMIT;
}
impl JobInfo for Accounting {
    const CLASS: i32 = BASIC_ACCOUNTING;
}
impl JobInfo for ProcessIdList {
    const CLASS: i32 = PROCESS_IDS;
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn CreateJobObjectW(attributes: *const c_void, name: *const u16) -> Handle;
    fn SetInformationJobObject(job: Handle, class: i32, data: *const c_void, size: u32) -> i32;
    fn QueryInformationJobObject(
        job: Handle,
        class: i32,
        data: *mut c_void,
        size: u32,
        returned: *mut u32,
    ) -> i32;
    fn AssignProcessToJobObject(job: Handle, process: Handle) -> i32;
    fn IsProcessInJob(process: Handle, job: Handle, result: *mut i32) -> i32;
    fn GetProcessId(process: Handle) -> u32;
    fn ResumeThread(thread: Handle) -> u32;
    fn WaitForSingleObject(handle: Handle, timeout_ms: u32) -> u32;
    fn TerminateProcess(process: Handle, code: u32) -> i32;
    fn TerminateJobObject(job: Handle, code: u32) -> i32;
}
fn raw(value: &OwnedHandle) -> Handle {
    value.as_raw_handle().cast()
}
fn exact_initial_member(list: &ProcessIdList, active: u32, pid: u32) -> bool {
    pid != 0
        && list.assigned == 1
        && list.reported == 1
        && active == 1
        && list.ids[0] == pid as usize
}

// Fields deliberately private. No constructor accepting arbitrary process
// handles. A later verified fixed launch plan may construct this only from
// CreateProcessW(CREATE_SUSPENDED, inherit=FALSE, explicit private env).
struct SuspendedChild {
    process: OwnedHandle,
    thread: OwnedHandle,
    pid: u32,
}
impl SuspendedChild {
    fn direct_stop(&self) -> io::Result<()> {
        let h = raw(&self.process);
        match unsafe { WaitForSingleObject(h, 0) } {
            WAIT_OBJECT_0 => return Ok(()),
            WAIT_TIMEOUT => {}
            _ => return Err(reject("windows-custody-child-wait")),
        }
        if unsafe { TerminateProcess(h, 127) } == 0
            && unsafe { WaitForSingleObject(h, 0) } != WAIT_OBJECT_0
        {
            return Err(reject("windows-custody-child-terminate"));
        }
        if unsafe { WaitForSingleObject(h, STOP_MS) } != WAIT_OBJECT_0 {
            return Err(reject("windows-custody-child-cleanup-unconfirmed"));
        }
        Ok(())
    }
}
impl Drop for SuspendedChild {
    fn drop(&mut self) {
        let _ = self.direct_stop();
    }
}

struct OwnedJob {
    handle: OwnedHandle,
}
impl OwnedJob {
    fn new() -> io::Result<Self> {
        let handle = unsafe { CreateJobObjectW(ptr::null(), ptr::null()) };
        if handle.is_null() {
            return Err(reject("windows-custody-create-job"));
        }
        // SAFETY: successful CreateJobObjectW returns one owned non-inherited handle.
        let job = Self {
            handle: unsafe { OwnedHandle::from_raw_handle(handle.cast()) },
        };
        let limit = ExtendedLimit {
            basic: BasicLimit {
                flags: KILL_ON_JOB_CLOSE,
                ..Default::default()
            },
            ..Default::default()
        };
        if unsafe {
            SetInformationJobObject(
                raw(&job.handle),
                EXTENDED_LIMIT,
                (&limit as *const ExtendedLimit).cast(),
                mem::size_of::<ExtendedLimit>() as u32,
            )
        } == 0
        {
            return Err(reject("windows-custody-set-job"));
        }
        let actual: ExtendedLimit = job.query()?;
        if actual.basic.flags != KILL_ON_JOB_CLOSE || job.active_count()? != 0 {
            return Err(reject("windows-custody-job-limits"));
        }
        Ok(job)
    }
    fn query<T: JobInfo>(&self) -> io::Result<T> {
        let mut value = T::default();
        if unsafe {
            QueryInformationJobObject(
                raw(&self.handle),
                T::CLASS,
                (&mut value as *mut T).cast(),
                mem::size_of::<T>() as u32,
                ptr::null_mut(),
            )
        } == 0
        {
            return Err(reject("windows-custody-query-job"));
        }
        Ok(value)
    }
    fn active_count(&self) -> io::Result<u32> {
        Ok(self.query::<Accounting>()?.active)
    }
    fn initial_member(&self, child: &SuspendedChild) -> io::Result<()> {
        let process = raw(&child.process);
        let mut member = 0;
        if child.pid == 0
            || unsafe { GetProcessId(process) } != child.pid
            || unsafe { WaitForSingleObject(process, 0) } != WAIT_TIMEOUT
            || unsafe { IsProcessInJob(process, raw(&self.handle), &mut member) } == 0
            || member == 0
        {
            return Err(reject("windows-custody-direct-membership"));
        }
        let list: ProcessIdList = self.query()?;
        if !exact_initial_member(&list, self.active_count()?, child.pid) {
            return Err(reject("windows-custody-initial-members"));
        }
        Ok(())
    }
    fn stop_and_confirm(&self, child: &SuspendedChild) -> io::Result<()> {
        // No reopening by PID. Only the private owned Job is termination authority.
        if self.active_count()? != 0 && unsafe { TerminateJobObject(raw(&self.handle), 127) } == 0 {
            return Err(reject("windows-custody-terminate-job"));
        }
        let deadline = Instant::now() + Duration::from_millis(STOP_MS as u64);
        loop {
            let wait = unsafe { WaitForSingleObject(raw(&child.process), 0) };
            if wait == WAIT_OBJECT_0 && self.active_count()? == 0 {
                return Ok(());
            }
            if ![WAIT_OBJECT_0, WAIT_TIMEOUT].contains(&wait) || Instant::now() >= deadline {
                return Err(reject("windows-custody-job-cleanup-unconfirmed"));
            }
            thread::sleep(Duration::from_millis(20));
        }
    }
    fn admit_suspended(self, child: SuspendedChild) -> io::Result<OwnedChild> {
        if unsafe { AssignProcessToJobObject(raw(&self.handle), raw(&child.process)) } == 0 {
            child.direct_stop()?;
            return Err(reject("windows-custody-assign-job"));
        }
        if let Err(e) = self.initial_member(&child) {
            self.stop_and_confirm(&child)?;
            return Err(e);
        }
        // Primary thread must have exactly one suspend count.
        if unsafe { ResumeThread(raw(&child.thread)) } != 1 {
            self.stop_and_confirm(&child)?;
            return Err(reject("windows-custody-resume-thread"));
        }
        Ok(OwnedChild { job: self, child })
    }
}

// Drop closes Job first (kills descendants), then attempts direct process
// termination using its original handle. Only explicit stop confirms cleanup.
struct OwnedChild {
    job: OwnedJob,
    child: SuspendedChild,
}
impl OwnedChild {
    fn stop(self) -> io::Result<()> {
        self.job.stop_and_confirm(&self.child)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn windows_job_abi_and_membership_fail_closed() {
        assert_eq!(mem::size_of::<BasicLimit>(), 64);
        assert_eq!(mem::size_of::<ExtendedLimit>(), 144);
        assert_eq!(mem::size_of::<Accounting>(), 48);
        assert_eq!(mem::size_of::<ProcessIdList>(), 72);
        let mut list = ProcessIdList {
            assigned: 1,
            reported: 1,
            ids: [42, 0, 0, 0, 0, 0, 0, 0],
        };
        assert!(exact_initial_member(&list, 1, 42));
        assert!(!exact_initial_member(&list, 0, 42));
        assert!(!exact_initial_member(&list, 1, 43));
        assert!(!exact_initial_member(&list, 1, 0));
        list.assigned = 2;
        assert!(!exact_initial_member(&list, 1, 42));
        list.assigned = 1;
        list.reported = 2;
        assert!(!exact_initial_member(&list, 1, 42));
    }
    #[test]
    fn private_unnamed_job_actual_limit_and_empty_membership() {
        let job = OwnedJob::new().expect("private unnamed job");
        let limit: ExtendedLimit = job.query().unwrap();
        assert_eq!(limit.basic.flags, KILL_ON_JOB_CLOSE);
        assert_eq!(job.active_count().unwrap(), 0);
        println!("windows-private-job-v1: unnamed kill-on-close job and empty membership verified; no child launched");
    }
}

#[cfg(any(test, feature = "windows-native-workbench-rehearsal"))]
#[allow(dead_code)]
pub(crate) mod spawned_fixture {
    use super::*;
    use std::{
        env,
        ffi::{OsStr, OsString},
        fs::{self, File, OpenOptions},
        io::{Read, Write},
        os::windows::{
            ffi::OsStrExt,
            fs::{MetadataExt, OpenOptionsExt},
        },
        path::{Path, PathBuf},
        sync::atomic::{AtomicU64, Ordering},
    };

    const CHILD_MARKER: &str = "PI_WINDOWS_JOB_CHILD_FIXTURE";
    const READY: &str = "child-ready";
    const READY_TEMP: &str = "child-ready.tmp";
    const READY_BYTES: &[u8] = b"pixh-fixed-job-child-v1\n";
    const ROOT_PREFIX: &str = "pixh-windows-job-custody-";
    const CREATE_SUSPENDED: u32 = 0x00000004;
    const DETACHED_PROCESS: u32 = 0x00000008;
    const CREATE_UNICODE_ENVIRONMENT: u32 = 0x00000400;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x00200000;
    static UNIQUE: AtomicU64 = AtomicU64::new(0);

    #[repr(C)]
    struct StartupInfo {
        cb: u32,
        reserved: *mut u16,
        desktop: *mut u16,
        title: *mut u16,
        x: u32,
        y: u32,
        x_size: u32,
        y_size: u32,
        x_chars: u32,
        y_chars: u32,
        fill: u32,
        flags: u32,
        show_window: u16,
        reserved2_bytes: u16,
        reserved2: *mut u8,
        stdin: Handle,
        stdout: Handle,
        stderr: Handle,
    }
    #[repr(C)]
    struct ProcessInfo {
        process: Handle,
        thread: Handle,
        pid: u32,
        tid: u32,
    }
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
        fn CreateProcessW(
            application: *const u16,
            command_line: *mut u16,
            process_attributes: *const c_void,
            thread_attributes: *const c_void,
            inherit: i32,
            flags: u32,
            environment: *const c_void,
            cwd: *const u16,
            startup: *const StartupInfo,
            process: *mut ProcessInfo,
        ) -> i32;
        fn GetWindowsDirectoryW(buffer: *mut u16, size: u32) -> u32;
        fn GetFileInformationByHandle(file: Handle, info: *mut FileInfo) -> i32;
        fn GetExitCodeProcess(process: Handle, code: *mut u32) -> i32;
        fn CloseHandle(handle: Handle) -> i32;
    }

    fn ordinary_dir(path: &Path) -> io::Result<PathBuf> {
        let st = fs::symlink_metadata(path)?;
        if !st.is_dir() || st.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(reject("windows-custody-fixture-directory"));
        }
        fs::canonicalize(path)
    }

    fn locked_file(path: &Path) -> io::Result<File> {
        let st = fs::symlink_metadata(path)?;
        if !st.is_file() || st.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(reject("windows-custody-fixture-file"));
        }
        // Deny write/delete sharing while holding this original file. No links.
        let f = OpenOptions::new()
            .read(true)
            .share_mode(1)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)?;
        let mut info = FileInfo::default();
        if unsafe { GetFileInformationByHandle(f.as_raw_handle().cast(), &mut info) } == 0
            || info.links != 1
            || info.attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
        {
            return Err(reject("windows-custody-fixture-file-identity"));
        }
        Ok(f)
    }

    fn wide(value: &OsStr) -> io::Result<Vec<u16>> {
        let mut out: Vec<u16> = value.encode_wide().collect();
        if out.is_empty() || out.len() >= 32760 || out.contains(&0) {
            return Err(reject("windows-custody-fixture-wide"));
        }
        out.push(0);
        Ok(out)
    }

    fn windows_directory() -> io::Result<OsString> {
        use std::os::windows::ffi::OsStringExt;
        let mut data = [0_u16; 1024];
        let n = unsafe { GetWindowsDirectoryW(data.as_mut_ptr(), data.len() as u32) } as usize;
        if n == 0 || n >= data.len() {
            return Err(reject("windows-custody-fixture-system-root"));
        }
        Ok(OsString::from_wide(&data[..n]))
    }

    fn explicit_environment(temp: &Path) -> io::Result<Vec<u16>> {
        let system = windows_directory()?;
        // Sorted case-insensitively; no inherited credentials, PATH or Node options.
        let mut block = Vec::new();
        for (key, value) in [
            (CHILD_MARKER, OsStr::new("child")),
            ("RUNNER_TEMP", temp.as_os_str()),
            ("SystemRoot", system.as_os_str()),
        ] {
            block.extend(key.encode_utf16());
            block.push(b'=' as u16);
            block.extend(wide(value)?);
        }
        block.push(0);
        if block.len() > 8192 {
            return Err(reject("windows-custody-fixture-env-bound"));
        }
        Ok(block)
    }

    fn fixed_current_executable() -> io::Result<(PathBuf, File)> {
        let exe = env::current_exe()?;
        let name = exe
            .file_name()
            .and_then(OsStr::to_str)
            .ok_or_else(|| reject("windows-custody-fixture-executable"))?;
        if !(name.starts_with("windows_job_custody-") || name.starts_with("windows_lease_custody-"))
            || !name.ends_with(".exe")
            || !exe.is_absolute()
        {
            return Err(reject("windows-custody-fixture-executable"));
        }
        let canonical = fs::canonicalize(&exe)?;
        if !canonical.is_absolute() {
            return Err(reject("windows-custody-fixture-executable"));
        }
        let hold = locked_file(&exe)?;
        if fs::canonicalize(&exe)? != canonical {
            return Err(reject("windows-custody-fixture-executable-changed"));
        }
        Ok((exe, hold))
    }

    fn create_suspended_fixed_child(
        exe: &Path,
        root: &Path,
        temp: &Path,
    ) -> io::Result<SuspendedChild> {
        // Private call site only, derive the same exact current test binary again.
        if exe != env::current_exe()?.as_path() {
            return Err(reject("windows-custody-fixture-executable"));
        }
        let exe_w = wide(exe.as_os_str())?;
        let cwd = wide(root.as_os_str())?;
        if exe_w.contains(&(b'"' as u16)) {
            return Err(reject("windows-custody-fixture-executable"));
        }
        let mut command = vec![b'"' as u16];
        command.extend_from_slice(&exe_w[..exe_w.len() - 1]);
        command.push(b'"' as u16);
        command.extend(
            " --exact windows_job::spawned_fixture::fixed_custody_child --ignored --nocapture --test-threads=1"
                .encode_utf16(),
        );
        command.push(0);
        let block = explicit_environment(temp)?;
        let mut startup: StartupInfo = unsafe { mem::zeroed() };
        startup.cb = mem::size_of::<StartupInfo>() as u32;
        let mut process: ProcessInfo = unsafe { mem::zeroed() };
        // Avoid a console helper; no breakaway, no inherited handles.
        if unsafe {
            CreateProcessW(
                exe_w.as_ptr(),
                command.as_mut_ptr(),
                ptr::null(),
                ptr::null(),
                0,
                CREATE_SUSPENDED | DETACHED_PROCESS | CREATE_UNICODE_ENVIRONMENT,
                block.as_ptr().cast(),
                cwd.as_ptr(),
                &startup,
                &mut process,
            )
        } == 0
        {
            eprintln!(
                "windows-custody-fixture-create-suspended: os_error={:?}",
                io::Error::last_os_error().raw_os_error()
            );
            return Err(reject("windows-custody-fixture-create-suspended"));
        }
        // Win32 success contract provides both valid process/thread handles.
        if process.process.is_null() || process.thread.is_null() {
            unsafe {
                if !process.process.is_null() {
                    let _ = TerminateProcess(process.process, 127);
                    let _ = WaitForSingleObject(process.process, STOP_MS);
                    CloseHandle(process.process);
                }
                if !process.thread.is_null() {
                    CloseHandle(process.thread);
                }
            }
            return Err(reject("windows-custody-fixture-invalid-handles"));
        }
        let child = SuspendedChild {
            process: unsafe { OwnedHandle::from_raw_handle(process.process.cast()) },
            thread: unsafe { OwnedHandle::from_raw_handle(process.thread.cast()) },
            pid: process.pid,
        };
        if process.pid == 0
            || process.tid == 0
            || unsafe { GetProcessId(raw(&child.process)) } != child.pid
            || unsafe { WaitForSingleObject(raw(&child.process), 0) } != WAIT_TIMEOUT
        {
            child.direct_stop()?;
            return Err(reject("windows-custody-fixture-child-identity"));
        }
        Ok(child)
    }

    const SERVER_SCOPE: &str = "PI_WINDOWS_CANDIDATE_SERVER";
    #[link(name = "bcrypt")]
    unsafe extern "system" {
        fn BCryptGenRandom(algorithm: Handle, buffer: *mut u8, length: u32, flags: u32) -> i32;
    }
    #[link(name = "iphlpapi")]
    unsafe extern "system" {
        fn GetExtendedTcpTable(
            table: *mut c_void,
            size: *mut u32,
            order: i32,
            family: u32,
            class: i32,
            reserved: u32,
        ) -> u32;
    }
    fn random_identity() -> io::Result<String> {
        let mut bytes = [0u8; 32];
        if unsafe { BCryptGenRandom(ptr::null_mut(), bytes.as_mut_ptr(), 32, 2) } != 0 {
            return Err(reject("windows-candidate-random"));
        }
        Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
    }
    fn inspect_listeners(bytes: &[u8], ipv6: bool, port: u16, pid: u32) -> io::Result<usize> {
        if bytes.len() < 4 {
            return Err(reject("windows-candidate-tcp-table"));
        }
        let n = u32::from_le_bytes(bytes[..4].try_into().unwrap()) as usize;
        let stride = if ipv6 { 56 } else { 24 };
        let end = 4usize
            .checked_add(
                n.checked_mul(stride)
                    .ok_or_else(|| reject("windows-candidate-tcp-table"))?,
            )
            .ok_or_else(|| reject("windows-candidate-tcp-table"))?;
        if end > bytes.len() {
            return Err(reject("windows-candidate-tcp-table"));
        }
        let mut found = 0;
        for row in bytes[4..end].chunks_exact(stride) {
            let offset = if ipv6 { 20 } else { 8 };
            let actual = u16::from_be_bytes([row[offset], row[offset + 1]]);
            if actual != port {
                continue;
            }
            let (state, owner) = if ipv6 { (48, 52) } else { (0, 20) };
            if u32::from_le_bytes(row[state..state + 4].try_into().unwrap()) != 2
                || ipv6
                || row[4..8] != [127, 0, 0, 1]
                || u32::from_le_bytes(row[owner..owner + 4].try_into().unwrap()) != pid
            {
                return Err(reject("windows-candidate-foreign-listener"));
            }
            found += 1;
        }
        Ok(found)
    }
    fn listener_count(port: u16, pid: u32) -> io::Result<usize> {
        let mut found = 0;
        for (family, ipv6) in [(2, false), (23, true)] {
            let mut size = 0u32;
            let result =
                unsafe { GetExtendedTcpTable(ptr::null_mut(), &mut size, 0, family, 3, 0) };
            if result != 122 || size < 4 || size > 4 * 1024 * 1024 {
                return Err(reject("windows-candidate-tcp-table"));
            }
            let mut words = vec![0u32; (size as usize + 3) / 4];
            let capacity = words.len() * 4;
            if unsafe { GetExtendedTcpTable(words.as_mut_ptr().cast(), &mut size, 0, family, 3, 0) }
                != 0
                || size as usize > capacity
            {
                return Err(reject("windows-candidate-tcp-table"));
            }
            let bytes =
                unsafe { std::slice::from_raw_parts(words.as_ptr().cast::<u8>(), size as usize) };
            found += inspect_listeners(bytes, ipv6, port, pid)?;
        }
        if found > 1 {
            return Err(reject("windows-candidate-foreign-listener"));
        }
        Ok(found)
    }
    fn parse_identity(bytes: &[u8], instance: &str) -> io::Result<()> {
        if bytes.len() > 8192 || !bytes.ends_with(b"\r\n\r\n") {
            return Err(reject("windows-candidate-identity-framing"));
        }
        let headers = std::str::from_utf8(&bytes[..bytes.len() - 4])
            .map_err(|_| reject("windows-candidate-identity-framing"))?;
        let mut lines = headers.split("\r\n");
        if !lines.next().is_some_and(|line| {
            !line.bytes().any(|b| b.is_ascii_control())
                && (line.starts_with("HTTP/1.1 204 ") || line.starts_with("HTTP/1.0 204 "))
        }) {
            return Err(reject("windows-candidate-identity-status"));
        }
        let mut identity = None;
        for line in lines {
            let (key, value) = line
                .split_once(':')
                .ok_or_else(|| reject("windows-candidate-identity-framing"))?;
            if key.is_empty()
                || !key
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b))
                || value.bytes().any(|b| b.is_ascii_control() && b != b'\t')
            {
                return Err(reject("windows-candidate-identity-framing"));
            }
            if key.eq_ignore_ascii_case("x-pi-desktop-instance") {
                if identity.is_some() {
                    return Err(reject("windows-candidate-identity-duplicate"));
                }
                identity = Some(value.trim_matches([' ', '\t']));
            }
        }
        if identity != Some(instance) {
            return Err(reject("windows-candidate-identity-mismatch"));
        }
        Ok(())
    }
    fn probe_identity(port: u16, instance: &str, deadline: Instant) -> io::Result<bool> {
        use std::net::{Ipv4Addr, SocketAddr, TcpStream};
        let address = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
        let end = deadline.min(Instant::now() + Duration::from_secs(2));
        let remain = || {
            let r = end.saturating_duration_since(Instant::now());
            if r.is_zero() {
                Err(reject("windows-candidate-identity-timeout"))
            } else {
                Ok(r)
            }
        };
        let mut stream = match TcpStream::connect_timeout(&address, remain()?) {
            Ok(s) => s,
            Err(e)
                if matches!(
                    e.kind(),
                    io::ErrorKind::ConnectionRefused | io::ErrorKind::TimedOut
                ) =>
            {
                return Ok(false)
            }
            Err(_) => return Err(reject("windows-candidate-identity-connect")),
        };
        let request = format!(
            "GET /api/desktop/identity HTTP/1.1\r\nHost: {address}\r\nConnection: close\r\n\r\n"
        );
        let mut pending = request.as_bytes();
        while !pending.is_empty() {
            stream.set_write_timeout(Some(remain()?))?;
            let n = stream.write(pending)?;
            if n == 0 {
                return Err(reject("windows-candidate-identity-write"));
            }
            pending = &pending[n..];
        }
        let mut response = Vec::new();
        let mut buf = [0u8; 512];
        loop {
            let limit = (8192usize.saturating_sub(response.len())).min(buf.len());
            if limit == 0 {
                return Err(reject("windows-candidate-identity-framing"));
            }
            stream.set_read_timeout(Some(remain()?))?;
            let n = match stream.read(&mut buf[..limit]) {
                Ok(0) => return Err(reject("windows-candidate-identity-framing")),
                Ok(n) => n,
                Err(e)
                    if response.is_empty()
                        && matches!(
                            e.kind(),
                            io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock
                        ) =>
                {
                    return Ok(false)
                }
                Err(_) => return Err(reject("windows-candidate-identity-read")),
            };
            response.extend_from_slice(&buf[..n]);
            if let Some(i) = response.windows(4).position(|w| w == b"\r\n\r\n") {
                if i + 4 != response.len() {
                    return Err(reject("windows-candidate-identity-framing"));
                }
                break;
            }
        }
        parse_identity(&response, instance)?;
        Ok(true)
    }
    fn app_path(path: &Path) -> io::Result<OsString> {
        let text = path
            .to_str()
            .ok_or_else(|| reject("windows-candidate-env-path"))?;
        let text = text.strip_prefix(r"\\?\").unwrap_or(text);
        let b = text.as_bytes();
        if b.len() < 3 || !b[0].is_ascii_alphabetic() || b[1] != b':' || b[2] != b'\\' {
            return Err(reject("windows-candidate-env-path"));
        }
        Ok(OsString::from(text))
    }
    fn candidate_environment(
        node: &Path,
        guard: &Path,
        profile: &Path,
        port: u16,
        token: &str,
        instance: &str,
    ) -> io::Result<Vec<u16>> {
        let home = profile.join("home");
        let agent = home.join(".pi").join("agent");
        let windows = windows_directory()?;
        let guard = app_path(guard)?;
        let guard = guard
            .to_str()
            .ok_or_else(|| reject("windows-candidate-guard-path"))?
            .replace('\\', "/");
        if guard.contains('"') {
            return Err(reject("windows-candidate-guard-path"));
        }
        let mut env: Vec<(&str, OsString)> = vec![
            ("SystemRoot", windows.clone()),
            ("WINDIR", windows),
            (
                "PATH",
                app_path(
                    node.parent()
                        .ok_or_else(|| reject("windows-candidate-node-path"))?,
                )?,
            ),
            ("HOSTNAME", "127.0.0.1".into()),
            ("PORT", port.to_string().into()),
            ("NODE_ENV", "production".into()),
            ("NEXT_TELEMETRY_DISABLED", "1".into()),
            ("PI_WEB_DESKTOP_BUILD", "1".into()),
            ("PI_WEB_DISABLE_RELAY", "1".into()),
            ("PI_WEB_DISABLE_SCHEDULER", "1".into()),
            ("PI_WEB_DISABLE_KEEPALIVE", "1".into()),
            ("PI_WEB_DISABLE_TEAMS_FALLBACK", "1".into()),
            ("PI_WEB_TELEMETRY", "0".into()),
            ("PI_WEB_DISABLE_TELEMETRY_UPLOAD", "1".into()),
            ("PI_WEB_DISABLE_TUNNEL", "1".into()),
            ("PI_INDEPENDENT_STRICT_LOOPBACK", "1".into()),
            ("PI_OFFLINE", "1".into()),
            ("PI_WEB_PARENT_PID", std::process::id().to_string().into()),
            ("PI_DESKTOP_API_TOKEN", token.into()),
            ("PI_DESKTOP_INSTANCE_ID", instance.into()),
            ("NODE_OPTIONS", format!("--require=\"{guard}\"").into()),
        ];
        for (key, path) in [
            ("PI_INDEPENDENT_DATA_ROOT", profile.to_path_buf()),
            ("PI_AGENT_HOME", home.clone()),
            ("PI_CODING_AGENT_DIR", agent.clone()),
            ("PI_TEAM_DIR", agent.join("teams")),
            ("CARGO_TARGET_DIR", profile.join("cargo-target")),
            ("HOME", home.clone()),
            ("USERPROFILE", home.clone()),
            ("APPDATA", home.join("AppData/Roaming")),
            ("LOCALAPPDATA", home.join("AppData/Local")),
            ("TMP", home.join("tmp")),
            ("TEMP", home.join("tmp")),
            ("TMPDIR", home.join("tmp")),
            ("XDG_CONFIG_HOME", home.join(".config")),
            ("XDG_DATA_HOME", home.join(".local/share")),
            ("XDG_STATE_HOME", home.join(".local/state")),
            ("XDG_CACHE_HOME", home.join(".cache")),
            ("XDG_RUNTIME_DIR", home.join(".runtime")),
        ] {
            env.push((key, app_path(&path)?));
        }
        env.sort_by_key(|(key, _)| key.to_ascii_uppercase());
        let mut block = Vec::new();
        for (key, value) in env {
            block.extend(key.encode_utf16());
            block.push(b'=' as u16);
            block.extend(wide(&value)?);
        }
        block.push(0);
        if block.len() > 32760 {
            return Err(reject("windows-candidate-env-bound"));
        }
        Ok(block)
    }
    fn spawn_candidate_server(
        node: &Path,
        server: &Path,
        block: &[u16],
    ) -> io::Result<SuspendedChild> {
        let exe = wide(node.as_os_str())?;
        let cwd = wide(server.as_os_str())?;
        if exe.contains(&(b'"' as u16)) {
            return Err(reject("windows-candidate-node-path"));
        }
        let mut command = vec![b'"' as u16];
        command.extend_from_slice(&exe[..exe.len() - 1]);
        command.push(b'"' as u16);
        command.extend(" server.js".encode_utf16());
        command.push(0);
        let mut startup: StartupInfo = unsafe { mem::zeroed() };
        startup.cb = mem::size_of::<StartupInfo>() as u32;
        let mut process: ProcessInfo = unsafe { mem::zeroed() };
        if unsafe {
            CreateProcessW(
                exe.as_ptr(),
                command.as_mut_ptr(),
                ptr::null(),
                ptr::null(),
                0,
                CREATE_SUSPENDED | DETACHED_PROCESS | CREATE_UNICODE_ENVIRONMENT,
                block.as_ptr().cast(),
                cwd.as_ptr(),
                &startup,
                &mut process,
            )
        } == 0
        {
            return Err(reject("windows-candidate-create-suspended"));
        }
        if process.process.is_null() || process.thread.is_null() {
            unsafe {
                if !process.process.is_null() {
                    let _ = TerminateProcess(process.process, 127);
                    let _ = WaitForSingleObject(process.process, STOP_MS);
                    CloseHandle(process.process);
                }
                if !process.thread.is_null() {
                    CloseHandle(process.thread);
                }
            }
            return Err(reject("windows-candidate-child-handles"));
        }
        let child = SuspendedChild {
            process: unsafe { OwnedHandle::from_raw_handle(process.process.cast()) },
            thread: unsafe { OwnedHandle::from_raw_handle(process.thread.cast()) },
            pid: process.pid,
        };
        if child.pid == 0
            || process.tid == 0
            || unsafe { GetProcessId(raw(&child.process)) } != child.pid
            || unsafe { WaitForSingleObject(raw(&child.process), 0) } != WAIT_TIMEOUT
        {
            child.direct_stop()?;
            return Err(reject("windows-candidate-child-identity"));
        }
        Ok(child)
    }
    // A live typed owner, not a PID or a transferable process handle. Keep
    // critical source and execution-entry handles until confirmed stop.
    pub(crate) struct LiveCompatibleServer {
        owned: Option<OwnedChild>,
        port: u16,
        instance: String,
        _node: File,
        _guard: File,
        _server_entry: File,
    }
    impl LiveCompatibleServer {
        pub(crate) fn port(&self) -> u16 {
            self.port
        }
        pub(crate) fn verify_live(&self) -> io::Result<()> {
            let owned = self
                .owned
                .as_ref()
                .ok_or_else(|| reject("windows-candidate-server-not-live"))?;
            owned.job.initial_member(&owned.child)?;
            if listener_count(self.port, owned.child.pid)? != 1
                || !probe_identity(
                    self.port,
                    &self.instance,
                    Instant::now() + Duration::from_secs(2),
                )?
            {
                return Err(reject("windows-candidate-listener-lost"));
            }
            Ok(())
        }
        pub(crate) fn try_wait(&mut self) -> io::Result<Option<std::process::ExitStatus>> {
            use std::os::windows::process::ExitStatusExt;
            let Some(owned) = self.owned.as_ref() else {
                return Ok(Some(std::process::ExitStatus::from_raw(127)));
            };
            match unsafe { WaitForSingleObject(raw(&owned.child.process), 0) } {
                WAIT_TIMEOUT => Ok(None),
                WAIT_OBJECT_0 => {
                    let mut code = 0;
                    if unsafe { GetExitCodeProcess(raw(&owned.child.process), &mut code) } == 0 {
                        return Err(reject("windows-candidate-cleanup"));
                    }
                    Ok(Some(std::process::ExitStatus::from_raw(code)))
                }
                _ => Err(reject("windows-candidate-child-wait")),
            }
        }
        pub(crate) fn stop(&mut self) -> io::Result<()> {
            let Some(owned) = self.owned.as_ref() else {
                return Ok(());
            };
            owned.job.stop_and_confirm(&owned.child)?;
            let mut code = 0;
            if unsafe { GetExitCodeProcess(raw(&owned.child.process), &mut code) } == 0
                || code != 127
                || owned.job.active_count()? != 0
            {
                return Err(reject("windows-candidate-cleanup"));
            }
            let deadline = Instant::now() + Duration::from_secs(5);
            while listener_count(self.port, owned.child.pid)? != 0 {
                if Instant::now() >= deadline {
                    return Err(reject("windows-candidate-listener-cleanup"));
                }
                thread::sleep(Duration::from_millis(20));
            }
            // Only confirmed cleanup releases the Job. Failure retains owner.
            self.owned.take();
            Ok(())
        }
    }
    pub(crate) fn start_compatible_candidate_server(
        scratch: &Path,
        token: &str,
        instance: &str,
    ) -> io::Result<LiveCompatibleServer> {
        start_candidate_server(scratch, token, instance, 0)
    }
    #[cfg(feature = "windows-native-workbench-rehearsal")]
    pub(crate) fn start_workbench_candidate_server(
        scratch: &Path,
        token: &str,
        instance: &str,
    ) -> io::Result<LiveCompatibleServer> {
        start_candidate_server(scratch, token, instance, 30142)
    }
    fn start_candidate_server(
        scratch: &Path,
        token: &str,
        instance: &str,
        requested_port: u16,
    ) -> io::Result<LiveCompatibleServer> {
        use std::net::{Ipv4Addr, TcpListener};
        if env::var_os("GITHUB_ACTIONS").as_deref() != Some(OsStr::new("true"))
            || env::var_os("RUNNER_ENVIRONMENT").as_deref() != Some(OsStr::new("github-hosted"))
            || env::var_os(SERVER_SCOPE).as_deref() != Some(OsStr::new("1"))
        {
            return Err(reject("windows-candidate-runtime-scope"));
        }
        let temp = ordinary_dir(Path::new(
            &env::var_os("RUNNER_TEMP").ok_or_else(|| reject("windows-candidate-runtime-scope"))?,
        ))?;
        let base = ordinary_dir(scratch)?;
        let expected = ordinary_dir(Path::new(
            &env::var_os("PI_WINDOWS_ADMISSION_SCRATCH")
                .ok_or_else(|| reject("windows-candidate-runtime-scope"))?,
        ))?;
        if base != expected
            || base.parent() != Some(temp.as_path())
            || !base
                .file_name()
                .and_then(OsStr::to_str)
                .is_some_and(|n| n.starts_with("pixh-windows-private-candidate-"))
        {
            return Err(reject("windows-candidate-runtime-scope"));
        }
        let candidate = ordinary_dir(&base.join("candidate"))?;
        let node = candidate.join("resources/node/node.exe");
        let guard = candidate.join("resources/guard/independent-standalone-network.cjs");
        let server = ordinary_dir(&base.join("candidate-runtime/server"))?;
        let profile = ordinary_dir(
            &base.join("candidate-runtime/profile-home/.pi-agent-independent-development"),
        )?;
        let _node = locked_file(&node)?;
        let _guard = locked_file(&guard)?;
        let _server_entry = locked_file(&server.join("server.js"))?;
        let port = TcpListener::bind((Ipv4Addr::LOCALHOST, requested_port))?;
        let number = port.local_addr()?.port();
        let valid = |s: &str| {
            s.len() == 64
                && s.bytes()
                    .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
        };
        if !valid(token) || !valid(instance) || token == instance {
            return Err(reject("windows-candidate-random"));
        }
        let block = candidate_environment(&node, &guard, &profile, number, token, instance)?;
        let job = OwnedJob::new()?;
        drop(port);
        if listener_count(number, 0)? != 0 {
            return Err(reject("windows-candidate-foreign-listener"));
        }
        let child = spawn_candidate_server(&node, &server, &block)?;
        let owned = job.admit_suspended(child)?;
        let deadline = Instant::now() + Duration::from_secs(120);
        loop {
            if Instant::now() >= deadline {
                return Err(reject("windows-candidate-startup-timeout"));
            }
            owned.job.initial_member(&owned.child)?;
            if listener_count(number, owned.child.pid)? == 1
                && probe_identity(number, instance, deadline)?
            {
                break;
            }
            thread::sleep(Duration::from_millis(100));
        }
        owned.job.initial_member(&owned.child)?;
        if listener_count(number, owned.child.pid)? != 1 {
            return Err(reject("windows-candidate-listener-lost"));
        }
        Ok(LiveCompatibleServer {
            owned: Some(owned),
            port: number,
            instance: instance.to_owned(),
            _node,
            _guard,
            _server_entry,
        })
    }
    pub(crate) fn run_compatible_candidate_server(scratch: &Path) -> io::Result<()> {
        let token = random_identity()?;
        let instance = random_identity()?;
        let mut owner = start_compatible_candidate_server(scratch, &token, &instance)?;
        owner.verify_live()?;
        if owner.try_wait()?.is_some() {
            return Err(reject("windows-candidate-child-exited"));
        }
        owner.stop()?;
        if owner.try_wait()?.is_none() {
            return Err(reject("windows-candidate-cleanup"));
        }
        owner.stop()?;
        Ok(())
    }
    pub(crate) fn native_parent_protocol_self_check() {
        let nonce = "a".repeat(64);
        let reply = format!("HTTP/1.1 204 No Content\r\nx-pi-desktop-instance: {nonce}\r\n\r\n");
        assert!(parse_identity(reply.as_bytes(), &nonce).is_ok());
        assert!(parse_identity(reply.as_bytes(), "wrong").is_err());
        assert!(parse_identity(format!("HTTP/1.1 204 No Content\r\nx-pi-desktop-instance: {nonce}\r\nx-pi-desktop-instance: {nonce}\r\n\r\n").as_bytes(),&nonce).is_err());
        let mut table = [0u8; 28];
        table[..4].copy_from_slice(&1u32.to_le_bytes());
        table[4..8].copy_from_slice(&2u32.to_le_bytes());
        table[8..12].copy_from_slice(&[127, 0, 0, 1]);
        table[12..14].copy_from_slice(&30142u16.to_be_bytes());
        table[24..28].copy_from_slice(&42u32.to_le_bytes());
        assert_eq!(inspect_listeners(&table, false, 30142, 42).unwrap(), 1);
        assert!(inspect_listeners(&table, false, 30142, 43).is_err());
        table[8] = 0;
        assert!(inspect_listeners(&table, false, 30142, 42).is_err());
        let mut table6 = [0u8; 60];
        table6[..4].copy_from_slice(&1u32.to_le_bytes());
        table6[24..26].copy_from_slice(&30142u16.to_be_bytes());
        table6[52..56].copy_from_slice(&2u32.to_le_bytes());
        table6[56..60].copy_from_slice(&42u32.to_le_bytes());
        assert!(inspect_listeners(&table6, true, 30142, 42).is_err());
        assert!(inspect_listeners(&table6[..59], true, 30142, 42).is_err());
    }

    struct Scratch {
        root: PathBuf,
        temp: PathBuf,
        removed: bool,
    }

    impl Scratch {
        fn new() -> io::Result<Self> {
            if env::var_os("GITHUB_ACTIONS").as_deref() != Some(OsStr::new("true"))
                || env::var_os("RUNNER_ENVIRONMENT").as_deref() != Some(OsStr::new("github-hosted"))
                || env::var_os(CHILD_MARKER).as_deref() != Some(OsStr::new("1"))
            {
                return Err(reject("windows-custody-fixture-opt-in"));
            }
            let temp = ordinary_dir(Path::new(
                &env::var_os("RUNNER_TEMP")
                    .ok_or_else(|| reject("windows-custody-fixture-temp"))?,
            ))?;
            let root = temp.join(format!(
                "{ROOT_PREFIX}{}-{}",
                std::process::id(),
                UNIQUE.fetch_add(1, Ordering::Relaxed)
            ));
            // Exclusive owned directory; collision is refusal, never cleanup pre-existing.
            fs::create_dir(&root)?;
            let this = Self {
                root,
                temp,
                removed: false,
            };
            this.validate()?;
            Ok(this)
        }

        fn validate(&self) -> io::Result<()> {
            let canonical = ordinary_dir(&self.root)?;
            if canonical.parent() != Some(self.temp.as_path()) || canonical != self.root {
                return Err(reject("windows-custody-fixture-root"));
            }
            Ok(())
        }

        fn finish(mut self) -> io::Result<()> {
            self.validate()?;
            let entries: Vec<_> = fs::read_dir(&self.root)?.collect::<Result<Vec<_>, _>>()?;
            if entries.len() != 1 || entries[0].file_name() != OsStr::new(READY) {
                return Err(reject("windows-custody-fixture-extra-output"));
            }
            check_ready(&self.root)?;
            fs::remove_file(self.root.join(READY))?;
            fs::remove_dir(&self.root)?;
            self.removed = true;
            Ok(())
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            if !self.removed && self.validate().is_ok() {
                // Best effort only exact marker; never recursively erase unknown output.
                if check_ready(&self.root).is_ok() {
                    let _ = fs::remove_file(self.root.join(READY));
                }
                let _ = fs::remove_dir(&self.root);
            }
        }
    }

    fn check_ready(root: &Path) -> io::Result<()> {
        let mut file = locked_file(&root.join(READY))?;
        let mut bytes = Vec::new();
        Read::by_ref(&mut file)
            .take((READY_BYTES.len() + 1) as u64)
            .read_to_end(&mut bytes)?;
        if bytes != READY_BYTES {
            return Err(reject("windows-custody-fixture-ready-bytes"));
        }
        Ok(())
    }

    #[test]
    #[ignore = "fixed private child mode; parent owns suspended launch and termination"]
    fn fixed_custody_child() {
        let temp = ordinary_dir(Path::new(
            &env::var_os("RUNNER_TEMP").expect("private fixture temp"),
        ))
        .expect("private fixture temp identity");
        let root = ordinary_dir(&env::current_dir().expect("private fixture cwd"))
            .expect("private fixture cwd identity");
        let suffix = root
            .file_name()
            .and_then(OsStr::to_str)
            .and_then(|n| n.strip_prefix(ROOT_PREFIX))
            .expect("fixed fixture directory");
        let parts: Vec<_> = suffix.split('-').collect();
        assert!(
            root.parent() == Some(temp.as_path())
                && parts.len() == 2
                && parts
                    .iter()
                    .all(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
        );
        // Never print unknown key/value or raw paths.
        assert!(env::var_os(CHILD_MARKER).as_deref() == Some(OsStr::new("child")));
        assert!(
            env::var_os("SystemRoot").as_deref()
                == Some(
                    windows_directory()
                        .expect("private windows directory")
                        .as_os_str()
                )
        );
        let mut count = 0;
        for (key, _) in env::vars_os() {
            count += 1;
            assert!(key.to_str().is_some_and(|k| {
                [CHILD_MARKER, "RUNNER_TEMP", "SystemRoot"]
                    .iter()
                    .any(|want| want.eq_ignore_ascii_case(k))
            }));
        }
        assert_eq!(count, 3);
        assert!(fs::read_dir(&root)
            .expect("private fixture root read")
            .next()
            .is_none());
        let mut marker = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(root.join(READY_TEMP))
            .expect("fixed child ready create");
        marker
            .write_all(READY_BYTES)
            .expect("fixed child ready write");
        marker.sync_all().expect("fixed child ready flush");
        drop(marker);
        fs::rename(root.join(READY_TEMP), root.join(READY)).expect("fixed child ready publish");
        // Bounded lifetime even if host cleanup fails. Parent termination is required.
        thread::sleep(Duration::from_secs(30));
        panic!("fixed child was not terminated by its owning job");
    }

    pub(crate) fn run_fixed_child_with_ready(ready: impl FnOnce()) {
        assert_eq!(mem::size_of::<StartupInfo>(), 104);
        assert_eq!(mem::size_of::<ProcessInfo>(), 24);
        assert_eq!(mem::size_of::<FileInfo>(), 52);
        let scratch = Scratch::new().expect("private hosted fixture admission");
        let (exe, hold) = fixed_current_executable().expect("fixed current test executable");
        let job = OwnedJob::new().expect("private unnamed job");
        let child = create_suspended_fixed_child(&exe, &scratch.root, &scratch.temp)
            .expect("fixed suspended child");
        assert!(fs::read_dir(&scratch.root)
            .expect("private empty fixture root")
            .next()
            .is_none());
        assert_eq!(
            unsafe { WaitForSingleObject(raw(&child.process), 0) },
            WAIT_TIMEOUT
        );
        let owned = job
            .admit_suspended(child)
            .expect("private assign and exact initial membership before resume");
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            if scratch
                .root
                .join(READY)
                .try_exists()
                .expect("fixed ready existence")
            {
                check_ready(&scratch.root).expect("fixed child ready bytes");
                break;
            }
            assert_eq!(
                unsafe { WaitForSingleObject(raw(&owned.child.process), 0) },
                WAIT_TIMEOUT
            );
            assert!(Instant::now() < deadline, "fixed child did not reach ready");
            thread::sleep(Duration::from_millis(20));
        }
        owned
            .job
            .initial_member(&owned.child)
            .expect("fixed post-resume exact membership");
        ready();
        owned
            .job
            .initial_member(&owned.child)
            .expect("fixed membership before cleanup");
        owned
            .job
            .stop_and_confirm(&owned.child)
            .expect("whole job and original child cleanup verified");
        let mut code = 0;
        assert_ne!(
            unsafe { GetExitCodeProcess(raw(&owned.child.process), &mut code) },
            0
        );
        assert_eq!(code, 127);
        assert_eq!(owned.job.active_count().unwrap(), 0);
        check_ready(&scratch.root).expect("fixed final ready bytes");
        owned
            .stop()
            .expect("owned stop idempotent while original handle retained");
        drop(hold);
        scratch.finish().expect("exact private fixture cleanup");
    }
    #[test]
    fn actual_fixed_suspended_child_is_owned_resumed_and_stopped() {
        run_fixed_child_with_ready(|| {});
        println!("windows-private-job-v2: fixed suspended child admitted before resume, exact live membership, explicit env, owned termination and clean root verified");
    }
}
