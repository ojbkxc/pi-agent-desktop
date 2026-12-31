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

#[cfg(test)]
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
