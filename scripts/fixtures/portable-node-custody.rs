//! Fixed synthetic native host diagnostic; never shipped in the app.
use std::{
    env,
    io::{BufRead, BufReader, Write},
    net::{Ipv4Addr, SocketAddrV4, TcpStream},
    path::Path,
    process::{Child, Command, Stdio},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

const SCRIPT: &str = r#"
const {spawn}=require('node:child_process');
const http=require('node:http');
const rl=require('node:readline').createInterface({input:process.stdin});
const refuse=()=>process.exit(3);
let state=0, child;
rl.on('line',line=>{
  if(state===0&&line==='start'){
    state=1;
    // Windows detached requests no console, not a breakaway from the enclosing Job.
    child=spawn(process.execPath,['-e','process.stdout.write("descendant-ready\\n");process.stdin.resume();process.stdin.on("end",()=>process.exit(0));setInterval(()=>{},1000)'],{stdio:['pipe','pipe','ignore'],detached:process.platform==='win32',windowsHide:process.platform!=='win32'});
    child.once('error',refuse);
    child.stdout.once('data',data=>{
      if(data.toString()!=='descendant-ready\n') return refuse();
      const server=http.createServer((req,res)=>{
        if(req.method!=='GET'||req.url!=='/synthetic'||req.socket.remoteAddress!=='127.0.0.1')return refuse();
        res.end('pixh-private-custody');
      });
      server.listen(0,'127.0.0.1',()=>{
        const {address,port}=server.address();
        if(address!=='127.0.0.1')return refuse();
        http.get({host:'127.0.0.1',port,path:'/synthetic'},res=>{
          let body='';res.on('data',c=>body+=c);res.on('end',()=>{
            if(res.statusCode!==200||body!=='pixh-private-custody')return refuse();
            state=2;
            console.log('ready '+process.platform+' '+process.arch+' '+process.versions.node+' '+port+' '+child.pid);
          });
        }).on('error',refuse);
      });
    });
  }else if(state===2&&line==='stop-descendant'){
    state=3;
    child.once('exit',()=>{state=4;console.log('descendant-reaped');});
    if(!child.kill())return refuse();
  }else refuse();
});
rl.on('close',refuse);
"#;

#[cfg(unix)]
mod containment {
    use super::*;
    use std::os::unix::process::CommandExt;
    unsafe extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
        fn getpgid(pid: i32) -> i32;
    }
    pub struct Scope(i32);
    impl Scope {
        pub fn configure(cmd: &mut Command) {
            cmd.process_group(0);
        }
        pub fn admit(child: &Child) -> Option<Self> {
            let pid = i32::try_from(child.id()).ok()?;
            (unsafe { getpgid(pid) } == pid).then_some(Self(pid))
        }
        pub fn contains(&self, pid: u32) -> bool {
            i32::try_from(pid).is_ok_and(|p| unsafe { getpgid(p) } == self.0)
        }
        pub fn terminate(&self) -> bool {
            (unsafe { kill(-self.0, 9) }) == 0
        }
        pub fn empty(&self) -> bool {
            // ESRCH is 3 on Linux and macOS. EPERM is not proof of absence.
            (unsafe { kill(-self.0, 0) }) == -1
                && std::io::Error::last_os_error().raw_os_error() == Some(3)
        }
    }
    impl Drop for Scope {
        fn drop(&mut self) {
            if !self.empty() {
                let _ = self.terminate();
            }
        }
    }
}

