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
    use std::{ffi::OsStr, io, path::PathBuf};
    fn reject(code: &'static str) -> io::Error {
        io::Error::other(code)
    }
    pub struct WindowsWorkbenchAdmission {
        source: windows_admission::WindowsAdmission,
        native_profile: PathBuf,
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
            let native_profile = source.prepare_native_workbench_profile()?;
            Ok(Self {
                source,
                native_profile,
            })
        }
        pub fn native_profile(&self) -> &std::path::Path {
            &self.native_profile
        }
        pub fn start(mut self, token: &str, instance: &str) -> io::Result<WindowsOwnedServer> {
            let runtime = self.source.prepare_compatible_runtime_clone()?;
            let server = windows_job::spawned_fixture::start_compatible_candidate_server(
                &self.source.scratch_path()?,
                token,
                instance,
            )?;
            server.verify_live()?;
            Ok(WindowsOwnedServer {
                live: Some(server),
                runtime: Some(runtime),
                source: Some(self.source),
                cleanup_failed: false,
            })
        }
    }
    pub struct WindowsOwnedServer {
        // Drop order: Job/critical handles first, then private clone, then source lease.
        live: Option<windows_job::spawned_fixture::LiveCompatibleServer>,
        runtime: Option<windows_admission::RuntimeClone>,
        source: Option<windows_admission::WindowsAdmission>,
        cleanup_failed: bool,
    }
    impl WindowsOwnedServer {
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
