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
    child=spawn(process.execPath,['-e','process.stdout.write("descendant-ready\\n");process.stdin.resume();process.stdin.on("end",()=>process.exit(0));setInterval(()=>{},1000)'],{stdio:['pipe','pipe','ignore'],windowsHide:true});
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

#[cfg(windows)]
mod containment {
    use super::*;
    use std::{ffi::c_void, mem, os::windows::io::AsRawHandle, ptr};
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
    }
    pub struct Scope(Handle);
    impl Scope {
        pub fn configure(_: &mut Command) {}
        pub fn admit(child: &Child) -> Option<Self> {
            let job = unsafe { CreateJobObjectW(ptr::null(), ptr::null()) };
            if job.is_null() {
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
                || unsafe { AssignProcessToJobObject(job, child.as_raw_handle().cast()) } == 0
            {
                return None;
            }
            Some(scope)
        }
        pub fn contains(&self, pid: u32) -> bool {
            let process = unsafe { OpenProcess(0x1000, 0, pid) }; // PROCESS_QUERY_LIMITED_INFORMATION
            if process.is_null() {
                return false;
            }
            let mut in_job = 0;
            let ok = unsafe { IsProcessInJob(process, self.0, &mut in_job) } != 0 && in_job != 0;
            unsafe { CloseHandle(process) };
            ok
        }
        pub fn terminate(&self) -> bool {
            (unsafe { TerminateJobObject(self.0, 127) }) != 0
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
}

struct ChildGuard(Child);
impl Drop for ChildGuard {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn run() -> Option<()> {
    if env::var("PIXH_NATIVE_CUSTODY_FIXTURE").ok().as_deref() != Some("1") {
        return None;
    }
    let args: Vec<_> = env::args_os().skip(1).collect();
    if args.len() != 4 || args[0] != "--synthetic-custody" {
        return None;
    }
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
    let mut child = ChildGuard(command.spawn().ok()?);
    let scope = containment::Scope::admit(&child.0)?;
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
    let ready = receiver.recv_timeout(Duration::from_secs(15)).ok()?;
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
    if port == 0
        || descendant == child.0.id()
        || !scope.contains(child.0.id())
        || !scope.contains(descendant)
    {
        return None;
    }
    let addr = SocketAddrV4::new(Ipv4Addr::LOCALHOST, port).into();
    // Verify the actual child listener from the native host too.
    drop(TcpStream::connect_timeout(&addr, Duration::from_secs(2)).ok()?);
    stdin.write_all(b"stop-descendant\n").ok()?;
    stdin.flush().ok()?;
    if receiver.recv_timeout(Duration::from_secs(10)).ok()? != "descendant-reaped" {
        return None;
    }
    if scope.contains(descendant) || child.0.try_wait().ok()?.is_some() || !scope.terminate() {
        return None;
    }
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
    while !scope.empty() {
        if Instant::now() >= deadline {
            return None;
        }
        thread::sleep(Duration::from_millis(50));
    }
    if TcpStream::connect_timeout(&addr, Duration::from_secs(2)).is_ok() {
        return None;
    }
    drop(stdin);
    reader.join().ok()?;
    println!("PIXH_NATIVE_CUSTODY_VERIFIED");
    Some(())
}

fn main() {
    if run().is_none() {
        eprintln!("PIXH_NATIVE_CUSTODY_REFUSED");
        std::process::exit(2);
    }
}