#[cfg(any(windows, test))]
fn exact_process_members(
    assigned: u32,
    reported: u32,
    active: u32,
    ids: &[usize],
    expected: &[u32],
) -> bool {
    let Ok(count) = usize::try_from(reported) else {
        return false;
    };
    if usize::try_from(assigned).ok() != Some(expected.len())
        || count != expected.len()
        || usize::try_from(active).ok() != Some(expected.len())
        || count > ids.len()
    {
        return false;
    }
    let mut actual = ids[..count].to_vec();
    actual.sort_unstable();
    let mut wanted: Vec<usize> = expected.iter().map(|pid| *pid as usize).collect();
    wanted.sort_unstable();
    !wanted.contains(&0) && !wanted.windows(2).any(|pair| pair[0] == pair[1]) && actual == wanted
}
#[cfg(any(windows, test))]
fn extra_image_role(
    image: Option<&str>,
    parent: Option<&str>,
    system: Option<&str>,
) -> &'static str {
    let Some(image) = image else {
        return "unreadable";
    };
    if parent.is_some_and(|p| p.eq_ignore_ascii_case(image)) {
        return "same-node";
    }
    if let Some(system) = system {
        if format!("{system}\\conhost.exe").eq_ignore_ascii_case(image) {
            return "system-conhost";
        }
        if format!("{system}\\OpenConsole.exe").eq_ignore_ascii_case(image) {
            return "system-openconsole";
        }
    }
    "other"
}
#[cfg(any(windows, test))]
fn standalone_cpu_bucket(start: Option<u64>, end: Option<u64>) -> &'static str {
    match start
        .zip(end)
        .and_then(|(start, end)| end.checked_sub(start))
    {
        Some(ticks) if ticks < 1_000_000 => "under-100ms",
        Some(ticks) if ticks < 50_000_000 => "under-5s",
        Some(ticks) if ticks < 300_000_000 => "under-30s",
        Some(_) => "at-least-30s",
        None => "unavailable",
    }
}
#[cfg(test)]
mod membership_tests {
    use super::{exact_process_members, extra_image_role, standalone_cpu_bucket};
    #[test]
    fn standalone_cpu_buckets_are_bounded() {
        for (end, expected) in [
            (999_999, "under-100ms"),
            (1_000_000, "under-5s"),
            (49_999_999, "under-5s"),
            (50_000_000, "under-30s"),
            (299_999_999, "under-30s"),
            (300_000_000, "at-least-30s"),
            (u64::MAX, "at-least-30s"),
        ] {
            assert_eq!(standalone_cpu_bucket(Some(0), Some(end)), expected);
        }
        assert_eq!(standalone_cpu_bucket(Some(2), Some(1)), "unavailable");
        assert_eq!(standalone_cpu_bucket(None, Some(1)), "unavailable");
    }
    #[test]
    fn exact_kernel_membership_requires_complete_list_and_accounting() {
        assert!(exact_process_members(2, 2, 2, &[22, 11, 0], &[11, 22]));
        assert!(exact_process_members(1, 1, 1, &[11, 0], &[11]));
        assert!(exact_process_members(0, 0, 0, &[0, 0], &[]));
        for (assigned, reported, active, ids, expected) in [
            (2, 1, 2, vec![11, 22], vec![11, 22]),
            (2, 2, 1, vec![11, 22], vec![11, 22]),
            (2, 2, 2, vec![11, 99], vec![11, 22]),
            (2, 2, 2, vec![11, 11], vec![11, 22]),
            (3, 2, 2, vec![11, 22], vec![11, 22]),
            (3, 3, 3, vec![11, 22, 33], vec![11, 22]),
            (2, 2, 2, vec![11], vec![11, 22]),
            (2, 2, 2, vec![11, 11], vec![11, 11]),
        ] {
            assert!(!exact_process_members(
                assigned, reported, active, &ids, &expected
            ));
        }
    }
    #[test]
    fn extra_process_diagnostics_are_fixed_categories_not_basename_admission() {
        assert_eq!(
            extra_image_role(
                Some(r"C:\Windows\System32\conhost.exe"),
                None,
                Some(r"C:\WINDOWS\System32")
            ),
            "system-conhost"
        );
        assert_eq!(
            extra_image_role(
                Some(r"C:\Windows\System32\OpenConsole.exe"),
                None,
                Some(r"C:\WINDOWS\System32")
            ),
            "system-openconsole"
        );
        assert_eq!(
            extra_image_role(
                Some(r"C:\unrelated\conhost.exe"),
                None,
                Some(r"C:\WINDOWS\System32")
            ),
            "other"
        );
        assert_eq!(
            extra_image_role(Some(r"C:\node.exe"), Some(r"c:\NODE.EXE"), None),
            "same-node"
        );
        assert_eq!(extra_image_role(None, None, None), "unreadable");
    }
}

