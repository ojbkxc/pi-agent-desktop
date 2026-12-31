use std::{io, process::Child, sync::Mutex};

// Each platform's `stop()` path needs its own imports; the split out of
// lib.rs lost these, which only a Windows build notices.
#[cfg(windows)]
use std::{os::windows::process::CommandExt as _, process::Command};
#[cfg(unix)]
use std::{
    thread,
    time::{Duration, Instant},
};

pub struct DesktopServer {
    child: Mutex<Option<Child>>,
    #[cfg(feature = "independent-windows-workbench-rehearsal")]
    windows_independent: Mutex<Option<independent_launcher::WindowsOwnedServer>>,
    #[cfg(feature = "independent-packaged-launch-rehearsal")]
    independent: Mutex<Option<independent_launcher::OwnedServer>>,
}

/// When true, closing the main window quits the app; otherwise it hides to tray.
pub struct CloseQuits(pub Mutex<bool>);

pub struct DesktopApiToken(pub String);

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

impl DesktopServer {
    #[cfg(not(feature = "custom-protocol"))]
    pub fn empty() -> Self {
        Self {
            child: Mutex::new(None),
            #[cfg(feature = "independent-windows-workbench-rehearsal")]
            windows_independent: Mutex::new(None),
            #[cfg(feature = "independent-packaged-launch-rehearsal")]
            independent: Mutex::new(None),
        }
    }

    pub fn running(child: Child) -> Self {
        Self {
            child: Mutex::new(Some(child)),
            #[cfg(feature = "independent-windows-workbench-rehearsal")]
            windows_independent: Mutex::new(None),
            #[cfg(feature = "independent-packaged-launch-rehearsal")]
            independent: Mutex::new(None),
        }
    }

    #[cfg(feature = "independent-packaged-launch-rehearsal")]
    pub fn independent(server: independent_launcher::OwnedServer) -> Self {
        Self {
            child: Mutex::new(None),
            #[cfg(feature = "independent-windows-workbench-rehearsal")]
            windows_independent: Mutex::new(None),
            independent: Mutex::new(Some(server)),
        }
    }
    #[cfg(feature = "independent-windows-workbench-rehearsal")]
    pub fn windows_independent(server: independent_launcher::WindowsOwnedServer) -> Self {
        Self {
            child: Mutex::new(None),
            windows_independent: Mutex::new(Some(server)),
            #[cfg(feature = "independent-packaged-launch-rehearsal")]
            independent: Mutex::new(None),
        }
    }
    pub fn try_wait_child(&self) -> io::Result<Option<std::process::ExitStatus>> {
        #[cfg(feature = "independent-windows-workbench-rehearsal")]
        {
            let mut guard = self
                .windows_independent
                .lock()
                .map_err(|_| io::Error::other("Windows workbench owner poisoned"))?;
            return match guard.as_mut() {
                Some(server) => server.try_wait(),
                None => Ok(None),
            };
        }
        #[cfg(feature = "independent-packaged-launch-rehearsal")]
        if let Ok(mut owned) = self.independent.lock() {
            if let Some(server) = owned.as_mut() {
                return server.try_wait();
            }
        }
        let Ok(mut guard) = self.child.lock() else {
            return Ok(None);
        };
        match guard.as_mut() {
            Some(child) => child.try_wait(),
            None => Ok(None),
        }
    }

