//! Shared Rust synthetic session state machine and standalone pipe transport. No
//! user data, model SDK, external worker, arbitrary command or client path.
#[cfg(target_os = "linux")]
mod linux {
    use crate as team_store;
    use serde::{Deserialize, Serialize};
    use serde_json::{json, Value};
    use sha2::{Digest, Sha256};
    use std::{
        collections::BTreeSet,
        fs::{self, DirBuilder, File, OpenOptions},
        io,
        os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
        path::PathBuf,
        time::{Duration, Instant, SystemTime, UNIX_EPOCH},
    };
    use team_domain::baseline_v2::{Command, Envelope, Outcome};
    use team_store::{
        baseline_v2_ingress::ExpectedIngress,
        baseline_v2_receipt::ReplayReceiptV2,
        baseline_v2_review::ExpectedReview,
        baseline_v2_store::StoreErrorV2,
        owned_storage::{OwnedProfile, PROFILE_BASENAME},
        owned_v2::AdapterError,
        owned_v2_actor::{ReceiptError, StartError, Writer},
        owned_v2_reviewed_actor::{
            PreparationReceipt, PreparedWriter, ReviewEvidence, VerifiedReviewedPlan,
        },
    };

    const MAX_FRAME: usize = 4096;
    const MAX_REPLY: usize = 16 * 1024;
    const MAX_FRAMES: usize = 64;
    const IO_TIMEOUT: Duration = Duration::from_secs(5);
    const FIXTURE: &str = "fixture-ingress-dag";
    const TEAM: &str = "fixture-ingress-dag:v2-team";
    const INC: &str = "fixture-ingress-dag:v2-inc:review-01";
    const PLAN: &str = "8752a1581a149760b527ba45a3e062400e5342429ff277d8269635d3a14e6c79";
    const REVIEW: &str = "d1aaf9d41c935e9b2866966ffe17113e73a83ea5b01e85c9e7ea0b40025cf202";
    const PROFILE: &str = "v2-session-rehearsal";
    const INGRESS: &str = include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../tests/fixtures/synthetic-v2-plan-ingress.json"
    ));
    const REVIEWS: &str = include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../tests/fixtures/synthetic-v2-reviewed-plan.json"
    ));

    fn hash(bytes: &[u8]) -> String {
        format!("{:x}", Sha256::digest(bytes))
    }
    fn digest(value: &str) -> bool {
        value.len() == 64
            && value
                .bytes()
                .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
    }
    fn request_id(value: &str) -> bool {
        !value.is_empty()
            && value.len() <= 64
            && value
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Ingress {
        input_json: String,
        expected: ExpectedIngress,
        candidate_json: String,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Reviews {
        candidate_sha256: String,
        cases: Vec<Case>,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Case {
        expected_review: ExpectedReview,
        evidence: Evidence,
        report_json: String,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Evidence {
        decision_json: String,
        signature_hex: String,
    }
    struct Fixed {
        ingress: Ingress,
        review: Case,
    }
    impl Fixed {
        fn load() -> Result<Self, &'static str> {
            let ingress: Ingress = serde_json::from_str(INGRESS).map_err(|_| "fixture_invalid")?;
            let reviews: Reviews = serde_json::from_str(REVIEWS).map_err(|_| "fixture_invalid")?;
            if reviews.candidate_sha256 != hash(ingress.candidate_json.as_bytes()) {
                return Err("fixture_invalid");
            }
            let review = reviews.cases.into_iter().next().ok_or("fixture_invalid")?;
            if hash(review.report_json.as_bytes()) != REVIEW {
                return Err("fixture_invalid");
            }
            let fixed = Self { ingress, review };
            fixed.proof()?;
            Ok(fixed)
        }
        fn proof(&self) -> Result<VerifiedReviewedPlan, &'static str> {
            VerifiedReviewedPlan::verify(ReviewEvidence {
                ingress_json: &self.ingress.input_json,
                expected_ingress: &self.ingress.expected,
                candidate_json: &self.ingress.candidate_json,
                decision_json: &self.review.evidence.decision_json,
                signature_hex: &self.review.evidence.signature_hex,
                expected_review: &self.review.expected_review,
                reviewed_snapshot_json: &self.review.report_json,
            })
            .map_err(|_| "fixture_invalid")
        }
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Scope {
        fixture_id: String,
        team_id: String,
        incarnation_id: String,
        plan_sha256: String,
        reviewed_snapshot_sha256: String,
    }
    impl Scope {
        fn matches(&self) -> bool {
            self.fixture_id == FIXTURE
                && self.team_id == TEAM
                && self.incarnation_id == INC
                && self.plan_sha256 == PLAN
                && self.reviewed_snapshot_sha256 == REVIEW
        }
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Request {
        schema_version: u16,
        request_id: String,
        scope: Scope,
        command: WireCommand,
    }
    #[derive(Clone, Copy, Deserialize)]
    #[serde(rename_all = "snake_case")]
    enum Step {
        AdmitT1,
        ReportT1,
        AcceptT1,
        AdmitT4,
    }
    impl Step {
        fn envelope(self, revision: u64) -> Envelope {
            let (id, actor, command) = match self {
                Self::AdmitT1 => (
                    "session-admit-t1",
                    "m-1",
                    Command::AdmitTask {
                        task_id: format!("{FIXTURE}:task:t-1"),
                    },
                ),
                Self::ReportT1 => (
                    "session-report-t1",
                    "m-3",
                    Command::ReportResult {
                        task_id: format!("{FIXTURE}:task:t-1"),
                        result_id: format!("{FIXTURE}:result:session-r1"),
                    },
                ),
                Self::AcceptT1 => (
                    "session-accept-t1",
                    "m-4",
                    Command::AcceptResult {
                        task_id: format!("{FIXTURE}:task:t-1"),
                        result_id: format!("{FIXTURE}:result:session-r1"),
                    },
                ),
                Self::AdmitT4 => (
                    "session-admit-t4",
                    "m-1",
                    Command::AdmitTask {
                        task_id: format!("{FIXTURE}:task:t-4"),
                    },
                ),
            };
            Envelope {
                schema_version: 2,
                team_id: TEAM.into(),
                incarnation_id: INC.into(),
                expected_revision: revision,
                command_id: format!("{FIXTURE}:command:{id}"),
                actor_id: format!("{FIXTURE}:member:{actor}"),
                command,
            }
        }
    }
    #[derive(Deserialize)]
    #[serde(
        tag = "kind",
        rename_all = "snake_case",
        rename_all_fields = "camelCase",
        deny_unknown_fields
    )]
    enum WireCommand {
        Prepare {},
        Commit {
            preparation_sha256: String,
        },
        Cancel {},
        Apply {
            step: Step,
            expected_revision: u64,
        },
        Inspect {},
        ReadEvents {
            snapshot_revision: u64,
            snapshot_head_sha256: String,
            after_revision: u64,
            after_head_sha256: String,
            limit: usize,
        },
        Stop {},
        Resume {
            revision: u64,
            head_sha256: String,
        },
        Shutdown {},
    }
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Reply<'a> {
        schema_version: u16,
        request_id: Option<&'a str>,
        status: &'static str,
        state: &'static str,
        code: Option<&'static str>,
        data: Value,
    }
    struct Answer {
        status: &'static str,
        code: Option<&'static str>,
        data: Value,
    }
    impl Answer {
        fn ok(data: Value) -> Self {
            Self {
                status: "reply",
                code: None,
                data,
            }
        }
        fn reject(code: &'static str) -> Self {
            Self {
                status: "rejected",
                code: Some(code),
                data: Value::Null,
            }
        }
        fn unknown(code: &'static str) -> Self {
            Self {
                status: "unknown",
                code: Some(code),
                data: Value::Null,
            }
        }
    }
    // Only inherited stdin/stdout FIFO or anonymous connected Unix stream
    // socketpairs (Node/libuv stdio). No path-based protocol/listener or
    // inherited terminal, named/network socket, or regular file I/O.
    // Nonblocking flags + poll impose a deadline even on partial frames and
    // clients that stop reading. Restore flags when closing protocol.
    fn anonymous_unix_stream(fd: libc::c_int) -> io::Result<bool> {
        let mut kind: libc::c_int = 0;
        let mut kind_len = std::mem::size_of::<libc::c_int>() as libc::socklen_t;
        // SAFETY: live inherited descriptor, correctly sized initialized
        // socket option buffer and length.
        if unsafe {
            libc::getsockopt(
                fd,
                libc::SOL_SOCKET,
                libc::SO_TYPE,
                (&mut kind as *mut libc::c_int).cast(),
                &mut kind_len,
            )
        } != 0
        {
            return Err(io::Error::last_os_error());
        }
        if kind != libc::SOCK_STREAM || kind_len as usize != std::mem::size_of::<libc::c_int>() {
            return Ok(false);
        }
        for peer in [false, true] {
            let mut address = std::mem::MaybeUninit::<libc::sockaddr_un>::zeroed();
            let mut len = std::mem::size_of::<libc::sockaddr_un>() as libc::socklen_t;
            // SAFETY: writable sockaddr_un and initialized length. Peer
            // query additionally requires a connected socket, not a listener.
            let status = unsafe {
                if peer {
                    libc::getpeername(fd, address.as_mut_ptr().cast(), &mut len)
                } else {
                    libc::getsockname(fd, address.as_mut_ptr().cast(), &mut len)
                }
            };
            if status != 0 {
                return Ok(false);
            }
            // Linux unnamed AF_UNIX address contains *only* sa_family_t.
            // Nonempty path and abstract names (including leading NUL) both
            // have longer lengths, and are refused before interpreting bytes.
            if len as usize != std::mem::size_of::<libc::sa_family_t>() {
                return Ok(false);
            }
            // SAFETY: zeroed struct initialized by successful name query.
            if unsafe { address.assume_init() }.sun_family != libc::AF_UNIX as libc::sa_family_t {
                return Ok(false);
            }
        }
        Ok(true)
    }
    struct Pipe {
        fd: libc::c_int,
        old: libc::c_int,
    }
    impl Pipe {
        fn new(fd: libc::c_int) -> io::Result<Self> {
            let mut stat = std::mem::MaybeUninit::<libc::stat>::uninit();
            // SAFETY: valid descriptor number, writable stat buffer.
            if unsafe { libc::fstat(fd, stat.as_mut_ptr()) } != 0 {
                return Err(io::Error::last_os_error());
            }
            let kind = unsafe { stat.assume_init() }.st_mode & libc::S_IFMT;
            if !matches!(fd, libc::STDIN_FILENO | libc::STDOUT_FILENO)
                || (kind != libc::S_IFIFO
                    && (kind != libc::S_IFSOCK || !anonymous_unix_stream(fd)?))
            {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "protocol requires inherited anonymous streams",
                ));
            }
            let old = unsafe { libc::fcntl(fd, libc::F_GETFL) };
            if old < 0 || unsafe { libc::fcntl(fd, libc::F_SETFL, old | libc::O_NONBLOCK) } < 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(Self { fd, old })
        }
        fn ready(&self, events: libc::c_short, deadline: Instant) -> Result<(), &'static str> {
            loop {
                let remain = deadline
                    .checked_duration_since(Instant::now())
                    .ok_or("io_timeout")?;
                let ms = remain.as_millis().max(1).min(i32::MAX as u128) as i32;
                let mut p = libc::pollfd {
                    fd: self.fd,
                    events,
                    revents: 0,
                };
                // SAFETY: one initialized pollfd, bounded timeout.
                let result = unsafe { libc::poll(&mut p, 1, ms) };
                if result == 0 {
                    return Err("io_timeout");
                }
                if result < 0 {
                    if io::Error::last_os_error().kind() == io::ErrorKind::Interrupted {
                        continue;
                    } else {
                        return Err("io_error");
                    }
                }
                if p.revents & libc::POLLNVAL != 0 {
                    return Err("io_error");
                }
                return Ok(());
            }
        }
        fn send(
            &self,
            id: Option<&str>,
            state: &'static str,
            answer: Answer,
        ) -> Result<(), &'static str> {
            let mut bytes = serde_json::to_vec(&Reply {
                schema_version: 2,
                request_id: id,
                status: answer.status,
                state,
                code: answer.code,
                data: answer.data,
            })
            .map_err(|_| "reply_invalid")?;
            if bytes.len() >= MAX_REPLY {
                return Err("reply_too_large");
            }
            bytes.push(b'\n');
            let deadline = Instant::now() + IO_TIMEOUT;
            let mut pos = 0;
            while pos < bytes.len() {
                self.ready(libc::POLLOUT, deadline)?;
                // SAFETY: live byte slice, nonblocking pipe descriptor.
                let n = unsafe {
                    libc::write(self.fd, bytes[pos..].as_ptr().cast(), bytes.len() - pos)
                };
                if n > 0 {
                    pos += n as usize;
                    continue;
                }
                if n == 0 {
                    return Err("io_error");
                }
                match io::Error::last_os_error().kind() {
                    io::ErrorKind::Interrupted | io::ErrorKind::WouldBlock => continue,
                    _ => return Err("io_error"),
                }
            }
            Ok(())
        }
    }
    impl Drop for Pipe {
        fn drop(&mut self) {
            unsafe {
                libc::fcntl(self.fd, libc::F_SETFL, self.old);
            }
        }
    }
    struct Frames {
        pipe: Pipe,
        buffer: Vec<u8>,
    }
    impl Frames {
        fn next(&mut self) -> Result<Option<Vec<u8>>, &'static str> {
            let deadline = Instant::now() + IO_TIMEOUT;
            loop {
                if let Some(pos) = self.buffer.iter().position(|&b| b == b'\n') {
                    if pos > MAX_FRAME {
                        return Err("frame_too_large");
                    }
                    let mut frame = self.buffer.drain(..=pos).collect::<Vec<_>>();
                    frame.pop();
                    return Ok(Some(frame));
                }
                if self.buffer.len() > MAX_FRAME {
                    return Err("frame_too_large");
                }
                self.pipe.ready(libc::POLLIN, deadline)?;
                let mut bytes = [0u8; 1024];
                let capacity = (MAX_FRAME + 1 - self.buffer.len()).min(bytes.len());
                // SAFETY: writable bounded initialized buffer, nonblocking pipe.
                let n = unsafe { libc::read(self.pipe.fd, bytes.as_mut_ptr().cast(), capacity) };
                if n > 0 {
                    self.buffer.extend_from_slice(&bytes[..n as usize]);
                    continue;
                }
                if n == 0 {
                    return if self.buffer.is_empty() {
                        Ok(None)
                    } else {
                        Err("truncated_frame")
                    };
                }
                match io::Error::last_os_error().kind() {
                    io::ErrorKind::Interrupted | io::ErrorKind::WouldBlock => continue,
                    _ => return Err("io_error"),
                }
            }
        }
    }
    struct Scratch {
        root: PathBuf,
        profile: PathBuf,
        removed: bool,
        cleanup_invalidated: bool,
        root_pin: File,
        root_identity: (u64, u64),
    }
    impl Scratch {
        fn create() -> Result<Self, &'static str> {
            let now = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_err(|_| "temporary_store")?
                .as_nanos();
            let root = std::env::temp_dir().join(format!(
                "pi-v2-session-rehearsal-{}-{now}",
                std::process::id()
            ));
            DirBuilder::new()
                .mode(0o700)
                .create(&root)
                .map_err(|_| "temporary_store")?;
            // Hold the freshly opened root inode against ordinary observed
            // replacement. No cleanup if anchoring the created root fails.
            let root_pin = OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
                .open(&root)
                .map_err(|_| "temporary_store")?;
            let metadata = root_pin.metadata().map_err(|_| "temporary_store")?;
            if !metadata.is_dir() {
                return Err("temporary_store");
            }
            let root_identity = (metadata.dev(), metadata.ino());
            let absolute = fs::canonicalize(&root).map_err(|_| "temporary_store")?;
            let actual = fs::symlink_metadata(&absolute).map_err(|_| "temporary_store")?;
            if !actual.is_dir() || (actual.dev(), actual.ino()) != root_identity {
                return Err("temporary_store");
            }
            let profile = absolute.join(PROFILE_BASENAME);
            let mut scratch = Self {
                root: absolute,
                profile,
                removed: false,
                cleanup_invalidated: false,
                root_pin,
                root_identity,
            };
            if DirBuilder::new()
                .mode(0o700)
                .create(&scratch.profile)
                .is_err()
            {
                let _ = scratch.clean();
                return Err("temporary_store");
            }
            Ok(scratch)
        }
        fn clean(&mut self) -> Result<(), &'static str> {
            if self.cleanup_invalidated {
                return Err("cleanup_scope_changed");
            }
            if !self.removed {
                let held = self.root_pin.metadata();
                let path = fs::symlink_metadata(&self.root);
                let matches = |metadata: &fs::Metadata| {
                    metadata.is_dir() && (metadata.dev(), metadata.ino()) == self.root_identity
                };
                if !held.as_ref().is_ok_and(matches) || !path.as_ref().is_ok_and(matches) {
                    self.cleanup_invalidated = true;
                    return Err("cleanup_scope_changed");
                }
                // Observed identity guard only; a hostile same-UID ABA between
                // this check and the path-based removal remains out of scope.
                fs::remove_dir_all(&self.root).map_err(|_| "cleanup")?;
                self.removed = true
            }
            Ok(())
        }
    }
    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = self.clean();
        }
    }

    enum State {
        Fresh,
        Prepared {
            token: PreparedWriter,
            receipt: PreparationReceipt,
            sha: String,
        },
        Running(Writer),
        Stopped,
        Cancelled,
        Faulted,
    }
    struct Session {
        fixed: Fixed,
        state: State,
        scratch: Option<Scratch>,
    }
    impl Session {
        fn new() -> Result<Self, &'static str> {
            Ok(Self {
                fixed: Fixed::load()?,
                state: State::Fresh,
                scratch: None,
            })
        }
        fn phase(&self) -> &'static str {
            match &self.state {
                State::Fresh => "fresh",
                State::Prepared { .. } => "prepared",
                State::Running(_) => "running",
                State::Stopped => "stopped",
                State::Cancelled => "cancelled",
                State::Faulted => "faulted",
            }
        }
        fn terminal(&mut self, out: &Pipe, code: &'static str) {
            let (phase, answer) = match self.cleanup() {
                Ok(()) => ("closed", Answer::reject(code)),
                Err(cleanup_error) => ("faulted", Answer::unknown(cleanup_error)),
            };
            let _ = out.send(None, phase, answer);
        }
        fn replay(&self) -> Result<ReplayReceiptV2, &'static str> {
            let scratch = self.scratch.as_ref().ok_or("no_store")?;
            let profile = OwnedProfile::open_read_only(&scratch.profile, PROFILE, true)
                .map_err(|_| "store_unavailable")?;
            let receipt = self
                .fixed
                .proof()?
                .open_reader(&profile, true)
                .map_err(|_| "store_unavailable")?
                .inspect_receipt()
                .map_err(|_| "replay_unavailable")?;
            if receipt.scope.fixture_id != FIXTURE
                || receipt.scope.team_id != TEAM
                || receipt.scope.incarnation_id != INC
                || receipt.scope.plan_sha256 != PLAN
                || receipt.import_authorized
                || receipt.execution_authorized
            {
                return Err("scope_mismatch");
            }
            Ok(receipt)
        }
        fn projection(&self) -> Result<Value, &'static str> {
            let receipt = self.replay()?;
            let serialized = serde_json::to_string(&receipt).map_err(|_| "receipt_invalid")?;
            if serialized.len() > MAX_REPLY / 2 {
                return Err("receipt_too_large");
            }
            Ok(
                json!({"revision":receipt.revision,"headSha256":receipt.head_sha256,"receiptJson":serialized}),
            )
        }
        fn stop_actor(&mut self) -> Result<(), &'static str> {
            if let State::Running(writer) = std::mem::replace(&mut self.state, State::Faulted) {
                writer.shutdown().map_err(|_| "writer_shutdown")?;
            }
            Ok(())
        }
        fn cleanup(&mut self) -> Result<(), &'static str> {
            let stopped = self.stop_actor();
            let clean = self
                .scratch
                .as_mut()
                .map_or(Ok(()), |scratch| scratch.clean());
            stopped.and(clean)
        }
        fn dispatch(&mut self, command: WireCommand) -> (Answer, bool) {
            let answer = match command {
                WireCommand::Prepare {} => {
                    if !matches!(self.state, State::Fresh) {
                        return (Answer::reject("wrong_state"), false);
                    }
                    let scratch = match Scratch::create() {
                        Ok(s) => s,
                        Err(code) => return (Answer::unknown(code), false),
                    };
                    let profile = match OwnedProfile::create(&scratch.profile, PROFILE, true) {
                        Ok(p) => p,
                        Err(_) => return (Answer::unknown("profile_create"), false),
                    };
                    let proof = match self.fixed.proof() {
                        Ok(p) => p,
                        Err(code) => return (Answer::reject(code), false),
                    };
                    let token = match PreparedWriter::prepare(profile, proof, true, 2) {
                        Ok(t) => t,
                        Err(_) => return (Answer::reject("prepare_denied"), false),
                    };
                    let receipt = token.receipt().clone();
                    if receipt.plan_sha256 != PLAN
                        || receipt.reviewed_snapshot_sha256 != REVIEW
                        || receipt.team_id != TEAM
                        || receipt.incarnation_id != INC
                    {
                        return (Answer::unknown("fixture_invalid"), false);
                    }
                    let sha = hash(&serde_json::to_vec(&receipt).expect("bounded preparation"));
                    let data = json!({"preparationSha256":sha,"receipt":receipt});
                    self.scratch = Some(scratch);
                    self.state = State::Prepared {
                        token,
                        receipt,
                        sha,
                    };
                    Answer::ok(data)
                }
                WireCommand::Commit { preparation_sha256 } => {
                    if !matches!(self.state, State::Prepared { .. }) {
                        return (Answer::reject("wrong_state"), false);
                    }
                    let State::Prepared {
                        token,
                        receipt,
                        sha,
                    } = std::mem::replace(&mut self.state, State::Faulted)
                    else {
                        unreachable!()
                    };
                    if !digest(&preparation_sha256) || preparation_sha256 != sha {
                        token.cancel();
                        self.state = State::Cancelled;
                        return (
                            match self.scratch.as_mut().map_or(Ok(()), |s| s.clean()) {
                                Ok(()) => Answer::reject("confirmation_mismatch"),
                                Err(code) => Answer::unknown(code),
                            },
                            false,
                        );
                    }
                    match token.commit(&receipt) {
                        Ok(writer) => {
                            self.state = State::Running(writer);
                            match self.projection() {
                                Ok(data) if data["revision"] == 0 => Answer::ok(data),
                                _ => {
                                    let _ = self.stop_actor();
                                    Answer::unknown("initial_replay_unavailable")
                                }
                            }
                        }
                        Err(_) => Answer::unknown("commit_unconfirmed"),
                    }
                }
                WireCommand::Cancel {} => {
                    if !matches!(self.state, State::Prepared { .. }) {
                        return (Answer::reject("wrong_state"), false);
                    }
                    let State::Prepared { token, .. } =
                        std::mem::replace(&mut self.state, State::Cancelled)
                    else {
                        unreachable!()
                    };
                    token.cancel();
                    match self.scratch.as_mut().map_or(Ok(()), |s| s.clean()) {
                        Ok(()) => Answer::ok(json!({"temporaryStoreRemoved":true})),
                        Err(code) => Answer::unknown(code),
                    }
                }
                WireCommand::Apply {
                    step,
                    expected_revision,
                } => {
                    if expected_revision > team_store::MAX_EVENTS as u64 {
                        return (Answer::reject("invalid_revision"), false);
                    }
                    let State::Running(writer) = &self.state else {
                        return (Answer::reject("wrong_state"), false);
                    };
                    let envelope = step.envelope(expected_revision);
                    let command_id = envelope.command_id.clone();
                    let pending = match writer.client().try_submit(vec![envelope]) {
                        Ok(p) => p,
                        Err(error) => {
                            if error.kind == team_store::actor::AdmissionKind::Closed {
                                let _ = self.stop_actor();
                            }
                            return (Answer::reject("not_admitted"), false);
                        }
                    };
                    match pending.wait_timeout(Duration::from_secs(6)) {
                        Ok(outcomes) if outcomes.len() == 1 => {
                            match outcomes.into_iter().next().unwrap() {
                                Outcome::Applied(event)
                                    if event.envelope.command_id == command_id =>
                                {
                                    Answer::ok(
                                        json!({"outcome":"applied","revision":event.revision,"commandId":command_id}),
                                    )
                                }
                                Outcome::Duplicate { revision } => Answer::ok(
                                    json!({"outcome":"duplicate","revision":revision,"commandId":command_id}),
                                ),
                                _ => {
                                    let _ = self.stop_actor();
                                    Answer::unknown("receipt_mismatch")
                                }
                            }
                        }
                        Err(ReceiptError::Rejected(AdapterError::Journal(
                            StoreErrorV2::Domain(error),
                        ))) => Answer {
                            status: "rejected",
                            code: Some("domain_rejected"),
                            data: json!({"error":error}),
                        },
                        Err(ReceiptError::NotAttempted) => {
                            let _ = self.stop_actor();
                            Answer::reject("not_attempted")
                        }
                        _ => {
                            let _ = self.stop_actor();
                            Answer::unknown("write_unconfirmed")
                        }
                    }
                }
                WireCommand::Inspect {} => {
                    if !matches!(
                        self.state,
                        State::Running(_) | State::Stopped | State::Faulted
                    ) {
                        return (Answer::reject("wrong_state"), false);
                    }
                    match self.projection() {
                        Ok(data) => Answer::ok(data),
                        Err(code) => Answer::unknown(code),
                    }
                }
                WireCommand::ReadEvents {
                    snapshot_revision,
                    snapshot_head_sha256,
                    after_revision,
                    after_head_sha256,
                    limit,
                } => {
                    use crate::native_v2_event_page::{self as pages, PageError};
                    if !matches!(self.state, State::Running(_) | State::Stopped) {
                        return (Answer::reject("wrong_state"), false);
                    }
                    if pages::validate_cursor(
                        snapshot_revision,
                        &snapshot_head_sha256,
                        after_revision,
                        &after_head_sha256,
                        limit,
                    )
                    .is_err()
                    {
                        return (Answer::reject("invalid_cursor"), false);
                    }
                    let replay = match self.replay() {
                        Ok(replay) => replay,
                        Err(code) => return (Answer::unknown(code), false),
                    };
                    match pages::from_verified_replay(
                        &replay,
                        snapshot_revision,
                        &snapshot_head_sha256,
                        after_revision,
                        &after_head_sha256,
                        limit,
                    ) {
                        Ok(serialized) => {
                            let data = json!({ "pageJson": serialized });
                            // Check escaped outer JSON size before the pipe
                            // wrapper adds header fields and request ID.
                            if serde_json::to_vec(&data)
                                .is_ok_and(|bytes| bytes.len() <= MAX_REPLY - 512)
                            {
                                Answer::ok(data)
                            } else {
                                Answer::reject("page_too_large")
                            }
                        }
                        Err(PageError::InvalidCursor) => Answer::reject("invalid_cursor"),
                        Err(PageError::SnapshotChanged) => Answer::reject("snapshot_changed"),
                        Err(PageError::CursorMismatch) => Answer::reject("cursor_mismatch"),
                        Err(PageError::LimitExceeded) => Answer::reject("page_too_large"),
                        Err(PageError::CorruptReplay) => Answer::unknown("replay_unavailable"),
                    }
                }
                WireCommand::Stop {} => {
                    if !matches!(self.state, State::Running(_)) {
                        return (Answer::reject("wrong_state"), false);
                    }
                    match self.stop_actor() {
                        Ok(()) => {
                            self.state = State::Stopped;
                            match self.projection() {
                                Ok(data) => Answer::ok(data),
                                Err(code) => Answer::unknown(code),
                            }
                        }
                        Err(code) => Answer::unknown(code),
                    }
                }
                WireCommand::Resume {
                    revision,
                    head_sha256,
                } => {
                    if !matches!(self.state, State::Stopped | State::Faulted) {
                        return (Answer::reject("wrong_state"), false);
                    }
                    if revision > team_store::MAX_EVENTS as u64 || !digest(&head_sha256) {
                        return (Answer::reject("invalid_checkpoint"), false);
                    }
                    let Some(scratch) = &self.scratch else {
                        return (Answer::reject("no_store"), false);
                    };
                    let profile =
                        match OwnedProfile::open_for_resume(&scratch.profile, PROFILE, true) {
                            Ok(p) => p,
                            Err(_) => return (Answer::unknown("store_unavailable"), false),
                        };
                    let proof = match self.fixed.proof() {
                        Ok(p) => p,
                        Err(code) => return (Answer::unknown(code), false),
                    };
                    match proof.resume(profile, revision, &head_sha256, true, 2) {
                        Ok(writer) => {
                            self.state = State::Running(writer);
                            match self.projection() {
                                Ok(data) => Answer::ok(data),
                                Err(code) => {
                                    let _ = self.stop_actor();
                                    Answer::unknown(code)
                                }
                            }
                        }
                        Err(StartError::Store(AdapterError::CheckpointMismatch)) => {
                            Answer::reject("checkpoint_mismatch")
                        }
                        Err(_) => Answer::unknown("resume_unconfirmed"),
                    }
                }
                WireCommand::Shutdown {} => {
                    return (
                        match self.cleanup() {
                            Ok(()) => Answer::ok(json!({"temporaryStoreRemoved":true})),
                            Err(code) => Answer::unknown(code),
                        },
                        true,
                    )
                }
            };
            (answer, false)
        }
    }
    impl Drop for Session {
        fn drop(&mut self) {
            let _ = self.cleanup();
        }
    }
    #[cfg(test)]
    mod tests {
        use super::*;
        #[test]
        fn accepts_only_unnamed_connected_unix_stream_socketpairs() {
            use std::os::fd::AsRawFd;
            use std::os::unix::net::{UnixDatagram, UnixListener, UnixStream};
            let (left, right) = UnixStream::pair().unwrap();
            assert!(anonymous_unix_stream(left.as_raw_fd()).unwrap());
            assert!(anonymous_unix_stream(right.as_raw_fd()).unwrap());
            let (left, _) = UnixDatagram::pair().unwrap();
            assert!(!anonymous_unix_stream(left.as_raw_fd()).unwrap());
            // Generated test-only Unix path; CLI itself never opens/listens.
            let mut scratch = Scratch::create().unwrap();
            let named = scratch.root.join("named.sock");
            let listener = UnixListener::bind(&named).unwrap();
            assert!(!anonymous_unix_stream(listener.as_raw_fd()).unwrap());
            let outbound = UnixStream::connect(&named).unwrap();
            let (inbound, _) = listener.accept().unwrap();
            assert!(!anonymous_unix_stream(outbound.as_raw_fd()).unwrap());
            assert!(!anonymous_unix_stream(inbound.as_raw_fd()).unwrap());
            drop((inbound, outbound, listener));
            use std::os::linux::net::SocketAddrExt;
            use std::os::unix::net::SocketAddr;
            let abstract_name = format!("pi-v2-socket-contract-{}", std::process::id());
            let address = SocketAddr::from_abstract_name(abstract_name.as_bytes()).unwrap();
            let abstract_listener = UnixListener::bind_addr(&address).unwrap();
            let abstract_client = UnixStream::connect_addr(&address).unwrap();
            let (abstract_server, _) = abstract_listener.accept().unwrap();
            assert!(!anonymous_unix_stream(abstract_client.as_raw_fd()).unwrap());
            assert!(!anonymous_unix_stream(abstract_server.as_raw_fd()).unwrap());
            drop((abstract_client, abstract_server, abstract_listener));
            // An unbound INET socket is enough to exercise family denial;
            // no actual network connection or listener is created.
            use std::os::fd::{FromRawFd, OwnedFd};
            let raw =
                unsafe { libc::socket(libc::AF_INET, libc::SOCK_STREAM | libc::SOCK_CLOEXEC, 0) };
            if raw >= 0 {
                // SAFETY: newly created, uniquely owned socket descriptor.
                let inet = unsafe { OwnedFd::from_raw_fd(raw) };
                assert!(!anonymous_unix_stream(inet.as_raw_fd()).unwrap());
            }

            scratch.clean().unwrap();
        }
        #[test]
        fn scratch_cleanup_refuses_observed_replacement_and_never_removes_sentinel() {
            let mut scratch = Scratch::create().unwrap();
            let original = scratch.root.clone();
            let parked = original.with_extension("parked");
            fs::rename(&original, &parked).unwrap();
            fs::create_dir(&original).unwrap();
            fs::write(original.join("sentinel"), b"do not delete").unwrap();
            assert_eq!(scratch.clean(), Err("cleanup_scope_changed"));
            drop(scratch);
            assert_eq!(
                fs::read(original.join("sentinel")).unwrap(),
                b"do not delete"
            );
            assert!(parked.join(PROFILE_BASENAME).is_dir());
            // Both paths are exclusively generated by this unit test; no child
            // process exists. Removal here is test cleanup, not product recovery.
            fs::remove_dir_all(&original).unwrap();
            fs::remove_dir_all(&parked).unwrap();
        }
    }
    // Exactly the same Session and bounded writer actor as the process
    // bridge. No second writer, arbitrary client command, implicit resume
    // or path. Every observed outcome must match before success is issued.
    pub(super) fn run_native(
        include_pages: bool,
    ) -> Result<(String, Option<Vec<String>>), crate::native_probe::V2ProbeError> {
        use crate::native_probe::V2ProbeError as E;
        let mut session = Session::new().map_err(|_| E::FixtureUnavailable)?;
        let result = (|| {
            let mut dispatch = |command: WireCommand, status: &str, code: Option<&str>| {
                let (answer, exit) = session.dispatch(command);
                if exit || answer.status != status || answer.code != code {
                    Err(E::ReplyLost)
                } else {
                    Ok(answer.data)
                }
            };
            let prepared = dispatch(WireCommand::Prepare {}, "reply", None)?;
            let sha = prepared["preparationSha256"].as_str().ok_or(E::ReplyLost)?;
            let initial = dispatch(
                WireCommand::Commit {
                    preparation_sha256: sha.into(),
                },
                "reply",
                None,
            )?;
            if initial["revision"] != 0 {
                return Err(E::ReplyLost);
            }
            for (step, rev) in [(Step::AdmitT1, 0), (Step::ReportT1, 1), (Step::AcceptT1, 2)] {
                let applied = dispatch(
                    WireCommand::Apply {
                        step,
                        expected_revision: rev,
                    },
                    "reply",
                    None,
                )?;
                if applied["outcome"] != "applied" || applied["revision"] != rev + 1 {
                    return Err(E::ReplyLost);
                }
            }
            let blocked = dispatch(
                WireCommand::Apply {
                    step: Step::AdmitT4,
                    expected_revision: 3,
                },
                "rejected",
                Some("domain_rejected"),
            )?;
            if blocked["error"] != "dependency_unaccepted" {
                return Err(E::ReplyLost);
            }
            let stopped = dispatch(WireCommand::Stop {}, "reply", None)?;
            if stopped["revision"] != 3 {
                return Err(E::ReplyLost);
            }
            let head = stopped["headSha256"].as_str().ok_or(E::ReplyLost)?;
            let page_command =
                |after_revision, after_head_sha256: &str, limit| WireCommand::ReadEvents {
                    snapshot_revision: 3,
                    snapshot_head_sha256: head.into(),
                    after_revision,
                    after_head_sha256: after_head_sha256.into(),
                    limit,
                };
            // Real cursor reads from this actor's stopped, checked owned DB.
            // No fixture recreation/client cursor/second writer. New-kind
            // only; old rehearsal request still performs exactly its own path.
            let pages = if include_pages {
                dispatch(
                    WireCommand::ReadEvents {
                        snapshot_revision: 0,
                        snapshot_head_sha256: PLAN.into(),
                        after_revision: 0,
                        after_head_sha256: PLAN.into(),
                        limit: 2,
                    },
                    "rejected",
                    Some("snapshot_changed"),
                )?;
                dispatch(
                    page_command(1, PLAN, 2),
                    "rejected",
                    Some("cursor_mismatch"),
                )?;
                let first = dispatch(page_command(0, PLAN, 2), "reply", None)?;
                let first = first["pageJson"].as_str().ok_or(E::ReplyLost)?.to_owned();
                let marker: Value = serde_json::from_str(&first).map_err(|_| E::ReplyLost)?;
                if marker["nextRevision"] != 2 || marker["hasMore"] != true {
                    return Err(E::ReplyLost);
                }
                let prefix = marker["nextHeadSha256"].as_str().ok_or(E::ReplyLost)?;
                let second = dispatch(page_command(2, prefix, 2), "reply", None)?;
                let second = second["pageJson"].as_str().ok_or(E::ReplyLost)?.to_owned();
                let marker: Value = serde_json::from_str(&second).map_err(|_| E::ReplyLost)?;
                if marker["nextRevision"] != 3
                    || marker["nextHeadSha256"] != head
                    || marker["hasMore"] != false
                {
                    return Err(E::ReplyLost);
                }
                let terminal = dispatch(page_command(3, head, 1), "reply", None)?;
                let terminal: Value =
                    serde_json::from_str(terminal["pageJson"].as_str().ok_or(E::ReplyLost)?)
                        .map_err(|_| E::ReplyLost)?;
                if terminal["events"] != json!([]) || terminal["hasMore"] != false {
                    return Err(E::ReplyLost);
                }
                Some(vec![first, second])
            } else {
                None
            };
            dispatch(
                WireCommand::Resume {
                    revision: 2,
                    head_sha256: head.into(),
                },
                "rejected",
                Some("checkpoint_mismatch"),
            )?;
            let resumed = dispatch(
                WireCommand::Resume {
                    revision: 3,
                    head_sha256: head.into(),
                },
                "reply",
                None,
            )?;
            if stopped != resumed {
                return Err(E::ReplyLost);
            }
            let duplicate = dispatch(
                WireCommand::Apply {
                    step: Step::AcceptT1,
                    expected_revision: 2,
                },
                "reply",
                None,
            )?;
            if duplicate["outcome"] != "duplicate" || duplicate["revision"] != 3 {
                return Err(E::ReplyLost);
            }
            let inspected = dispatch(WireCommand::Inspect {}, "reply", None)?;
            if inspected != stopped {
                return Err(E::ReplyLost);
            }
            if let Some(ref pages) = pages {
                let again = dispatch(page_command(0, PLAN, 2), "reply", None)?;
                if again["pageJson"] != pages[0] {
                    return Err(E::ReplyLost);
                }
                let marker: Value = serde_json::from_str(&pages[0]).map_err(|_| E::ReplyLost)?;
                let prefix = marker["nextHeadSha256"].as_str().ok_or(E::ReplyLost)?;
                let again = dispatch(page_command(2, prefix, 2), "reply", None)?;
                if again["pageJson"] != pages[1] {
                    return Err(E::ReplyLost);
                }
            }
            let serialized = inspected["receiptJson"].as_str().ok_or(E::ReplyLost)?;
            if serialized.len() > crate::native_probe::MAX_V2_NATIVE_RECEIPT_BYTES
                || head != "e1d30ba5794ede47ff705c491f395c8239f917ffd8675f075f2acd21ca15a31e"
                || hash(serialized.as_bytes())
                    != "e000eaca30aaeff71b98760c46dc3d158d8dfa580a62f2e377a9c2b22731e2e8"
            {
                return Err(E::ReplyLost);
            }
            Ok((serialized.to_owned(), pages))
        })();
        // Never report success (or a definite cleanup) if actor join or
        // owned temporary root cleanup fails. No retries/fallback.
        let (answer, exit) = session.dispatch(WireCommand::Shutdown {});
        if !exit || answer.status != "reply" || answer.data["temporaryStoreRemoved"] != true {
            return Err(E::CleanupFailed);
        }
        result
    }
    pub fn main() -> i32 {
        if std::env::args_os().skip(1).collect::<Vec<_>>() != ["--synthetic-fixture"] {
            return 2;
        }
        // Only the two inherited anonymous streams, no path argument or socket listener.
        let mut frames = match Pipe::new(libc::STDIN_FILENO) {
            Ok(pipe) => Frames {
                pipe,
                buffer: Vec::new(),
            },
            Err(_) => return 2,
        };
        let out = match Pipe::new(libc::STDOUT_FILENO) {
            Ok(pipe) => pipe,
            Err(_) => return 2,
        };
        let mut session = match Session::new() {
            Ok(s) => s,
            Err(code) => {
                let _ = out.send(None, "unavailable", Answer::reject(code));
                return 1;
            }
        };
        let mut seen = BTreeSet::new();
        for _ in 0..MAX_FRAMES {
            let frame = match frames.next() {
                Ok(Some(frame)) => frame,
                Ok(None) => {
                    session.terminal(&out, "eof_before_shutdown");
                    return 1;
                }
                Err(code) => {
                    session.terminal(&out, code);
                    return 1;
                }
            };
            let request: Request = match serde_json::from_slice(&frame) {
                Ok(r) => r,
                Err(_) => {
                    if out
                        .send(None, session.phase(), Answer::reject("invalid_wire"))
                        .is_err()
                    {
                        return 1;
                    }
                    continue;
                }
            };
            if request.schema_version != 2 || !request_id(&request.request_id) {
                if out
                    .send(None, session.phase(), Answer::reject("invalid_frame"))
                    .is_err()
                {
                    return 1;
                }
                continue;
            }
            let id = &request.request_id;
            if !seen.insert(id.clone()) {
                if out
                    .send(
                        Some(id),
                        session.phase(),
                        Answer::reject("duplicate_request_id"),
                    )
                    .is_err()
                {
                    return 1;
                }
                continue;
            }
            if !request.scope.matches() {
                if out
                    .send(Some(id), session.phase(), Answer::reject("scope_mismatch"))
                    .is_err()
                {
                    return 1;
                }
                continue;
            }
            let (answer, exit) = session.dispatch(request.command);
            let success = answer.status == "reply";
            let phase = if exit && success {
                "closed"
            } else {
                session.phase()
            };
            if out.send(Some(id), phase, answer).is_err() {
                return 1;
            }
            if exit {
                return if success { 0 } else { 1 };
            }
        }
        session.terminal(&out, "frame_limit");
        1
    }
}