#[cfg(windows)]
mod containment {
    use super::*;
    use std::{
        ffi::c_void,
        mem,
        os::windows::{ffi::OsStrExt, io::AsRawHandle, process::CommandExt},
        ptr,
    };
    type Handle = *mut c_void;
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
    // Microsoft JOBOBJECT_BASIC_PROCESS_ID_LIST, JobObjectBasicProcessIdList
    // includes nested child jobs. The fixture bounds its exact expected tree.
    #[repr(C)]
    #[derive(Default)]
    struct ProcessIdList {
        assigned: u32,
        reported: u32,
        ids: [usize; 8],
    }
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
    #[derive(Default)]
    struct FileTime {
        low: u32,
        high: u32,
    }
    #[repr(C)]
    struct ProcessInfo {
        process: Handle,
        thread: Handle,
        pid: u32,
        tid: u32,
    }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn CreateJobObjectW(attributes: *const c_void, name: *const u16) -> Handle;
        fn SetInformationJobObject(job: Handle, class: i32, data: *const c_void, size: u32) -> i32;
        fn AssignProcessToJobObject(job: Handle, process: Handle) -> i32;
        fn QueryInformationJobObject(
            job: Handle,
            class: i32,
            data: *mut c_void,
            size: u32,
            returned: *mut u32,
        ) -> i32;
        fn TerminateJobObject(job: Handle, exit_code: u32) -> i32;
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> Handle;
        fn IsProcessInJob(process: Handle, job: Handle, result: *mut i32) -> i32;
        fn CloseHandle(handle: Handle) -> i32;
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
        fn ResumeThread(thread: Handle) -> u32;
        fn WaitForSingleObject(handle: Handle, timeout_ms: u32) -> u32;
        fn GetExitCodeProcess(process: Handle, code: *mut u32) -> i32;
        fn GetProcessTimes(
            process: Handle,
            creation: *mut FileTime,
            exit: *mut FileTime,
            kernel: *mut FileTime,
            user: *mut FileTime,
        ) -> i32;
        fn GetProcessId(process: Handle) -> u32;
        fn TerminateProcess(process: Handle, code: u32) -> i32;
        fn QueryFullProcessImageNameW(
            process: Handle,
            flags: u32,
            name: *mut u16,
            length: *mut u32,
        ) -> i32;
        fn GetSystemDirectoryW(buffer: *mut u16, size: u32) -> u32;
    }
    fn api_error(label: &str) {
        let code = std::io::Error::last_os_error().raw_os_error().unwrap_or(0);
        eprintln!("PIXH_CUSTODY_WIN32 {label} {code}");
    }
    // Exact owned server handle; expose only a bounded aggregate CPU bucket.
    fn process_cpu_ticks(handle: Handle) -> Option<u64> {
        let (mut creation, mut exit, mut kernel, mut user) = (
            FileTime::default(),
            FileTime::default(),
            FileTime::default(),
            FileTime::default(),
        );
        if unsafe { GetProcessTimes(handle, &mut creation, &mut exit, &mut kernel, &mut user) } == 0
        {
            return None;
        }
        let ticks = |t: FileTime| (u64::from(t.high) << 32) | u64::from(t.low);
        ticks(kernel).checked_add(ticks(user))
    }
    // Query only an already-observed member of this private owned Job, with
    // a live matching process handle. Never emit raw process identifiers.
    fn live_process_image(job: Handle, pid: u32) -> Option<String> {
        if pid == 0 {
            return None;
        }
        let handle = unsafe { OpenProcess(0x00101000, 0, pid) };
        if handle.is_null() {
            return None;
        }
        let mut buffer = vec![0u16; 32768];
        let mut length = buffer.len() as u32;
        let mut member = 0;
        let valid = unsafe {
            GetProcessId(handle) == pid
                && WaitForSingleObject(handle, 0) == 258
                && IsProcessInJob(handle, job, &mut member) != 0
                && member != 0
                && QueryFullProcessImageNameW(handle, 0, buffer.as_mut_ptr(), &mut length) != 0
                && WaitForSingleObject(handle, 0) == 258
        };
        unsafe {
            CloseHandle(handle);
        }
        if !valid || length == 0 || length as usize >= buffer.len() {
            return None;
        }
        String::from_utf16(&buffer[..length as usize]).ok()
    }
    fn diagnostic_system_directory() -> Option<String> {
        let mut buffer = vec![0u16; 32768];
        let length =
            unsafe { GetSystemDirectoryW(buffer.as_mut_ptr(), buffer.len() as u32) } as usize;
        if length == 0 || length >= buffer.len() {
            return None;
        }
        String::from_utf16(&buffer[..length]).ok()
    }
    pub struct DescendantWitness(Handle);
    impl Drop for DescendantWitness {
        fn drop(&mut self) {
            unsafe { CloseHandle(self.0) };
        }
    }
    impl DescendantWitness {
        pub fn alive(&self) -> bool {
            (unsafe { WaitForSingleObject(self.0, 0) }) == 258
        }
        pub fn reaped(&self) -> bool {
            // Retain the original process object across Node's exit receipt.
            // PID reuse or post-exit Job membership cannot masquerade as a
            // running process; a signaled process handle proves termination.
            (unsafe { WaitForSingleObject(self.0, 5000) }) == 0
        }
    }
    pub struct Scope(Handle);
    impl Scope {
        pub fn configure(cmd: &mut Command) {
            // DETACHED_PROCESS avoids an attached hidden console. It does
            // not request CREATE_BREAKAWAY_FROM_JOB; exact Job membership
            // and retained live/reaped handles remain mandatory.
            cmd.creation_flags(0x00000008);
        }
        pub fn admit(child: &Child) -> Option<Self> {
            Self::admit_handle(child.as_raw_handle().cast())
        }
        fn admit_handle(process: Handle) -> Option<Self> {
            let job = unsafe { CreateJobObjectW(ptr::null(), ptr::null()) };
            if job.is_null() {
                api_error("create-job");
                return None;
            }
            let scope = Self(job);
            let limit = ExtendedLimit {
                basic: BasicLimit {
                    flags: 0x2000,
                    ..Default::default()
                },
                ..Default::default()
            }; // KILL_ON_JOB_CLOSE, no breakaway flags
            if unsafe {
                SetInformationJobObject(
                    job,
                    9,
                    (&limit as *const ExtendedLimit).cast(),
                    mem::size_of::<ExtendedLimit>() as u32,
                )
            } == 0
            {
                api_error("set-job-limit");
                return None;
            }
            if unsafe { AssignProcessToJobObject(job, process) } == 0 {
                api_error("assign-job");
                return None;
            }
            Some(scope)
        }
        pub fn contains(&self, pid: u32) -> bool {
            let process = unsafe { OpenProcess(0x1000, 0, pid) }; // PROCESS_QUERY_LIMITED_INFORMATION
            if process.is_null() {
                api_error("open-process");
                return false;
            }
            let mut in_job = 0;
            let result = unsafe { IsProcessInJob(process, self.0, &mut in_job) };
            if result == 0 {
                api_error("process-membership");
            }
            let ok = result != 0 && in_job != 0;
            unsafe { CloseHandle(process) };
            ok
        }
        pub fn witness(&self, pid: u32) -> Option<DescendantWitness> {
            const QUERY_AND_SYNCHRONIZE: u32 = 0x00101000;
            let handle = unsafe { OpenProcess(QUERY_AND_SYNCHRONIZE, 0, pid) };
            if handle.is_null() {
                api_error("open-descendant");
                return None;
            }
            let witness = DescendantWitness(handle);
            // Match the original live process object; actual membership is
            // independently established by the complete nested Job PID list.
            if unsafe { GetProcessId(handle) } != pid || !witness.alive() {
                return None;
            }
            Some(witness)
        }
        pub fn exact_members(&self, expected: &[u32]) -> bool {
            let deadline = Instant::now() + Duration::from_secs(2);
            loop {
                let mut list = ProcessIdList::default();
                if unsafe {
                    QueryInformationJobObject(
                        self.0,
                        3,
                        (&mut list as *mut ProcessIdList).cast(),
                        mem::size_of::<ProcessIdList>() as u32,
                        ptr::null_mut(),
                    )
                } == 0
                {
                    api_error("query-member-list");
                    return false;
                }
                let Some(active) = self.active_count() else {
                    return false;
                };
                if exact_process_members(list.assigned, list.reported, active, &list.ids, expected)
                {
                    return true;
                }
                if Instant::now() >= deadline {
                    // No actual process IDs, paths or runtime text leave the
                    // fixture. Counts and membership boolean are sufficient.
                    let bounded = (list.reported as usize).min(list.ids.len());
                    let expected_present = expected
                        .iter()
                        .all(|pid| list.ids[..bounded].contains(&(*pid as usize)));
                    eprintln!(
                        "PIXH_CUSTODY_MEMBERS {} {} {} {} {}",
                        expected.len(),
                        list.assigned,
                        list.reported,
                        active,
                        u8::from(expected_present)
                    );
                    // Diagnostic only: every extra remains a hard refusal.
                    if list.reported as usize == bounded
                        && list.assigned == list.reported
                        && active == list.reported
                    {
                        let parent = expected
                            .first()
                            .and_then(|pid| live_process_image(self.0, *pid));
                        let system = diagnostic_system_directory();
                        let mut seen = Vec::new();
                        for raw in &list.ids[..bounded] {
                            if seen.len() >= 8 {
                                break;
                            }
                            let Ok(pid) = u32::try_from(*raw) else {
                                continue;
                            };
                            if pid == 0 || expected.contains(&pid) || seen.contains(&pid) {
                                continue;
                            }
                            seen.push(pid);
                            let image = live_process_image(self.0, pid);
                            eprintln!(
                                "PIXH_CUSTODY_EXTRA {}",
                                extra_image_role(
                                    image.as_deref(),
                                    parent.as_deref(),
                                    system.as_deref()
                                )
                            );
                        }
                    }
                    return false;
                }
                thread::sleep(Duration::from_millis(50));
            }
        }
        pub fn active_count(&self) -> Option<u32> {
            let mut info = Accounting::default();
            if unsafe {
                QueryInformationJobObject(
                    self.0,
                    1,
                    (&mut info as *mut Accounting).cast(),
                    mem::size_of::<Accounting>() as u32,
                    ptr::null_mut(),
                )
            } == 0
            {
                api_error("query-job");
                return None;
            }
            Some(info.active)
        }
        pub fn terminate(&self) -> bool {
            if unsafe { TerminateJobObject(self.0, 127) } == 0 {
                api_error("terminate-job");
                return false;
            }
            true
        }
        pub fn empty(&self) -> bool {
            let mut info = Accounting::default();
            (unsafe {
                QueryInformationJobObject(
                    self.0,
                    1,
                    (&mut info as *mut Accounting).cast(),
                    mem::size_of::<Accounting>() as u32,
                    ptr::null_mut(),
                )
            }) != 0
                && info.active == 0
        }
    }
    impl Drop for Scope {
        fn drop(&mut self) {
            unsafe { CloseHandle(self.0) };
        }
    }

    struct ProcessGuard(ProcessInfo);
    impl Drop for ProcessGuard {
        fn drop(&mut self) {
            // Only the handles returned by our single CreateProcessW call.
            unsafe {
                if WaitForSingleObject(self.0.process, 0) != 0 {
                    let _ = TerminateProcess(self.0.process, 127);
                    let _ = WaitForSingleObject(self.0.process, 5000);
                }
                CloseHandle(self.0.thread);
                CloseHandle(self.0.process);
            }
        }
    }
    fn suspended(
        executable: &Path,
        cwd: &Path,
        fixed_server: bool,
    ) -> Option<(ProcessGuard, Scope)> {
        suspended_with_initial_members(executable, cwd, fixed_server, false)
    }
    fn suspended_with_initial_members(
        executable: &Path,
        cwd: &Path,
        fixed_server: bool,
        require_exact_initial: bool,
    ) -> Option<(ProcessGuard, Scope)> {
        let wide =
            |path: &Path| -> Vec<u16> { path.as_os_str().encode_wide().chain(Some(0)).collect() };
        let executable_wide = wide(executable);
        let cwd_wide = wide(cwd);
        let mut command_line: Vec<u16> = std::iter::once(34)
            .chain(executable.as_os_str().encode_wide())
            .chain([34])
            .collect();
        if fixed_server {
            command_line.extend(" server.js".encode_utf16());
        }
        command_line.push(0);
        let mut startup: StartupInfo = unsafe { mem::zeroed() };
        startup.cb = mem::size_of::<StartupInfo>() as u32;
        let mut process: ProcessInfo = unsafe { mem::zeroed() };
        // No inherited handles, no shell and no arguments. Inherit only the
        // runner's explicitly constructed fixture environment. The primary
        // thread cannot execute the app/launch WebView before job admission.
        let creation_flags = if fixed_server {
            0x00000004 | 0x08000000
        } else {
            0x00000004
        };
        if unsafe {
            CreateProcessW(
                executable_wide.as_ptr(),
                command_line.as_mut_ptr(),
                ptr::null(),
                ptr::null(),
                0,
                creation_flags,
                ptr::null(),
                cwd_wide.as_ptr(),
                &startup,
                &mut process,
            )
        } == 0
        {
            if fixed_server {
                api_error("standalone-create-process");
            }
            return None;
        }
        let process = ProcessGuard(process);
        let scope = Scope::admit_handle(process.0.process)?;
        if !scope.contains(process.0.pid) {
            return None;
        }
        if require_exact_initial {
            let mut member = 0;
            if unsafe { IsProcessInJob(process.0.process, scope.0, &mut member) } == 0
                || member == 0
                || !scope.exact_members(&[process.0.pid])
            {
                return None;
            }
        }
        let resumed = unsafe { ResumeThread(process.0.thread) };
        if resumed != 1 {
            if fixed_server && resumed == u32::MAX {
                api_error("standalone-resume");
            }
            return None;
        }
        Some((process, scope))
    }
    pub fn launch_webview(executable: &Path, cwd: &Path) -> Option<()> {
        let (process, scope) = suspended(executable, cwd, false)?;
        if unsafe { WaitForSingleObject(process.0.process, 100_000) } != 0 {
            return None;
        }
        let mut exit = u32::MAX;
        if unsafe { GetExitCodeProcess(process.0.process, &mut exit) } == 0 || exit != 0 {
            return None;
        }
        let deadline = Instant::now() + Duration::from_secs(15);
        while !scope.empty() {
            if Instant::now() >= deadline {
                return None;
            }
            thread::sleep(Duration::from_millis(100));
        }
        println!("PIXH_NATIVE_WEBVIEW_CUSTODY_VERIFIED");
        Some(())
    }
    pub fn launch_workbench_refusal(executable: &Path, cwd: &Path) -> Option<()> {
        let (process, scope) = suspended_with_initial_members(executable, cwd, false, true)?;
        if unsafe { WaitForSingleObject(process.0.process, 10_000) } != 0 {
            return None;
        }
        let mut exit = u32::MAX;
        if unsafe { GetExitCodeProcess(process.0.process, &mut exit) } == 0
            || exit != 2
            || !scope.empty()
        {
            return None;
        }
        println!("PIXH_NATIVE_WORKBENCH_EARLY_REFUSAL_VERIFIED");
        Some(())
    }
    pub fn launch_workbench(executable: &Path, cwd: &Path) -> Option<()> {
        // Existing real WebView outer Job mechanism. App's inner Job has its own
        // exact Node membership; the outer Job contains actual WebView helpers too.
        let (process, scope) = suspended_with_initial_members(executable, cwd, false, true)?;
        if unsafe { WaitForSingleObject(process.0.process, 240_000) } != 0 {
            return None;
        }
        let mut exit = u32::MAX;
        if unsafe { GetExitCodeProcess(process.0.process, &mut exit) } == 0 || exit != 0 {
            return None;
        }
        let deadline = Instant::now() + Duration::from_secs(15);
        while !scope.empty() {
            if Instant::now() >= deadline {
                return None;
            }
            thread::sleep(Duration::from_millis(100));
        }
        println!("PIXH_NATIVE_WORKBENCH_OUTER_CUSTODY_VERIFIED");
        Some(())
    }
    pub fn launch_server(executable: &Path, cwd: &Path, stage: &mut &'static str) -> Option<()> {
        *stage = "suspended-start";
        let (process, scope) = suspended(executable, cwd, true)?;
        let cpu_start = process_cpu_ticks(process.0.process);
        // No network or arbitrary command selection in the supervisor. The
        // parent's one fixed stop message is accepted only while the exact
        // admitted server remains alive. A closed pipe is failure, not proof.
        let (tx, rx) = mpsc::channel();
        thread::spawn(move || {
            let mut response = String::new();
            let ok =
                std::io::stdin().lock().read_line(&mut response).is_ok() && response == "stop\n";
            let _ = tx.send(ok);
        });
        let deadline = Instant::now() + Duration::from_secs(120);
        loop {
            let wait = unsafe { WaitForSingleObject(process.0.process, 0) };
            if wait == 0 {
                *stage = "child-exited";
                let mut code = 0;
                if unsafe { GetExitCodeProcess(process.0.process, &mut code) } != 0 {
                    eprintln!("PIXH_STANDALONE_EXIT {code}");
                } else {
                    api_error("standalone-child-exit-code");
                }
                return None;
            }
            if wait != 258 {
                *stage = "wait-failed";
                if wait == u32::MAX {
                    api_error("standalone-wait");
                }
                return None;
            }
            if Instant::now() >= deadline {
                *stage = "stop-deadline";
                eprintln!(
                    "PIXH_STANDALONE_CPU {}",
                    super::standalone_cpu_bucket(cpu_start, process_cpu_ticks(process.0.process))
                );
                return None;
            }
            match rx.recv_timeout(Duration::from_millis(100)) {
                Ok(true) => break,
                Ok(false) | Err(mpsc::RecvTimeoutError::Disconnected) => {
                    *stage = "stop-message-refused";
                    return None;
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {}
            }
        }
        *stage = "terminate";
        if !scope.terminate() {
            return None;
        }
        *stage = "reap";
        if unsafe { WaitForSingleObject(process.0.process, 10_000) } != 0 {
            return None;
        }
        *stage = "empty";
        let deadline = Instant::now() + Duration::from_secs(10);
        while !scope.empty() {
            if Instant::now() >= deadline {
                return None;
            }
            thread::sleep(Duration::from_millis(100));
        }
        println!("PIXH_NATIVE_STANDALONE_CUSTODY_VERIFIED");
        Some(())
    }
}

