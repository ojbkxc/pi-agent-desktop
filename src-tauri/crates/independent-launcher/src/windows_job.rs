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
