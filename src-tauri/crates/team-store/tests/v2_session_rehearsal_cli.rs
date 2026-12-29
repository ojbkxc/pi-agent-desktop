//! Actual OS child process/stdin/stdout lifecycle; no mocked IPC/SQLite.
#[cfg(target_os = "linux")]
mod linux {
    use serde_json::{json, Value};
    use std::{
        cell::RefCell,
        fs,
        io::{self, BufRead, BufReader, Read, Write},
        os::fd::AsRawFd,
        path::PathBuf,
        process::{Child, ChildStdin, ChildStdout, Command, ExitStatus, Stdio},
        sync::{
            atomic::{AtomicBool, Ordering},
            mpsc, Arc, Mutex,
        },
        thread,
        time::{Duration, Instant, SystemTime, UNIX_EPOCH},
    };
    const BIN: &str = env!("CARGO_BIN_EXE_owned-team-v2-session-rehearsal");
    fn scope() -> Value {
        json!({
            "fixtureId":"fixture-ingress-dag",
            "teamId":"fixture-ingress-dag:v2-team",
            "incarnationId":"fixture-ingress-dag:v2-inc:review-01",
            "planSha256":"8752a1581a149760b527ba45a3e062400e5342429ff277d8269635d3a14e6c79",
            "reviewedSnapshotSha256":"d1aaf9d41c935e9b2866966ffe17113e73a83ea5b01e85c9e7ea0b40025cf202"
        })
    }
    const WATCHDOG: Duration = Duration::from_secs(40);
    const OP_DEADLINE: Duration = Duration::from_secs(20);
    const REAP_GRACE: Duration = Duration::from_secs(5);
    struct Scratch(PathBuf, RefCell<Vec<Arc<AtomicBool>>>);
    impl Scratch {
        fn create() -> Self {
            use std::sync::atomic::{AtomicU64, Ordering};
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let path = std::env::temp_dir().join(format!(
                "pi-v2-session-cli-test-{}-{}-{}",
                std::process::id(),
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap()
                    .as_nanos(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir(&path).unwrap();
            Self(path, RefCell::new(Vec::new()))
        }
        fn empty(&self) {
            assert_eq!(
                fs::read_dir(&self.0).unwrap().count(),
                0,
                "child must remove its own fixture"
            )
        }
        fn only_profile(&self) {
            let root = fs::read_dir(&self.0)
                .unwrap()
                .next()
                .unwrap()
                .unwrap()
                .path();
            let namespace = root.join(".pi-agent-independent-development/owned-teams-v1");
            assert!(namespace.is_dir());
            assert_eq!(
                fs::read_dir(namespace)
                    .unwrap()
                    .filter(|e| e.as_ref().unwrap().path().is_dir())
                    .count(),
                0,
                "prepare must not create a team/database"
            )
        }
    }
    impl Drop for Scratch {
        fn drop(&mut self) {
            // Never delete a temporary directory while any child could
            // still be using it. A forced kill/reap failure leaves it intact.
            if self
                .1
                .borrow()
                .iter()
                .all(|reaped| reaped.load(Ordering::Acquire))
            {
                let _ = fs::remove_dir_all(&self.0);
            }
        }
    }
    type SharedChild = Arc<Mutex<Child>>;
    fn poll_child(child: &SharedChild, reaped: &AtomicBool) -> io::Result<Option<ExitStatus>> {
        let status = child.lock().unwrap_or_else(|p| p.into_inner()).try_wait()?;
        if status.is_some() {
            reaped.store(true, Ordering::Release)
        }
        Ok(status)
    }
    fn kill_and_reap(child: &SharedChild, reaped: &AtomicBool) -> bool {
        if reaped.load(Ordering::Acquire) {
            return true;
        }
        let _ = child.lock().unwrap_or_else(|p| p.into_inner()).kill();
        let deadline = Instant::now() + REAP_GRACE;
        loop {
            match poll_child(child, reaped) {
                Ok(Some(_)) => return true,
                Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(20)),
                _ => return false,
            }
        }
    }
    fn nonblocking(fd: libc::c_int) -> io::Result<()> {
        // SAFETY: owned test child pipe descriptor, no external process path.
        let old = unsafe { libc::fcntl(fd, libc::F_GETFL) };
        if old < 0 || unsafe { libc::fcntl(fd, libc::F_SETFL, old | libc::O_NONBLOCK) } < 0 {
            Err(io::Error::last_os_error())
        } else {
            Ok(())
        }
    }
    fn ready(fd: libc::c_int, events: libc::c_short, deadline: Instant) -> io::Result<()> {
        loop {
            let remaining = deadline
                .checked_duration_since(Instant::now())
                .ok_or_else(|| io::Error::new(io::ErrorKind::TimedOut, "parent pipe deadline"))?;
            let mut p = libc::pollfd {
                fd,
                events,
                revents: 0,
            };
            // SAFETY: one initialized pollfd and finite timeout.
            let n = unsafe {
                libc::poll(
                    &mut p,
                    1,
                    remaining.as_millis().max(1).min(i32::MAX as u128) as i32,
                )
            };
            if n == 0 {
                return Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "parent pipe deadline",
                ));
            }
            if n < 0 {
                let e = io::Error::last_os_error();
                if e.kind() == io::ErrorKind::Interrupted {
                    continue;
                } else {
                    return Err(e);
                }
            }
            return Ok(());
        }
    }
    struct Session {
        child: SharedChild,
        reaped: Arc<AtomicBool>,
        timed_out: Arc<AtomicBool>,
        watchdog_done: Option<mpsc::Sender<()>>,
        watchdog: Option<thread::JoinHandle<()>>,
        input: Option<ChildStdin>,
        output: BufReader<ChildStdout>,
        next: u64,
    }
    impl Session {
        fn start(tmp: &Scratch) -> Self {
            let child = Command::new(BIN)
                .arg("--synthetic-fixture")
                .env("TMPDIR", &tmp.0)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
                .unwrap();
            Self::watch(child, tmp, WATCHDOG)
        }
        fn watch(mut child: Child, tmp: &Scratch, timeout: Duration) -> Self {
            let input = child.stdin.take().unwrap();
            let output = BufReader::new(child.stdout.take().unwrap());
            let child = Arc::new(Mutex::new(child));
            let reaped = Arc::new(AtomicBool::new(false));
            let timed_out = Arc::new(AtomicBool::new(false));
            tmp.1.borrow_mut().push(reaped.clone());
            let (done, rx) = mpsc::channel();
            let (watched, flag, expired) = (child.clone(), reaped.clone(), timed_out.clone());
            let watchdog = thread::Builder::new()
                .name("fixture-watchdog".into())
                .spawn(move || {
                    if rx.recv_timeout(timeout) == Err(mpsc::RecvTimeoutError::Timeout) {
                        expired.store(true, Ordering::Release);
                        // Kill/reap a normally killable process. A kernel-stuck
                        // process is not assumed dead; parent pipes are independently
                        // bounded and Scratch will refuse cleanup if unreaped.
                        kill_and_reap(&watched, &flag);
                    }
                })
                .unwrap_or_else(|error| {
                    // Do not leave a successfully spawned child unmonitored if
                    // creating the watchdog itself fails.
                    kill_and_reap(&child, &reaped);
                    panic!("cannot start fixture watchdog: {error}");
                });
            let session = Self {
                child,
                reaped,
                timed_out,
                watchdog_done: Some(done),
                watchdog: Some(watchdog),
                input: Some(input),
                output,
                next: 0,
            };
            nonblocking(session.input.as_ref().unwrap().as_raw_fd()).unwrap();
            nonblocking(session.output.get_ref().as_raw_fd()).unwrap();
            session
        }
        fn try_wait(&self) -> io::Result<Option<ExitStatus>> {
            poll_child(&self.child, &self.reaped)
        }
        fn read_line_bounded(&mut self) -> io::Result<Option<Vec<u8>>> {
            let deadline = Instant::now() + OP_DEADLINE;
            let fd = self.output.get_ref().as_raw_fd();
            let mut raw = Vec::new();
            loop {
                if raw.len() >= 16 * 1024 {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "reply too large",
                    ));
                }
                // read_until on a nonblocking child pipe may append a partial
                // frame before WouldBlock; bound total allocation explicitly.
                let remaining = (16 * 1024 - raw.len()) as u64;
                match (&mut self.output)
                    .take(remaining)
                    .read_until(b'\n', &mut raw)
                {
                    Ok(0) => {
                        return if raw.is_empty() {
                            Ok(None)
                        } else {
                            Err(io::Error::new(
                                io::ErrorKind::UnexpectedEof,
                                "truncated reply",
                            ))
                        }
                    }
                    Ok(_) if raw.ends_with(b"\n") => return Ok(Some(raw)),
                    Ok(_) => (),
                    Err(e)
                        if matches!(
                            e.kind(),
                            io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted
                        ) =>
                    {
                        ready(fd, libc::POLLIN, deadline)?
                    }
                    Err(e) => return Err(e),
                }
            }
        }
        fn read(&mut self) -> Value {
            let raw = self
                .read_line_bounded()
                .expect("bounded native reply")
                .expect("expected correlated native reply");
            let value: Value = serde_json::from_slice(&raw).unwrap();
            assert_eq!(value["schemaVersion"], 2);
            value
        }
        fn write_bounded(&mut self, raw: &[u8]) -> io::Result<()> {
            let input = self.input.as_mut().unwrap();
            let fd = input.as_raw_fd();
            let deadline = Instant::now() + OP_DEADLINE;
            let mut pos = 0;
            while pos < raw.len() {
                match input.write(&raw[pos..]) {
                    Ok(0) => {
                        return Err(io::Error::new(
                            io::ErrorKind::WriteZero,
                            "child pipe closed",
                        ))
                    }
                    Ok(n) => pos += n,
                    Err(e)
                        if matches!(
                            e.kind(),
                            io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted
                        ) =>
                    {
                        ready(fd, libc::POLLOUT, deadline)?
                    }
                    Err(e) => return Err(e),
                }
            }
            Ok(())
        }
        fn raw(&mut self, raw: &[u8]) -> Value {
            self.write_bounded(raw).unwrap();
            self.read()
        }
        fn ask(&mut self, command: Value) -> Value {
            self.next += 1;
            let id = format!("request-{}", self.next);
            let wire = json!({"schemaVersion":2,"requestId":id,"scope":scope(),"command":command});
            let mut bytes = serde_json::to_vec(&wire).unwrap();
            bytes.push(b'\n');
            let reply = self.raw(&bytes);
            assert_eq!(reply["requestId"], id, "native request correlation");
            reply
        }
        fn ok(&mut self, command: Value) -> Value {
            let answer = self.ask(command);
            assert_eq!(answer["status"], "reply", "{answer}");
            answer["data"].clone()
        }
        fn denied(&mut self, command: Value, code: &str) -> Value {
            let answer = self.ask(command);
            assert_eq!(answer["status"], "rejected", "{answer}");
            assert_eq!(answer["code"], code);
            answer["data"].clone()
        }
        fn prepare(&mut self) -> String {
            let data = self.ok(json!({"kind":"prepare"}));
            assert_eq!(data["receipt"]["executionAuthorized"], false);
            assert_eq!(data["receipt"]["productionApprovalAuthorized"], false);
            assert_eq!(data["receipt"]["humanIdentityAuthenticated"], false);
            assert_eq!(data["receipt"]["initialRevision"], 0);
            data["preparationSha256"].as_str().unwrap().into()
        }
        fn commit(&mut self, sha: &str) -> Value {
            self.ok(json!({"kind":"commit","preparationSha256":sha}))
        }
        fn close_input(&mut self) {
            self.input.take();
        }
        fn exit(&mut self, expected: i32) {
            self.close_input();
            let deadline = Instant::now() + Duration::from_secs(15);
            loop {
                if let Some(status) = self.try_wait().unwrap() {
                    assert_eq!(status.code(), Some(expected));
                    return;
                }
                assert!(Instant::now() < deadline, "child failed to exit");
                thread::sleep(Duration::from_millis(20))
            }
        }
        fn shutdown(&mut self) {
            assert_eq!(
                self.ok(json!({"kind":"shutdown"}))["temporaryStoreRemoved"],
                true
            );
            self.exit(0)
        }
    }
    impl Drop for Session {
        fn drop(&mut self) {
            self.close_input();
            if let Some(done) = self.watchdog_done.take() {
                let _ = done.send(());
            }
            kill_and_reap(&self.child, &self.reaped);
            if let Some(watchdog) = self.watchdog.take() {
                let _ = watchdog.join();
            }
        }
    }
    fn parse(receipt: &Value) -> Value {
        serde_json::from_str(receipt["receiptJson"].as_str().unwrap()).unwrap()
    }
    fn apply(step: &str, revision: u64) -> Value {
        json!({"kind":"apply","step":step,"expectedRevision":revision})
    }
    #[test]
    fn actual_native_reviewed_actor_lifecycle_replay_restart_and_cas() {
        let scratch = Scratch::create();
        let mut s = Session::start(&scratch);
        let mut wrong = scope();
        wrong["teamId"] = json!("other");
        let mut raw=serde_json::to_vec(&json!({"schemaVersion":2,"requestId":"wrong","scope":wrong,"command":{"kind":"prepare"}})).unwrap();
        raw.push(b'\n');
        let denied = s.raw(&raw);
        assert_eq!(denied["code"], "scope_mismatch");
        assert_eq!(denied["requestId"], "wrong");
        scratch.empty();
        // Unknown/duplicate keys are not normalized away.
        let invalid=format!("{{\"schemaVersion\":2,\"schemaVersion\":2,\"requestId\":\"bad\",\"scope\":{},\"command\":{{\"kind\":\"prepare\"}}}}\n",scope());
        assert_eq!(s.raw(invalid.as_bytes())["code"], "invalid_wire");
        scratch.empty();
        let mut extra=serde_json::to_vec(&json!({"schemaVersion":2,"requestId":"extra","scope":scope(),"command":{"kind":"prepare","path":"/untrusted"}})).unwrap();
        extra.push(b'\n');
        let denied = s.raw(&extra);
        assert_eq!(denied["code"], "invalid_wire");
        assert_eq!(denied["state"], "fresh");
        scratch.empty();
        let sha = s.prepare();
        scratch.only_profile();
        let initial = s.commit(&sha);
        let mut repeat=serde_json::to_vec(&json!({"schemaVersion":2,"requestId":"request-1","scope":scope(),"command":{"kind":"apply","step":"admit_t1","expectedRevision":0}})).unwrap();
        repeat.push(b'\n');
        let denied = s.raw(&repeat);
        assert_eq!(denied["code"], "duplicate_request_id");
        assert_eq!(denied["state"], "running");
        assert_eq!(initial["revision"], 0);
        let replay = parse(&initial);
        assert_eq!(replay["events"].as_array().unwrap().len(), 0);
        assert_eq!(replay["occupiedSlots"], 0);
        let stale = s.denied(apply("admit_t1", 1), "domain_rejected");
        assert_eq!(stale["error"], "revision_conflict");
        let admitted = s.ok(apply("admit_t1", 0));
        assert_eq!(admitted["outcome"], "applied");
        assert_eq!(admitted["revision"], 1);
        let duplicate = s.ok(apply("admit_t1", 0));
        assert_eq!(duplicate["outcome"], "duplicate");
        assert_eq!(duplicate["revision"], 1);
        assert_eq!(
            s.denied(apply("admit_t1", 1), "domain_rejected")["error"],
            "command_conflict"
        );
        assert_eq!(s.ok(apply("report_t1", 1))["revision"], 2);
        assert_eq!(s.ok(apply("accept_t1", 2))["revision"], 3);
        assert_eq!(
            s.denied(apply("admit_t4", 3), "domain_rejected")["error"],
            "dependency_unaccepted"
        );
        let before = s.ok(json!({"kind":"inspect"}));
        let receipt = parse(&before);
        assert_eq!(receipt["revision"], 3);
        assert_eq!(receipt["events"].as_array().unwrap().len(), 3);
        assert_eq!(receipt["taskStates"][0]["state"]["state"], "accepted");
        assert_eq!(receipt["occupiedSlots"], 0);
        assert_eq!(receipt["executionAuthorized"], false);
        let stopped = s.ok(json!({"kind":"stop"}));
        assert_eq!(stopped, before);
        s.denied(apply("admit_t4", 3), "wrong_state");
        s.denied(
            json!({"kind":"resume","revision":2,"headSha256":stopped["headSha256"]}),
            "checkpoint_mismatch",
        );
        let resumed =
            s.ok(json!({"kind":"resume","revision":3,"headSha256":stopped["headSha256"]}));
        assert_eq!(resumed, before);
        let duplicate = s.ok(apply("accept_t1", 2));
        assert_eq!(duplicate["outcome"], "duplicate");
        assert_eq!(duplicate["revision"], 3);
        assert_eq!(s.ok(json!({"kind":"inspect"})), before);
        s.shutdown();
        scratch.empty();
    }
    #[test]
    fn cursor_pages_read_actual_committed_events_and_refuse_stale_snapshot() {
        let scratch = Scratch::create();
        let mut s = Session::start(&scratch);
        let plan = scope()["planSha256"].clone();
        fn cursor(revision: u64, head: &Value, after: u64, prefix: &Value, limit: usize) -> Value {
            json!({"kind":"read_events","snapshotRevision":revision,"snapshotHeadSha256":head,
                "afterRevision":after,"afterHeadSha256":prefix,"limit":limit})
        }
        fn page(data: Value) -> Value {
            serde_json::from_str(data["pageJson"].as_str().unwrap()).unwrap()
        }
        s.denied(cursor(0, &plan, 0, &plan, 1), "wrong_state");
        let proof = s.prepare();
        s.commit(&proof);
        let initial = page(s.ok(cursor(0, &plan, 0, &plan, 1)));
        assert_eq!(initial["nextRevision"], 0);
        assert_eq!(initial["nextHeadSha256"], plan);
        assert_eq!(initial["events"], json!([]));
        assert_eq!(initial["hasMore"], false);
        s.ok(apply("admit_t1", 0));
        let first = s.ok(json!({"kind":"inspect"}));
        let first_head = first["headSha256"].clone();
        let page1 = page(s.ok(cursor(1, &first_head, 0, &plan, 1)));
        assert_eq!(page1["nextHeadSha256"], first_head);
        s.ok(apply("report_t1", 1));
        s.denied(
            cursor(1, &first_head, 1, &first_head, 1),
            "snapshot_changed",
        );
        s.ok(apply("accept_t1", 2));
        let snapshot = s.ok(json!({"kind":"inspect"}));
        let head = snapshot["headSha256"].clone();
        let snapshot_events = parse(&snapshot)["events"].clone();
        let req = cursor(3, &head, 0, &plan, 2);
        let p1 = page(s.ok(req.clone()));
        assert_eq!(p1["snapshotHeadSha256"], head);
        assert_eq!(p1["nextRevision"], 2);
        assert_eq!(p1["hasMore"], true);
        assert_eq!(
            p1["events"],
            json!([snapshot_events[0], snapshot_events[1]])
        );
        assert_eq!(p1["executionAuthorized"], false);
        let p2req = cursor(3, &head, 2, &p1["nextHeadSha256"], 2);
        let p2 = page(s.ok(p2req.clone()));
        assert_eq!(p2["events"], json!([snapshot_events[2]]));
        assert_eq!(p2["nextRevision"], 3);
        assert_eq!(p2["nextHeadSha256"], head);
        assert_eq!(p2["hasMore"], false);
        s.denied(cursor(3, &head, 2, &plan, 1), "cursor_mismatch");
        s.denied(cursor(3, &head, 4, &head, 1), "invalid_cursor");
        s.denied(cursor(3, &head, 0, &plan, 0), "invalid_cursor");
        s.denied(cursor(3, &head, 0, &plan, 9), "invalid_cursor");
        s.denied(cursor(3, &plan, 0, &plan, 1), "snapshot_changed");
        let terminal = page(s.ok(cursor(3, &head, 3, &head, 1)));
        assert_eq!(terminal["events"], json!([]));
        assert_eq!(terminal["nextRevision"], 3);
        assert_eq!(s.ok(json!({"kind":"inspect"})), snapshot);
        assert_eq!(s.ok(json!({"kind":"stop"})), snapshot);
        assert_eq!(page(s.ok(req.clone())), p1);
        assert_eq!(
            s.ok(json!({"kind":"resume","revision":3,"headSha256":head})),
            snapshot
        );
        assert_eq!(page(s.ok(p2req)), p2);
        assert_eq!(s.ok(apply("accept_t1", 2))["outcome"], "duplicate");
        assert_eq!(page(s.ok(req)), p1);
        s.shutdown();
        scratch.empty();
    }

    #[test]
    fn native_confirmation_wrong_scope_cancel_and_no_implicit_commit() {
        let scratch = Scratch::create();
        let mut s = Session::start(&scratch);
        let _ = s.prepare();
        scratch.only_profile();
        s.denied(
            json!({"kind":"commit","preparationSha256":"0".repeat(64)}),
            "confirmation_mismatch",
        );
        scratch.empty();
        s.denied(json!({"kind":"prepare"}), "wrong_state");
        s.denied(apply("admit_t1", 0), "wrong_state");
        s.shutdown();
        scratch.empty();
        let mut s = Session::start(&scratch);
        let _ = s.prepare();
        scratch.only_profile();
        assert_eq!(
            s.ok(json!({"kind":"cancel"}))["temporaryStoreRemoved"],
            true
        );
        scratch.empty();
        s.shutdown();
    }
    #[test]
    fn eof_and_idle_timeout_close_actual_actor_and_remove_fixture() {
        let scratch = Scratch::create();
        let mut s = Session::start(&scratch);
        let sha = s.prepare();
        s.commit(&sha);
        s.ok(apply("admit_t1", 0));
        s.close_input();
        let end = s.read();
        assert_eq!(end["code"], "eof_before_shutdown");
        assert_eq!(end["state"], "closed");
        s.exit(1);
        scratch.empty();
        let mut s = Session::start(&scratch);
        let sha = s.prepare();
        s.commit(&sha);
        // Keep pipe open but send no frame. Actual nonblocking I/O deadline
        // closes writer and removes its owned temporary scope.
        let start = Instant::now();
        let end = s.read();
        assert_eq!(end["code"], "io_timeout");
        assert_eq!(end["state"], "closed");
        assert!(start.elapsed() < Duration::from_secs(12));
        s.exit(1);
        scratch.empty();
    }
    #[test]
    fn peer_that_stops_reading_cannot_leave_writer_or_fixture_alive() {
        use std::os::fd::AsRawFd;
        let scratch = Scratch::create();
        let mut s = Session::start(&scratch);
        let sha = s.prepare();
        s.commit(&sha);
        // Actual kernel pipe capacity, not simulated callback. Shrink only
        // the generated test pipe after its preceding reply has been read.
        let fd = s.output.get_ref().as_raw_fd();
        // SAFETY: owned child stdout pipe, shrink to one page.
        let capacity = unsafe { libc::fcntl(fd, libc::F_SETPIPE_SZ, 4096) };
        assert_eq!(capacity, 4096, "Linux fixture needs bounded pipe");
        let mut requests = Vec::new();
        for n in 1..=10 {
            serde_json::to_writer(&mut requests,&json!({"schemaVersion":2,"requestId":format!("blocked-{n}"),"scope":scope(),"command":{"kind":"inspect"}})).unwrap();
            requests.push(b'\n');
        }
        s.write_bounded(&requests).unwrap();
        // Keep both ends open, deliberately never read another reply. The
        // child must exit via actual bounded stdout deadline, not input EOF.
        let deadline = Instant::now() + Duration::from_secs(12);
        loop {
            if let Some(status) = s.try_wait().unwrap() {
                assert_eq!(status.code(), Some(1));
                break;
            }
            assert!(Instant::now() < deadline, "blocked output left child alive");
            thread::sleep(Duration::from_millis(20));
        }
        // A pipe full of replies cannot contain all 10 2KiB+ projections.
        // No successful shutdown acknowledgement was requested or inferred.
        scratch.empty();
        s.close_input();
    }

    #[test]
    #[ignore = "watchdog deliberately stalls this real subprocess"]
    fn watchdog_stalled_child() {
        // No app/profile/model access. Parent must kill and reap this child.
        assert_eq!(
            std::env::var("PI_V2_WATCHDOG_STALL_TEST").ok().as_deref(),
            Some("1")
        );
        thread::sleep(Duration::from_secs(60));
    }
    #[test]
    fn watchdog_kills_and_reaps_stalled_real_child() {
        let scratch = Scratch::create();
        let child = Command::new(std::env::current_exe().unwrap())
            .args([
                "--ignored",
                "--exact",
                "linux::watchdog_stalled_child",
                "--nocapture",
            ])
            .env("PI_V2_WATCHDOG_STALL_TEST", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let start = Instant::now();
        let mut s = Session::watch(child, &scratch, Duration::from_secs(2));
        let root = scratch.0.clone();
        fs::write(root.join("sentinel"), b"child may still be using fixture").unwrap();
        assert!(!s.reaped.load(Ordering::Acquire));
        // A real child is still alive. Dropping its scratch guard must not
        // delete the directory; cleanup is permitted only after verified reap.
        drop(scratch);
        assert_eq!(
            fs::read(root.join("sentinel")).unwrap(),
            b"child may still be using fixture"
        );
        // Real test harness may write its initial status line; consume until
        // watchdog kills child and closes pipe. No blocking read_line.
        while s.read_line_bounded().unwrap_or(None).is_some() {}
        let deadline = Instant::now() + REAP_GRACE;
        loop {
            if let Some(status) = s.try_wait().unwrap() {
                assert!(!status.success());
                break;
            }
            assert!(Instant::now() < deadline, "watchdog did not reap child");
            thread::sleep(Duration::from_millis(20));
        }
        assert!(s.timed_out.load(Ordering::Acquire));
        assert!(s.reaped.load(Ordering::Acquire));
        assert!(start.elapsed() < Duration::from_secs(8));
        assert!(root.join("sentinel").is_file());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn oversized_truncated_and_frame_budget_fail_without_store() {
        let scratch = Scratch::create();
        let mut s = Session::start(&scratch);
        s.write_bounded(&vec![b'x'; 4097]).unwrap();
        assert_eq!(s.read()["code"], "frame_too_large");
        s.exit(1);
        scratch.empty();
        let mut s = Session::start(&scratch);
        s.write_bounded(b"{").unwrap();
        s.close_input();
        assert_eq!(s.read()["code"], "truncated_frame");
        s.exit(1);
        scratch.empty();
        let mut s = Session::start(&scratch);
        for _ in 0..64 {
            assert_eq!(s.raw(b"\n")["code"], "invalid_wire")
        }
        assert_eq!(s.read()["code"], "frame_limit");
        s.exit(1);
        scratch.empty();
    }
}

#[cfg(not(target_os = "linux"))]
#[test]
fn unsupported_platform_refuses_without_fixture() {
    let output = std::process::Command::new(env!("CARGO_BIN_EXE_owned-team-v2-session-rehearsal"))
        .arg("--synthetic-fixture")
        .output()
        .unwrap();
    assert!(!output.status.success());
    let reply: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(reply["code"], "unsupported_platform");
}