struct ChildGuard(Child);
impl Drop for ChildGuard {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn run(stage: &mut &'static str) -> Option<()> {
    if env::var("PIXH_NATIVE_CUSTODY_FIXTURE").ok().as_deref() != Some("1") {
        return None;
    }
    let args: Vec<_> = env::args_os().skip(1).collect();
    if args.len() != 4 || args[0] != "--synthetic-custody" {
        return None;
    }
    *stage = "scope-path";
    let root = Path::new(&args[1]).canonicalize().ok()?;
    let node = Path::new(&args[2]).canonicalize().ok()?;
    let version = args[3].to_str()?;
    if !root
        .file_name()?
        .to_str()?
        .starts_with("pixh-runtime-custody-")
        || env::current_dir().ok()?.canonicalize().ok()? != root
        || !node.starts_with(root.parent()?.join("extracted"))
        || !node.is_file()
        || version.len() > 20
        || !version.bytes().all(|b| b.is_ascii_digit() || b == b'.')
    {
        return None;
    }
    *stage = "spawn-child";
    let mut command = Command::new(&node);
    command
        .args(["-e", SCRIPT])
        .env_clear()
        .current_dir(&root)
        .env("HOME", &root)
        .env("USERPROFILE", &root)
        .env("TEMP", &root)
        .env("TMP", &root)
        .env("PATH", node.parent()?)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    command.env("SystemRoot", env::var_os("SystemRoot")?);
    containment::Scope::configure(&mut command);
    let mut child = ChildGuard(
        command
            .spawn()
            .map_err(|error| {
                #[cfg(windows)]
                eprintln!(
                    "PIXH_CUSTODY_WIN32 spawn-child {}",
                    error.raw_os_error().unwrap_or(0)
                );
                error
            })
            .ok()?,
    );
    *stage = "job-admission";
    let scope = containment::Scope::admit(&child.0)?;
    *stage = "initial-parent-membership";
    #[cfg(windows)]
    if !scope.exact_members(&[child.0.id()]) || child.0.try_wait().ok()?.is_some() {
        return None;
    }
    *stage = "ready-pipes";
    let mut stdin = child.0.stdin.take()?;
    let stdout = child.0.stdout.take()?;
    let (sender, receiver) = mpsc::channel();
    let reader = thread::spawn(move || {
        for line in BufReader::new(stdout).lines() {
            let Ok(line) = line else { break };
            if line.len() > 256 || sender.send(line).is_err() {
                break;
            }
        }
    });
    // No descendant can be created before native containment admission.
    stdin.write_all(b"start\n").ok()?;
    stdin.flush().ok()?;
    *stage = "ready-timeout";
    let ready = receiver.recv_timeout(Duration::from_secs(15)).ok()?;
    *stage = "ready-shape";
    let fields: Vec<_> = ready.split_ascii_whitespace().collect();
    let platform = if cfg!(windows) {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    };
    if fields.len() != 6 || fields[..4] != ["ready", platform, "x64", version] {
        return None;
    }
    let port: u16 = fields[4].parse().ok()?;
    let descendant: u32 = fields[5].parse().ok()?;
    *stage = "descendant-identity";
    if port == 0 || descendant == 0 || descendant == child.0.id() {
        return None;
    }
    *stage = "descendant-membership";
    #[cfg(unix)]
    if !scope.contains(child.0.id()) || !scope.contains(descendant) {
        return None;
    }
    #[cfg(windows)]
    {
        // The exact nested member list is authoritative; Node22.19/libuv's
        // own nested Job may affect per-process membership observations.
        if !scope.exact_members(&[child.0.id(), descendant]) {
            return None;
        }
    }
    *stage = "descendant-witness";
    #[cfg(windows)]
    let witness = scope.witness(descendant)?;
    #[cfg(windows)]
    if !scope.exact_members(&[child.0.id(), descendant])
        || !witness.alive()
        || child.0.try_wait().ok()?.is_some()
    {
        return None;
    }
    *stage = "loopback-listener";
    let addr = SocketAddrV4::new(Ipv4Addr::LOCALHOST, port).into();
    // Verify the actual child listener from the native host too.
    drop(TcpStream::connect_timeout(&addr, Duration::from_secs(2)).ok()?);
    *stage = "descendant-stop";
    stdin.write_all(b"stop-descendant\n").ok()?;
    stdin.flush().ok()?;
    if receiver.recv_timeout(Duration::from_secs(10)).ok()? != "descendant-reaped" {
        return None;
    }
    *stage = "descendant-reaped";
    #[cfg(unix)]
    if scope.contains(descendant) {
        return None;
    }
    #[cfg(windows)]
    {
        if !witness.reaped() {
            return None;
        }
        // The original handle has proved its process terminated; release it
        // before requiring the kernel membership list to converge.
        drop(witness);
        if !scope.exact_members(&[child.0.id()]) {
            return None;
        }
    }
    *stage = "terminate-parent";
    if child.0.try_wait().ok()?.is_some() || !scope.terminate() {
        return None;
    }
    *stage = "reap-parent";
    let deadline = Instant::now() + Duration::from_secs(10);
    let status = loop {
        if let Some(status) = child.0.try_wait().ok()? {
            break status;
        }
        if Instant::now() >= deadline {
            return None;
        }
        thread::sleep(Duration::from_millis(50));
    };
    if status.success() {
        return None;
    }
    *stage = "empty-containment";
    while !scope.empty() {
        if Instant::now() >= deadline {
            return None;
        }
        thread::sleep(Duration::from_millis(50));
    }
    #[cfg(windows)]
    if !scope.exact_members(&[]) {
        return None;
    }
    *stage = "listener-closed";
    if TcpStream::connect_timeout(&addr, Duration::from_secs(2)).is_ok() {
        return None;
    }
    drop(stdin);
    reader.join().ok()?;
    println!("PIXH_NATIVE_CUSTODY_VERIFIED");
    Some(())
}

#[cfg(windows)]
fn webview_run() -> Option<()> {
    if env::var("PIXH_NATIVE_CUSTODY_FIXTURE").ok().as_deref() != Some("1")
        || env::var("PI_INDEPENDENT_WINDOWS_WEBVIEW_REHEARSAL")
            .ok()
            .as_deref()
            != Some("1")
    {
        return None;
    }
    let args: Vec<_> = env::args_os().skip(1).collect();
    if args.len() != 3 || args[0] != "--synthetic-native-webview" {
        return None;
    }
    let scratch = Path::new(&args[1]).canonicalize().ok()?;
    let app = Path::new(&args[2]).canonicalize().ok()?;
    let root = Path::new(&env::var_os("PI_INDEPENDENT_DATA_ROOT")?)
        .canonicalize()
        .ok()?;
    if !scratch
        .file_name()?
        .to_str()?
        .starts_with("pixh-runtime-custody-")
        || env::current_dir().ok()?.canonicalize().ok()? != scratch
        || app
            != scratch
                .parent()?
                .join("extracted")
                .join("bin")
                .join("pi-agent-independent-dev.exe")
        || root
            != scratch
                .join("pixh-windows-webview-profile")
                .join(".pi-agent-independent-development")
    {
        return None;
    }
    containment::launch_webview(&app, &root)
}

#[cfg(windows)]
fn workbench_run(refusal: bool) -> Option<()> {
    for (key, value) in [
        ("GITHUB_ACTIONS", "true"),
        ("RUNNER_ENVIRONMENT", "github-hosted"),
        ("PIXH_NATIVE_CUSTODY_FIXTURE", "1"),
        (
            "PI_INDEPENDENT_WINDOWS_WORKBENCH_REHEARSAL",
            if refusal { "0" } else { "1" },
        ),
        ("PI_WINDOWS_ADMISSION_ACTUAL", "1"),
        ("PI_WINDOWS_CANDIDATE_SERVER", "1"),
    ] {
        if env::var(key).ok().as_deref() != Some(value) {
            return None;
        }
    }
    if env::args_os().skip(1).count() != 1 {
        return None;
    }
    let scratch = Path::new(&env::var_os("PI_WINDOWS_ADMISSION_SCRATCH")?)
        .canonicalize()
        .ok()?;
    let temp = Path::new(&env::var_os("RUNNER_TEMP")?)
        .canonicalize()
        .ok()?;
    let root = Path::new(&env::var_os("PI_INDEPENDENT_DATA_ROOT")?)
        .canonicalize()
        .ok()?;
    let app = scratch.join("workbench-native.exe");
    if scratch.parent() != Some(temp.as_path())
        || !scratch
            .file_name()?
            .to_str()?
            .starts_with("pixh-windows-private-candidate-")
        || env::current_dir().ok()?.canonicalize().ok()? != scratch
        || env::current_exe().ok()?.canonicalize().ok()? != scratch.join("workbench-custody.exe")
        || app.canonicalize().ok()? != app
        || root != scratch.join("native-workbench-profile/.pi-agent-independent-development")
    {
        return None;
    }
    if refusal {
        containment::launch_workbench_refusal(&app, &root)
    } else {
        containment::launch_workbench(&app, &root)
    }
}
#[cfg(windows)]
fn standalone_run(stage: &mut &'static str) -> Option<()> {
    if env::var("PIXH_NATIVE_CUSTODY_FIXTURE").ok().as_deref() != Some("1")
        || env::var("PIXH_WINDOWS_STANDALONE_CUSTODY").ok().as_deref() != Some("1")
    {
        return None;
    }
    *stage = "scope-path";
    let args: Vec<_> = env::args_os().skip(1).collect();
    if args.len() != 4 || args[0] != "--synthetic-standalone-server" {
        return None;
    }
    let root = Path::new(&args[1]).canonicalize().ok()?;
    let node = Path::new(&args[2]).canonicalize().ok()?;
    let server = Path::new(&args[3]).canonicalize().ok()?;
    let checkout = Path::new(&env::var_os("PIXH_WINDOWS_STANDALONE_BUILD_ROOT")?)
        .canonicalize()
        .ok()?;
    if !root
        .file_name()?
        .to_str()?
        .starts_with("independent-standalone-")
        || env::current_dir().ok()?.canonicalize().ok()? != root
        || node != root.join("node-x64.exe")
        || (server != root.join("private-byte-readback")
            && server != checkout.join(".next-desktop").join("standalone"))
        || !server.join("server.js").is_file()
    {
        return None;
    }
    containment::launch_server(&node, &server, stage)
}
fn main() {
    #[cfg(windows)]
    if env::args_os().nth(1).as_deref()
        == Some(std::ffi::OsStr::new("--synthetic-native-workbench-refusal"))
    {
        if workbench_run(true).is_none() {
            eprintln!("PIXH_NATIVE_WORKBENCH_CUSTODY_REFUSED");
            std::process::exit(2);
        }
        return;
    }
    #[cfg(windows)]
    if env::args_os().nth(1).as_deref()
        == Some(std::ffi::OsStr::new("--synthetic-native-workbench"))
    {
        if workbench_run(false).is_none() {
            eprintln!("PIXH_NATIVE_WORKBENCH_CUSTODY_REFUSED");
            std::process::exit(2);
        }
        return;
    }
    #[cfg(windows)]
    if env::args_os().nth(1).as_deref()
        == Some(std::ffi::OsStr::new("--synthetic-standalone-server"))
    {
        let mut stage = "opt-in";
        if standalone_run(&mut stage).is_none() {
            if stage != "opt-in" {
                eprintln!("PIXH_STANDALONE_STAGE {stage}");
            }
            eprintln!("PIXH_NATIVE_STANDALONE_CUSTODY_REFUSED");
            std::process::exit(2);
        }
        return;
    }
    #[cfg(windows)]
    if env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--synthetic-native-webview"))
    {
        if webview_run().is_none() {
            eprintln!("PIXH_NATIVE_WEBVIEW_CUSTODY_REFUSED");
            std::process::exit(2);
        }
        return;
    }
    let mut stage = "scope";
    if run(&mut stage).is_none() {
        if stage != "scope" {
            eprintln!("PIXH_CUSTODY_STAGE {stage}");
        }
        eprintln!("PIXH_NATIVE_CUSTODY_REFUSED");
        std::process::exit(2);
    }
}
