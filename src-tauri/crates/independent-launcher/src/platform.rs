// Platform entry: original Linux implementation remains physically unchanged.
#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
#[path = "lib.rs"]
mod linux;
#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
pub use linux::*;
#[cfg(all(
    target_os = "windows",
    target_arch = "x86_64",
    feature = "windows-native-workbench-rehearsal"
))]
#[allow(dead_code)]
mod windows_admission;
#[cfg(all(
    target_os = "windows",
    target_arch = "x86_64",
    feature = "windows-native-workbench-rehearsal"
))]
#[allow(dead_code)]
mod windows_job;
#[cfg(all(
    target_os = "windows",
    target_arch = "x86_64",
    feature = "windows-native-workbench-rehearsal"
))]
mod windows_workbench {
    use super::{windows_admission, windows_job};
    use std::{
        collections::BTreeSet,
        ffi::OsStr,
        fs::{File, OpenOptions},
        io::{self, Write},
        path::PathBuf,
    };
    fn reject(code: &'static str) -> io::Error {
        io::Error::other(code)
    }
    pub struct WindowsWorkbenchAdmission {
        source: windows_admission::WindowsAdmission,
        native_profile: PathBuf,
        dedicated_binary: File,
        challenge: String,
        scratch: PathBuf,
    }
    impl WindowsWorkbenchAdmission {
        pub fn from_current_process() -> io::Result<Self> {
            if std::env::var_os("PI_INDEPENDENT_WINDOWS_WORKBENCH_REHEARSAL").as_deref()
                != Some(OsStr::new("1"))
                || std::env::var_os("PI_WINDOWS_CANDIDATE_SERVER").as_deref()
                    != Some(OsStr::new("1"))
            {
                return Err(reject("windows-workbench-opt-in"));
            }
            let source = windows_admission::current_admission()?;
            let dedicated_binary = source.hold_dedicated_workbench_binary()?;
            let challenge = std::env::var("PI_WINDOWS_WORKBENCH_CHALLENGE")
                .map_err(|_| reject("windows-workbench-challenge"))?;
            if challenge.len() != 64
                || !challenge
                    .bytes()
                    .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
            {
                return Err(reject("windows-workbench-challenge"));
            }
            let scratch = source.scratch_path()?;
            if scratch
                .join("workbench-receipt.json")
                .symlink_metadata()
                .is_ok()
            {
                return Err(reject("windows-workbench-receipt-exists"));
            }
            let native_profile = source.prepare_native_workbench_profile()?;
            Ok(Self {
                source,
                native_profile,
                dedicated_binary,
                challenge,
                scratch,
            })
        }
        pub fn native_profile(&self) -> &std::path::Path {
            &self.native_profile
        }
        pub fn start(mut self, token: &str, instance: &str) -> io::Result<WindowsOwnedServer> {
            let runtime = self.source.prepare_compatible_runtime_clone()?;
            self.source.seed_workbench_session()?;
            let server = windows_job::spawned_fixture::start_workbench_candidate_server(
                &self.source.scratch_path()?,
                token,
                instance,
            )?;
            server.verify_live()?;
            let phases = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(self.scratch.join("workbench-phases.txt"))?;
            Ok(WindowsOwnedServer {
                phases,
                observed_phases: BTreeSet::new(),
                live: Some(server),
                runtime: Some(runtime),
                source: Some(self.source),
                cleanup_failed: false,
                instance: instance.into(),
                challenge: self.challenge,
                scratch: self.scratch,
                _dedicated_binary: self.dedicated_binary,
            })
        }
    }
    pub struct WindowsOwnedServer {
        // Drop order: Job/critical handles first, then private clone, then source lease.
        live: Option<windows_job::spawned_fixture::LiveCompatibleServer>,
        runtime: Option<windows_admission::RuntimeClone>,
        source: Option<windows_admission::WindowsAdmission>,
        cleanup_failed: bool,
        instance: String,
        challenge: String,
        scratch: PathBuf,
        _dedicated_binary: File,
        phases: File,
        observed_phases: BTreeSet<String>,
    }
    impl WindowsOwnedServer {
        pub fn record_fixed_phase(&mut self, phase: &str) -> io::Result<()> {
            // Native caller has already checked its fixed phase allowlist.
            // The persistent diagnostic contains only bounded ASCII phase labels.
            if phase.is_empty()
                || phase.len() > 64
                || !phase
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b == b'-' || b.is_ascii_digit())
                || self.observed_phases.len() >= 64
            {
                return Err(reject("windows-workbench-phase"));
            }
            if self.observed_phases.insert(phase.into()) {
                writeln!(self.phases, "{phase}")?;
                self.phases.flush()?;
            }
            Ok(())
        }
        pub fn instance(&self) -> &str {
            &self.instance
        }
        pub fn verify_live(&self) -> io::Result<()> {
            self.live
                .as_ref()
                .ok_or_else(|| reject("windows-workbench-not-live"))?
                .verify_live()
        }
        // Caller must already have accepted the exact native-scope DOM receipt.
        // This only publishes proof after confirmed native parent cleanup.
        pub fn complete_receipt(&mut self, serialized: &str) -> io::Result<()> {
            if serialized.len() > 1024 {
                return Err(reject("windows-workbench-receipt-bound"));
            }
            let receipt: serde_json::Value = serde_json::from_str(serialized)
                .map_err(|_| reject("windows-workbench-receipt-json"))?;
            self.verify_live()?;
            self.stop()?;
            let body = serde_json::json!({
                "schemaVersion":1,
                "scope":"actual-private-windows-compatible-workbench-not-installer",
                "challenge":self.challenge,
                "manifestSha256":std::env::var("PI_WINDOWS_ADMISSION_MANIFEST_SHA").map_err(|_| reject("windows-workbench-receipt-binding"))?,
                "nativeSha256":std::env::var("PI_WINDOWS_WORKBENCH_NATIVE_SHA").map_err(|_| reject("windows-workbench-receipt-binding"))?,
                "sourceCommit":std::env::var("GITHUB_SHA").map_err(|_| reject("windows-workbench-receipt-binding"))?,
                "runId":std::env::var("GITHUB_RUN_ID").map_err(|_| reject("windows-workbench-receipt-binding"))?,
                "attempt":std::env::var("GITHUB_RUN_ATTEMPT").map_err(|_| reject("windows-workbench-receipt-binding"))?,
                "nativeParentServerCleanupVerified":true,
                "workbench":receipt
            });
            let mut output = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(self.scratch.join("workbench-receipt.json"))?;
            writeln!(output, "{}", body)?;
            output.sync_all()?;
            Ok(())
        }
        pub fn port(&self) -> io::Result<u16> {
            self.live
                .as_ref()
                .map(|s| s.port())
                .ok_or_else(|| reject("windows-workbench-not-live"))
        }
        pub fn try_wait(&mut self) -> io::Result<Option<std::process::ExitStatus>> {
            if self.cleanup_failed {
                return Err(reject("windows-workbench-cleanup-unconfirmed"));
            }
            self.live
                .as_mut()
                .ok_or_else(|| reject("windows-workbench-not-live"))?
                .try_wait()
        }
        pub fn stop(&mut self) -> io::Result<()> {
            if self.cleanup_failed {
                return Err(reject("windows-workbench-cleanup-unconfirmed"));
            }
            if let Some(live) = self.live.as_mut() {
                if let Err(e) = live.stop() {
                    self.cleanup_failed = true;
                    return Err(e);
                }
            }
            self.live.take(); // release execution handles before clone cleanup
            if let Some(runtime) = self.runtime.take() {
                if let Err(e) = runtime.finish() {
                    self.cleanup_failed = true;
                    return Err(e);
                }
            }
            if let Some(source) = self.source.as_mut() {
                if let Err(e) = source.revalidate() {
                    self.cleanup_failed = true;
                    return Err(e);
                }
            }
            self.source.take();
            Ok(())
        }
    }
}
#[cfg(all(
    target_os = "windows",
    target_arch = "x86_64",
    feature = "windows-native-workbench-rehearsal"
))]
pub use windows_workbench::{WindowsOwnedServer, WindowsWorkbenchAdmission};