#[cfg(target_os = "linux")]
pub fn run_cli() -> i32 {
    linux::main()
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct NativeRequest {
    schema_version: u16,
    kind: String,
    request_id: String,
    fixture_id: String,
    team_id: String,
    incarnation_id: String,
    plan_sha256: String,
    reviewed_snapshot_sha256: String,
}

/// Separate response type so adding native session event pages cannot
/// alter the older V1/V2 command probe's wire representation.
#[derive(Debug, PartialEq, Eq, serde::Serialize)]
#[serde(
    tag = "status",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum NativeSessionReply {
    Reply {
        request_id: String,
        serialized: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        event_pages: Option<Vec<String>>,
    },
    Rejected {
        code: crate::native_probe::V2ProbeError,
    },
}

/// Only a fixed synthetic session lifecycle. Desktop must enforce its separate
/// development feature, edition, exact root, runner and opt-in gates first.
pub fn run_native_probe(frame: &[u8]) -> NativeSessionReply {
    use crate::native_probe::V2ProbeError as E;
    use NativeSessionReply as R;
    let reject = |code| R::Rejected { code };
    if frame.len() > 4096 {
        return reject(E::FrameTooLarge);
    }
    let Ok(request) = serde_json::from_slice::<NativeRequest>(frame) else {
        return reject(E::InvalidFrame);
    };
    if request.schema_version != 2
        || !matches!(
            request.kind.as_str(),
            "synthetic-v2-session-rehearsal" | "synthetic-v2-session-event-rehearsal"
        )
        || request.request_id.is_empty()
        || request.request_id.len() > 64
        || !request
            .request_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    {
        return reject(E::InvalidFrame);
    }
    if request.fixture_id != "fixture-ingress-dag"
        || request.team_id != "fixture-ingress-dag:v2-team"
        || request.incarnation_id != "fixture-ingress-dag:v2-inc:review-01"
        || request.plan_sha256 != "8752a1581a149760b527ba45a3e062400e5342429ff277d8269635d3a14e6c79"
        || request.reviewed_snapshot_sha256
            != "d1aaf9d41c935e9b2866966ffe17113e73a83ea5b01e85c9e7ea0b40025cf202"
    {
        return reject(E::ScopeMismatch);
    }
    #[cfg(target_os = "linux")]
    {
        match linux::run_native(request.kind == "synthetic-v2-session-event-rehearsal") {
            Ok((serialized, event_pages)) => {
                let reply = R::Reply {
                    request_id: request.request_id,
                    serialized,
                    event_pages,
                };
                if serde_json::to_vec(&reply).is_ok_and(|bytes| {
                    bytes.len() <= crate::native_probe::MAX_V2_NATIVE_RECEIPT_BYTES
                }) {
                    reply
                } else {
                    reject(E::ReplyLost)
                }
            }
            Err(code) => reject(code),
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        reject(E::UnsupportedPlatform)
    }
}

#[cfg(test)]
mod native_tests {
    use super::*;
    use crate::native_probe::V2ProbeError as E;
    use serde_json::json;
    use NativeSessionReply as R;

    fn request() -> serde_json::Value {
        json!({"schemaVersion":2,"kind":"synthetic-v2-session-rehearsal","requestId":"native-session-q",
            "fixtureId":"fixture-ingress-dag","teamId":"fixture-ingress-dag:v2-team",
            "incarnationId":"fixture-ingress-dag:v2-inc:review-01",
            "planSha256":"8752a1581a149760b527ba45a3e062400e5342429ff277d8269635d3a14e6c79",
            "reviewedSnapshotSha256":"d1aaf9d41c935e9b2866966ffe17113e73a83ea5b01e85c9e7ea0b40025cf202"})
    }

    #[test]
    fn native_session_rejects_paths_commands_schema_scope_and_oversize() {
        for (key, value, code) in [
            ("path", json!("/invalid"), E::InvalidFrame),
            ("commands", json!([]), E::InvalidFrame),
            ("schemaVersion", json!(1), E::InvalidFrame),
            ("requestId", json!("bad / id"), E::InvalidFrame),
            ("reviewedSnapshotSha256", json!("wrong"), E::ScopeMismatch),
            ("incarnationId", json!("wrong"), E::ScopeMismatch),
        ] {
            let mut req = request();
            req[key] = value;
            assert_eq!(
                run_native_probe(req.to_string().as_bytes()),
                R::Rejected { code }
            );
        }
        assert_eq!(
            run_native_probe(&[b'x'; 4097]),
            R::Rejected {
                code: E::FrameTooLarge
            }
        );
        let duplicate = request()
            .to_string()
            .replacen('{', "{\"schemaVersion\":2,", 1);
        assert_eq!(
            run_native_probe(duplicate.as_bytes()),
            R::Rejected {
                code: E::InvalidFrame
            }
        );
    }

    #[test]
    fn native_session_actual_actor_review_resume_and_replay() {
        let request = request();
        let actual = run_native_probe(request.to_string().as_bytes());
        #[cfg(target_os = "linux")]
        assert_eq!(
            serde_json::to_value(&actual)
                .unwrap()
                .as_object()
                .unwrap()
                .keys()
                .collect::<Vec<_>>(),
            vec!["requestId", "serialized", "status"],
            "old rehearsal wire shape remains exact, without eventPages",
        );
        #[cfg(not(target_os = "linux"))]
        assert_eq!(
            actual,
            R::Rejected {
                code: E::UnsupportedPlatform
            }
        );
        #[cfg(target_os = "linux")]
        {
            let R::Reply {
                request_id,
                serialized,
                event_pages: None,
            } = actual
            else {
                panic!("native session: {actual:?}")
            };
            assert_eq!(request_id, "native-session-q");
            let parsed: serde_json::Value = serde_json::from_str(&serialized).unwrap();
            assert_eq!(parsed["revision"], 3);
            assert_eq!(parsed["events"].as_array().unwrap().len(), 3);
            assert_eq!(parsed["executionAuthorized"], false);
            assert_eq!(parsed["occupiedSlots"], 0);
            assert_eq!(
                parsed["headSha256"],
                "e1d30ba5794ede47ff705c491f395c8239f917ffd8675f075f2acd21ca15a31e"
            );
            use sha2::{Digest, Sha256};
            assert_eq!(
                format!("{:x}", Sha256::digest(serialized.as_bytes())),
                "e000eaca30aaeff71b98760c46dc3d158d8dfa580a62f2e377a9c2b22731e2e8"
            );
            assert_eq!(parsed["importAuthorized"], false);
        }
    }
    #[test]
    fn native_session_event_pages_from_real_stopped_and_resumed_store() {
        let mut request = request();
        request["kind"] = json!("synthetic-v2-session-event-rehearsal");
        for (key, value, code) in [
            ("path", json!("/not-a-fixture"), E::InvalidFrame),
            ("cursor", json!({}), E::InvalidFrame),
            ("commands", json!([]), E::InvalidFrame),
            ("reviewedSnapshotSha256", json!("wrong"), E::ScopeMismatch),
        ] {
            let mut invalid = request.clone();
            invalid[key] = value;
            assert_eq!(
                run_native_probe(invalid.to_string().as_bytes()),
                R::Rejected { code }
            );
        }
        let actual = run_native_probe(request.to_string().as_bytes());
        #[cfg(not(target_os = "linux"))]
        assert_eq!(
            actual,
            R::Rejected {
                code: E::UnsupportedPlatform
            }
        );
        #[cfg(target_os = "linux")]
        {
            let R::Reply {
                request_id,
                serialized,
                event_pages: Some(pages),
            } = actual
            else {
                panic!("actual session pages: {actual:?}")
            };
            assert_eq!(request_id, "native-session-q");
            assert_eq!(pages.len(), 2);
            let receipt: serde_json::Value = serde_json::from_str(&serialized).unwrap();
            let first: serde_json::Value = serde_json::from_str(&pages[0]).unwrap();
            let second: serde_json::Value = serde_json::from_str(&pages[1]).unwrap();
            assert_eq!(
                first["events"],
                json!([receipt["events"][0], receipt["events"][1]])
            );
            assert_eq!(second["events"], json!([receipt["events"][2]]));
            assert_eq!(first["hasMore"], true);
            assert_eq!(second["hasMore"], false);
            assert_eq!(second["nextHeadSha256"], receipt["headSha256"]);
            let fixture: serde_json::Value = serde_json::from_str(include_str!(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../../../tests/fixtures/synthetic-v2-session-event-pages.json"
            )))
            .unwrap();
            assert_eq!(fixture["eventPages"], json!(pages));
        }
    }
}