    #[cfg(feature = "independent-windows-workbench-rehearsal")]
    pub fn windows_workbench_live(&self) -> io::Result<String> {
        let guard = self
            .windows_independent
            .lock()
            .map_err(|_| io::Error::other("windows-workbench-owner"))?;
        let owner = guard
            .as_ref()
            .ok_or_else(|| io::Error::other("windows-workbench-owner"))?;
        owner.verify_live()?;
        Ok(owner.instance().to_owned())
    }
    #[cfg(feature = "independent-windows-workbench-rehearsal")]
    pub fn record_windows_workbench_phase(&self, phase: &str) -> io::Result<()> {
        let mut guard = self
            .windows_independent
            .lock()
            .map_err(|_| io::Error::other("windows-workbench-owner"))?;
        guard
            .as_mut()
            .ok_or_else(|| io::Error::other("windows-workbench-owner"))?
            .record_fixed_phase(phase)
    }
    #[cfg(feature = "independent-windows-workbench-rehearsal")]
    pub fn complete_windows_workbench_receipt(
        &self,
        instance: &str,
        serialized: &str,
    ) -> io::Result<()> {
        let mut guard = self
            .windows_independent
            .lock()
            .map_err(|_| io::Error::other("windows-workbench-owner"))?;
        let owner = guard
            .as_mut()
            .ok_or_else(|| io::Error::other("windows-workbench-owner"))?;
        if owner.instance() != instance {
            return Err(io::Error::other("windows-workbench-instance"));
        }
        owner.complete_receipt(serialized)?;
        guard.take();
        Ok(())
    }
    pub fn stop(&self) {
        #[cfg(feature = "independent-windows-workbench-rehearsal")]
        {
            let Ok(mut guard) = self.windows_independent.lock() else {
                eprintln!("Independent Windows workbench owner unavailable");
                return;
            };
            if let Some(server) = guard.as_mut() {
                if server.stop().is_err() {
                    eprintln!("Independent Windows workbench server cleanup refused");
                } else {
                    guard.take();
                    eprintln!(
                        "Independent Windows workbench native parent server cleanup verified"
                    );
                }
            }
            return;
        }
        #[cfg(feature = "independent-packaged-launch-rehearsal")]
        if let Ok(mut owned) = self.independent.lock() {
            if let Some(server) = owned.as_mut() {
                if server.stop().is_err() {
                    // Keep the failed owner/lease until the desktop state is
                    // destroyed. Do not present uncertain cleanup as released.
                    eprintln!("Independent packaged launch rehearsal child cleanup failed");
                } else {
                    owned.take();
                }
            }
        }
        let Ok(mut guard) = self.child.lock() else {
            return;
        };
        let Some(child) = guard.take() else { return };
        terminate_process_tree(child);
    }
}

fn terminate_process_tree(mut child: Child) {
    #[cfg(unix)]
    {
        let pid = child.id();
        unsafe {
            // The Node server owns its process group, so this also stops any
            // agent/tool subprocesses that are active when the App quits.
            libc::kill(-(pid as i32), libc::SIGTERM);
        }

        // Reap on a detached thread so the quit/exit path never blocks on the
        // Node server's shutdown. The packaged server installs no SIGTERM
        // handler, so it normally dies immediately, but any child that ignores
        // SIGTERM must not stall the UI for the full grace window. If the main
        // process exits before this thread finishes, the server's own parent
        // watchdog (desktop/server-launcher.cjs) exits it within ~1 s, so no
        // orphan is left behind either way.
        thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(2);
            while Instant::now() < deadline {
                match child.try_wait() {
                    Ok(Some(_)) => return,
                    Ok(None) => thread::sleep(Duration::from_millis(50)),
                    Err(_) => return,
                }
            }

            unsafe {
                libc::kill(-(pid as i32), libc::SIGKILL);
            }
            let _ = child.kill();
            let _ = child.wait();
        });
    }

    #[cfg(windows)]
    {
        // taskkill /T terminates the packaged Node server and any agent/tool
        // subprocesses it started. CREATE_NO_WINDOW avoids flashing a console.
        let _ = Command::new("taskkill.exe")
            .args(["/PID", &child.id().to_string(), "/T", "/F"])
            .creation_flags(CREATE_NO_WINDOW)
            .status();
        let _ = child.kill();
        let _ = child.wait();
    }
}

impl Drop for DesktopServer {
    fn drop(&mut self) {
        self.stop();
    }
}
