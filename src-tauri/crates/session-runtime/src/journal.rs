//! Private synthetic fixture journal. No production path parameters or
//! exported writer. All successful receipts follow checked durable COMMIT.
#[cfg(not(unix))]
pub(super) fn run_synthetic_fixture() -> Result<super::Projection, super::Error> {
    Err(super::Error::StoreUnavailable)
}

#[cfg(unix)]
mod unix {
    use super::super::*;
    use rusqlite::{params, Connection, OpenFlags, Transaction, TransactionBehavior};
    use std::{
        fs::{self, DirBuilder, Metadata, OpenOptions},
        io::Read,
        os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
        path::{Path, PathBuf},
        sync::atomic::{AtomicU64, Ordering},
        time::{Duration, SystemTime, UNIX_EPOCH},
    };

    const APP_ID: i64 = 0x50535231; // PSR1; unrelated SQLite database must refuse
    const GENESIS_SQL:&str="CREATE TABLE run_genesis (singleton INTEGER PRIMARY KEY CHECK(singleton=1), session_id TEXT NOT NULL, incarnation_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>=0), head TEXT NOT NULL) STRICT";
    const EVENTS_SQL:&str="CREATE TABLE run_events (revision INTEGER PRIMARY KEY CHECK(revision>0), request_id TEXT NOT NULL UNIQUE, payload TEXT NOT NULL, head TEXT NOT NULL) STRICT";
    const MAX_DB: i64 = 16 * 1024 * 1024;
    fn sql<T>(result: rusqlite::Result<T>) -> Result<T, Error> {
        result.map_err(|_| Error::StoreUnavailable)
    }
    fn io<T>(result: std::io::Result<T>) -> Result<T, Error> {
        result.map_err(|_| Error::StoreUnavailable)
    }
    pub(crate) fn metadata(path: &Path) -> Result<Metadata, Error> {
        let m = io(fs::symlink_metadata(path))?;
        if !m.is_file() || m.nlink() != 1 || m.len() > MAX_DB as u64 {
            return Err(Error::StoreUnavailable);
        }
        Ok(m)
    }
    pub(crate) fn same_identity(path: &Path, expected: &Metadata) -> Result<(), Error> {
        let current = metadata(path)?;
        if current.dev() != expected.dev() || current.ino() != expected.ino() {
            return Err(Error::StoreUnavailable);
        }
        Ok(())
    }
    fn check_header(path: &Path, original: &Metadata) -> Result<(), Error> {
        let mut bytes = [0u8; 100];
        let mut options = OpenOptions::new();
        options.read(true);
        #[cfg(target_os = "linux")]
        options.custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC);
        let mut opened = io(options.open(path))?;
        let actual = io(opened.metadata())?;
        if !actual.is_file()
            || actual.nlink() != 1
            || actual.dev() != original.dev()
            || actual.ino() != original.ino()
            || actual.len() > MAX_DB as u64
        {
            return Err(Error::StoreUnavailable);
        }
        opened
            .read_exact(&mut bytes)
            .map_err(|_| Error::CorruptStore)?;
        if &bytes[..16] != b"SQLite format 3\0"
            || bytes[18..20] != [1, 1]
            || i32::from_be_bytes(bytes[60..64].try_into().unwrap()) != 1
            || i32::from_be_bytes(bytes[68..72].try_into().unwrap()) as i64 != APP_ID
        {
            return Err(Error::CorruptStore);
        }
        same_identity(path, original)
    }
    pub(crate) fn connect(path: &Path) -> Result<Connection, Error> {
        let conn = sql(Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
        ))?;
        sql(conn.busy_timeout(Duration::from_secs(2)))?;
        sql(conn.pragma_update(None, "trusted_schema", false))?;
        sql(conn.pragma_update(None, "synchronous", "FULL"))?;
        Ok(conn)
    }
    fn verify_format(tx: &Transaction<'_>) -> Result<(), Error> {
        let app: i64 = sql(tx.pragma_query_value(None, "application_id", |r| r.get(0)))?;
        let version: i64 = sql(tx.pragma_query_value(None, "user_version", |r| r.get(0)))?;
        let mode: String = sql(tx.pragma_query_value(None, "journal_mode", |r| r.get(0)))?;
        let sync: i64 = sql(tx.pragma_query_value(None, "synchronous", |r| r.get(0)))?;
        let pages: i64 = sql(tx.pragma_query_value(None, "page_count", |r| r.get(0)))?;
        let page_size: i64 = sql(tx.pragma_query_value(None, "page_size", |r| r.get(0)))?;
        if app != APP_ID
            || version != 1
            || mode != "delete"
            || sync != 2
            || pages < 1
            || page_size < 1
            || pages.checked_mul(page_size).is_none_or(|n| n > MAX_DB)
        {
            return Err(Error::CorruptStore);
        }
        // Refuse unexpected table, trigger, view, index or oversized schema.
        let mut q=sql(tx.prepare("SELECT CASE WHEN length(type)<=32 THEN type END, CASE WHEN length(name)<=256 THEN name END, CASE WHEN length(tbl_name)<=256 THEN tbl_name END, CASE WHEN length(CAST(sql AS BLOB))<=4096 THEN sql END, sql IS NULL FROM sqlite_schema ORDER BY name LIMIT 4"))?;
        let mut rows = sql(q.query([]))?;
        let mut found = Vec::new();
        while let Some(r) = sql(rows.next())? {
            let kind: Option<String> = sql(r.get(0))?;
            let name: Option<String> = sql(r.get(1))?;
            let table: Option<String> = sql(r.get(2))?;
            let ddl: Option<String> = sql(r.get(3))?;
            let null_ddl: bool = sql(r.get(4))?;
            let item = match (
                kind.as_deref(),
                name.as_deref(),
                table.as_deref(),
                ddl.as_deref(),
                null_ddl,
            ) {
                (
                    Some("table"),
                    Some("run_genesis"),
                    Some("run_genesis"),
                    Some(GENESIS_SQL),
                    false,
                ) => "genesis",
                (
                    Some("table"),
                    Some("run_events"),
                    Some("run_events"),
                    Some(EVENTS_SQL),
                    false,
                ) => "events",
                (
                    Some("index"),
                    Some("sqlite_autoindex_run_events_1"),
                    Some("run_events"),
                    None,
                    true,
                ) => "index",
                _ => return Err(Error::CorruptStore),
            };
            found.push(item);
        }
        found.sort_unstable();
        if found != ["events", "genesis", "index"] {
            return Err(Error::CorruptStore);
        }
        Ok(())
    }
    fn replay(tx: &Transaction<'_>, scope: &Scope) -> Result<(State, usize), Error> {
        verify_format(tx)?;
        let mut q=sql(tx.prepare("SELECT singleton, CASE WHEN length(CAST(session_id AS BLOB))<=128 THEN session_id END, CASE WHEN length(CAST(incarnation_id AS BLOB))<=128 THEN incarnation_id END, revision, CASE WHEN length(head)=64 THEN head END FROM run_genesis LIMIT 2"))?;
        let mut rows = sql(q.query([]))?;
        let r = sql(rows.next())?.ok_or(Error::CorruptStore)?;
        let singleton: i64 = sql(r.get(0))?;
        let session_id: Option<String> = sql(r.get(1))?;
        let incarnation_id: Option<String> = sql(r.get(2))?;
        let revision: i64 = sql(r.get(3))?;
        let head: Option<String> = sql(r.get(4))?;
        if singleton != 1
            || revision < 0
            || revision > MAX_EVENTS as i64
            || !head.as_deref().is_some_and(digest)
            || sql(rows.next())?.is_some()
        {
            return Err(Error::CorruptStore);
        }
        if session_id.as_deref() != Some(&scope.session_id)
            || incarnation_id.as_deref() != Some(&scope.incarnation_id)
        {
            return Err(Error::WrongScope);
        }
        let mut state = State::new(scope)?;
        let mut bytes = 0usize;
        let mut q=sql(tx.prepare("SELECT revision, CASE WHEN length(CAST(request_id AS BLOB))<=128 THEN request_id END, CASE WHEN length(CAST(payload AS BLOB))<=8192 THEN payload END, CASE WHEN length(head)=64 THEN head END FROM run_events ORDER BY revision LIMIT 2049"))?;
        let mut rows = sql(q.query([]))?;
        while let Some(r) = sql(rows.next())? {
            let n: i64 = sql(r.get(0))?;
            let request_id: Option<String> = sql(r.get(1))?;
            let payload: Option<String> = sql(r.get(2))?;
            let stored_head: Option<String> = sql(r.get(3))?;
            let payload = payload.ok_or(Error::CorruptStore)?;
            bytes = bytes
                .checked_add(payload.len())
                .filter(|x| *x <= MAX_LOG_BYTES)
                .ok_or(Error::CorruptStore)?;
            let event: Event = serde_json::from_str(&payload).map_err(|_| Error::CorruptStore)?;
            if n < 1
                || n as u64 != state.projection.revision + 1
                || event.revision != n as u64
                || request_id.as_deref() != Some(&event.envelope.request_id)
                || canonical(&event)? != payload
            {
                return Err(Error::CorruptStore);
            }
            let (result, replayed) = state
                .apply(event.envelope.clone())
                .map_err(|_| Error::CorruptStore)?;
            if result
                != (Receipt::Applied {
                    revision: event.revision,
                })
                || replayed.as_ref() != Some(&event)
                || stored_head.as_deref() != Some(&state.projection.head_sha256)
            {
                return Err(Error::CorruptStore);
            }
        }
        if state.projection.revision != revision as u64
            || head.as_deref() != Some(&state.projection.head_sha256)
        {
            return Err(Error::CorruptStore);
        }
        Ok((state, bytes))
    }
    struct Store {
        connection: Option<Connection>,
        scope: Scope,
        path: PathBuf,
        original: Metadata,
    }
    impl Store {
        fn create(path: &Path, scope: Scope) -> Result<Self, Error> {
            validate_scope(&scope)?;
            let file = io(OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(path))?;
            let original = io(file.metadata())?;
            same_identity(path, &original)?;
            let mut connection = connect(path)?;
            let tx = sql(connection.transaction_with_behavior(TransactionBehavior::Immediate))?;
            sql(tx.pragma_update(None, "application_id", APP_ID))?;
            sql(tx.pragma_update(None, "user_version", 1))?;
            sql(tx.execute_batch(&format!("{GENESIS_SQL};{EVENTS_SQL};")))?;
            sql(tx.execute(
                "INSERT INTO run_genesis VALUES(1,?1,?2,0,?3)",
                params![
                    scope.session_id,
                    scope.incarnation_id,
                    genesis_head(&scope)?
                ],
            ))?;
            tx.commit().map_err(|_| Error::OutcomeUnknown)?;
            let mut store = Self {
                connection: Some(connection),
                scope,
                path: path.to_owned(),
                original,
            };
            store.inspect()?;
            Ok(store)
        }
        fn open(path: &Path, scope: Scope) -> Result<Self, Error> {
            validate_scope(&scope)?;
            let original = metadata(path)?;
            Self::open_pinned(path, scope, &original)
        }
        fn open_pinned(path: &Path, scope: Scope, expected: &Metadata) -> Result<Self, Error> {
            validate_scope(&scope)?;
            same_identity(path, expected).map_err(|_| Error::OutcomeUnknown)?;
            check_header(path, expected)?;
            let connection = connect(path)?;
            same_identity(path, expected).map_err(|_| Error::OutcomeUnknown)?;
            let original = expected.clone();
            let mut store = Self {
                connection: Some(connection),
                scope,
                path: path.to_owned(),
                original,
            };
            store.inspect()?;
            Ok(store)
        }
        fn checked<T>(
            &mut self,
            behavior: TransactionBehavior,
            work: impl FnOnce(&Transaction<'_>, &Scope) -> Result<T, Error>,
        ) -> Result<T, Error> {
            // This is the trusted generated fixture's path identity, not a
            // production filesystem capability against hostile same-UID ABA.
            if same_identity(&self.path, &self.original).is_err() {
                self.connection.take();
                return Err(Error::OutcomeUnknown);
            }
            fn run<T>(
                connection: &mut Connection,
                scope: &Scope,
                behavior: TransactionBehavior,
                work: impl FnOnce(&Transaction<'_>, &Scope) -> Result<T, Error>,
            ) -> Result<T, Error> {
                if !connection.is_autocommit() {
                    return Err(Error::OutcomeUnknown);
                }
                let result = match connection.transaction_with_behavior(behavior) {
                    Ok(tx) => match work(&tx, scope) {
                        Ok(value) => tx
                            .commit()
                            .map(|_| value)
                            .map_err(|_| Error::OutcomeUnknown),
                        Err(error) => match tx.finish() {
                            Ok(()) => Err(error),
                            Err(_) => Err(Error::OutcomeUnknown),
                        },
                    },
                    Err(_) => Err(Error::StoreUnavailable),
                };
                if !connection.is_autocommit() {
                    return Err(Error::OutcomeUnknown);
                }
                result
            }
            let result = run(
                self.connection.as_mut().ok_or(Error::OutcomeUnknown)?,
                &self.scope,
                behavior,
                work,
            );
            if result.as_ref().err() == Some(&Error::OutcomeUnknown)
                || same_identity(&self.path, &self.original).is_err()
            {
                self.connection.take();
                return Err(Error::OutcomeUnknown);
            }
            if result.as_ref().err() == Some(&Error::CorruptStore) {
                self.connection.take();
            }
            result
        }
        fn inspect(&mut self) -> Result<Projection, Error> {
            self.checked(TransactionBehavior::Deferred, |tx, scope| {
                let (state, _) = replay(tx, scope)?;
                Ok(state.projection)
            })
        }
        fn apply(&mut self, e: Envelope) -> Result<Receipt, Error> {
            // Validate bounded typed envelope before starting a transaction.
            validate_envelope(&e)?;
            self.checked(TransactionBehavior::Immediate,|tx,scope|{
                let(mut state,bytes)=replay(tx,scope)?;
                let (receipt,event)=state.apply(e)?;
                if let Some(event)=event{
                    let payload=canonical(&event)?;
                    if payload.len()>MAX_COMMAND_BYTES||bytes.checked_add(payload.len()).is_none_or(|n|n>MAX_LOG_BYTES){return Err(Error::LimitExceeded);}
                    sql(tx.execute("INSERT INTO run_events VALUES(?1,?2,?3,?4)",params![event.revision as i64,event.envelope.request_id,payload,state.projection.head_sha256]))?;
                    if sql(tx.execute("UPDATE run_genesis SET revision=?1,head=?2 WHERE singleton=1 AND revision=?3",params![event.revision as i64,state.projection.head_sha256,(event.revision-1) as i64]))?!=1{return Err(Error::CorruptStore);}
                }
                Ok(receipt)
            })
        }
    }

    #[cfg(target_os = "linux")]
    fn inspect_existing(
        path: &Path,
        scope: &Scope,
        original: &Metadata,
    ) -> Result<Projection, Error> {
        same_identity(path, original).map_err(|_| Error::OutcomeUnknown)?;
        check_header(path, original)?;
        let mut connection = sql(Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NOFOLLOW,
        ))?;
        sql(connection.busy_timeout(Duration::from_secs(2)))?;
        sql(connection.pragma_update(None, "trusted_schema", false))?;
        // Connection-local setting, never writes the read-only database.
        sql(connection.pragma_update(None, "synchronous", "FULL"))?;
        same_identity(path, original).map_err(|_| Error::OutcomeUnknown)?;
        let tx = sql(connection.transaction_with_behavior(TransactionBehavior::Deferred))?;
        let result = replay(&tx, scope).map(|(state, _)| state.projection);
        match tx.finish() {
            Ok(()) => {}
            Err(_) => return Err(Error::StoreUnavailable),
        }
        same_identity(path, original).map_err(|_| Error::OutcomeUnknown)?;
        result
    }

    /// Exclusive synthetic session transport state. Does not expose path or
    /// Store to the caller; no external worker, model or active app owner.
    #[cfg(target_os = "linux")]
    pub(crate) struct SyntheticSession {
        scratch: Option<Scratch>,
        store: Option<Store>,
        phase: &'static str,
    }
    #[cfg(target_os = "linux")]
    impl SyntheticSession {
        pub(crate) fn new() -> Self {
            Self {
                scratch: None,
                store: None,
                phase: "fresh",
            }
        }
        pub(crate) fn phase(&self) -> &'static str {
            self.phase
        }
        fn fault(&mut self) {
            self.store.take();
            self.phase = "faulted";
        }
        pub(crate) fn open(&mut self) -> Result<Projection, Error> {
            if self.phase != "fresh" {
                return Err(Error::InvalidTransition);
            }
            let mut scratch = Scratch::create()?;
            let path = scratch.path();
            scratch.require_database_pin = true;
            self.scratch = Some(scratch);
            match Store::create(&path, fixture_scope()) {
                Ok(mut store) => {
                    if self
                        .scratch
                        .as_mut()
                        .ok_or(Error::OutcomeUnknown)?
                        .pin_database(&store.original)
                        .is_err()
                    {
                        drop(store);
                        self.fault();
                        return Err(Error::OutcomeUnknown);
                    }
                    match store.inspect() {
                        Ok(p) => {
                            self.store = Some(store);
                            self.phase = "open";
                            Ok(p)
                        }
                        Err(_) => {
                            drop(store);
                            self.fault();
                            Err(Error::OutcomeUnknown)
                        }
                    }
                }
                Err(e) => {
                    self.fault();
                    Err(e)
                }
            }
        }
        pub(crate) fn apply(&mut self, e: Envelope) -> Result<(Receipt, Projection), Error> {
            if self.phase != "open" {
                return Err(Error::InvalidTransition);
            }
            let result = self.store.as_mut().ok_or(Error::OutcomeUnknown)?.apply(e);
            match result {
                Ok(r) => match self.store.as_mut().ok_or(Error::OutcomeUnknown)?.inspect() {
                    Ok(p) => Ok((r, p)),
                    Err(_) => {
                        self.fault();
                        Err(Error::OutcomeUnknown)
                    }
                },
                Err(e @ (Error::OutcomeUnknown | Error::CorruptStore)) => {
                    self.fault();
                    Err(e)
                }
                Err(e) => Err(e),
            }
        }
        pub(crate) fn inspect(&mut self) -> Result<Projection, Error> {
            let result = match self.phase {
                "open" => self.store.as_mut().ok_or(Error::OutcomeUnknown)?.inspect(),
                "stopped" | "faulted" => {
                    let scratch = self.scratch.as_ref().ok_or(Error::StoreUnavailable)?;
                    match scratch.pinned_database.as_ref() {
                        Some(original) => {
                            inspect_existing(&scratch.path(), &fixture_scope(), original)
                        }
                        None => Err(Error::OutcomeUnknown),
                    }
                }
                _ => Err(Error::InvalidTransition),
            };
            if matches!(result, Err(Error::OutcomeUnknown | Error::CorruptStore)) {
                self.fault();
            }
            result
        }
        pub(crate) fn stop(&mut self) -> Result<Projection, Error> {
            if self.phase != "open" {
                return Err(Error::InvalidTransition);
            }
            let p = self.inspect()?;
            self.store.take();
            self.phase = "stopped";
            Ok(p)
        }
        pub(crate) fn resume(&mut self, revision: u64, head: &str) -> Result<Projection, Error> {
            if !matches!(self.phase, "stopped" | "faulted") {
                return Err(Error::InvalidTransition);
            }
            if revision > MAX_EVENTS || !digest(head) {
                return Err(Error::InvalidIdentity);
            }
            let before = self.inspect()?;
            if before.revision != revision || before.head_sha256 != head {
                return Err(Error::RevisionConflict);
            }
            let scratch = self.scratch.as_ref().ok_or(Error::StoreUnavailable)?;
            let expected = scratch
                .pinned_database
                .as_ref()
                .ok_or(Error::OutcomeUnknown)?;
            let mut store = match Store::open_pinned(&scratch.path(), fixture_scope(), expected) {
                Ok(store) => store,
                Err(e @ (Error::OutcomeUnknown | Error::CorruptStore)) => {
                    self.fault();
                    return Err(e);
                }
                Err(e) => return Err(e),
            };
            let after = match store.inspect() {
                Ok(p) => p,
                Err(e @ (Error::OutcomeUnknown | Error::CorruptStore)) => {
                    self.fault();
                    return Err(e);
                }
                Err(e) => return Err(e),
            };
            if before != after {
                return Err(Error::RevisionConflict);
            }
            self.store = Some(store);
            self.phase = "open";
            Ok(after)
        }
        pub(crate) fn shutdown(&mut self) -> Result<(), Error> {
            self.store.take();
            if let Some(scratch) = self.scratch.as_mut() {
                if scratch.cleanup().is_err() {
                    self.phase = "faulted";
                    return Err(Error::CleanupFailed);
                }
            }
            self.phase = "closed";
            Ok(())
        }
    }
    #[cfg(target_os = "linux")]
    impl Drop for SyntheticSession {
        fn drop(&mut self) {
            let _ = self.shutdown();
        }
    }

    pub(crate) struct Scratch {
        root: PathBuf,
        identity: Metadata,
        cleaned: bool,
        // Opt-in for the run transport. A successful owner admission pins
        // its exact file for the lifetime of this generated directory.
        require_database_pin: bool,
        pinned_database: Option<Metadata>,
    }
    impl Scratch {
        pub(crate) fn create() -> Result<Self, Error> {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let nonce = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_err(|_| Error::StoreUnavailable)?
                .as_nanos();
            // Fixed system temporary parent, no HOME or client paths.
            let root = io(fs::canonicalize("/tmp"))?.join(format!(
                "pi-session-runtime-fixture-{}-{nonce}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            io(DirBuilder::new().mode(0o700).create(&root))?;
            let identity = io(fs::symlink_metadata(&root))?;
            if !identity.is_dir() {
                return Err(Error::StoreUnavailable);
            }
            Ok(Self {
                root,
                identity,
                cleaned: false,
                require_database_pin: false,
                pinned_database: None,
            })
        }
        pub(crate) fn path(&self) -> PathBuf {
            self.root.join("runs.sqlite")
        }
        #[cfg(target_os = "linux")]
        fn pin_database(&mut self, expected: &Metadata) -> Result<(), Error> {
            if !self.require_database_pin || self.pinned_database.is_some() {
                return Err(Error::OutcomeUnknown);
            }
            same_identity(&self.path(), expected).map_err(|_| Error::OutcomeUnknown)?;
            self.pinned_database = Some(expected.clone());
            Ok(())
        }
        pub(crate) fn cleanup(&mut self) -> Result<(), Error> {
            if self.cleaned {
                return Ok(());
            }
            let now = fs::symlink_metadata(&self.root).map_err(|_| Error::CleanupFailed)?;
            if !now.is_dir() || now.dev() != self.identity.dev() || now.ino() != self.identity.ino()
            {
                return Err(Error::CleanupFailed);
            }
            // Run transport must never unlink a replacement or claim cleanup
            // of an unverified admission. If no DB ever appeared, the empty
            // directory can still be removed. Scratch's preexisting callers
            // retain their current cleanup behavior.
            if self.require_database_pin {
                match &self.pinned_database {
                    Some(original) => {
                        same_identity(&self.path(), original).map_err(|_| Error::CleanupFailed)?
                    }
                    None => match fs::symlink_metadata(self.path()) {
                        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                        _ => return Err(Error::CleanupFailed),
                    },
                }
            }
            // Only known generated DB, never recursive or arbitrary cleanup.
            match fs::remove_file(self.path()) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => return Err(Error::CleanupFailed),
            }
            fs::remove_dir(&self.root).map_err(|_| Error::CleanupFailed)?;
            self.cleaned = true;
            Ok(())
        }
    }
    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = self.cleanup();
        }
    }
    fn fixture_scope() -> Scope {
        Scope {
            session_id: "fixture-session".into(),
            incarnation_id: "fixture-incarnation".into(),
        }
    }
    fn envelope(
        scope: &Scope,
        revision: u64,
        request: &str,
        run: &str,
        attempt: &str,
        command: Command,
    ) -> Envelope {
        Envelope {
            schema_version: 1,
            scope: scope.clone(),
            request_id: request.into(),
            expected_revision: revision,
            run_id: run.into(),
            attempt_id: attempt.into(),
            command,
        }
    }
    fn admit() -> Command {
        Command::Admit {
            input_sha256: "a".repeat(64),
        }
    }
    fn expect_applied(store: &mut Store, e: Envelope, revision: u64) -> Result<(), Error> {
        if store.apply(e)? != (Receipt::Applied { revision }) {
            return Err(Error::CorruptStore);
        }
        Ok(())
    }
    #[cfg(test)]
    mod tests {
        use super::*;
        use std::{
            sync::{Arc, Barrier},
            thread,
        };

        fn e(scope: &Scope, rev: u64, req: &str, cmd: Command) -> Envelope {
            envelope(scope, rev, req, "fixture-run", "fixture-attempt", cmd)
        }

        #[test]
        fn cancellation_intent_late_host_start_unknown_and_exact_reconciliation() {
            let mut tmp = Scratch::create().unwrap();
            let scope = fixture_scope();
            let path = tmp.path();
            let mut store = Store::create(&path, scope.clone()).unwrap();
            let admission = e(&scope, 0, "req-admit", admit());
            assert_eq!(
                store.apply(admission.clone()),
                Ok(Receipt::Applied { revision: 1 })
            );
            assert_eq!(
                store.apply(admission.clone()),
                Ok(Receipt::Duplicate { revision: 1 })
            );
            let mut changed = admission;
            changed.expected_revision = 1;
            assert_eq!(store.apply(changed), Err(Error::RequestConflict));
            assert_eq!(
                store.apply(e(
                    &scope,
                    1,
                    "false-completed",
                    Command::Settle {
                        outcome: Outcome::Completed,
                        evidence_id: "false-evidence".into()
                    }
                )),
                Err(Error::InvalidTransition)
            );
            assert_eq!(
                store.apply(e(&scope, 1, "cancel", Command::RequestCancel {})),
                Ok(Receipt::Applied { revision: 2 })
            );
            let pending = store.inspect().unwrap().active.unwrap();
            assert_eq!(pending.phase, Phase::CancelRequested);
            assert!(!pending.host_started);
            assert!(pending.cancel_requested);
            assert!(pending.settlement.is_none());
            assert_eq!(
                store.apply(e(
                    &scope,
                    2,
                    "late-start",
                    Command::ObserveHostStarted {
                        evidence_id: "real-start".into()
                    }
                )),
                Ok(Receipt::Applied { revision: 3 })
            );
            let observed = store.inspect().unwrap().active.unwrap();
            assert_eq!(observed.phase, Phase::CancelRequested);
            assert!(observed.host_started);
            assert_eq!(
                store.apply(e(
                    &scope,
                    3,
                    "not-started",
                    Command::Settle {
                        outcome: Outcome::NotStarted,
                        evidence_id: "false-not-started".into()
                    }
                )),
                Err(Error::InvalidTransition)
            );
            assert_eq!(
                store.apply(e(
                    &scope,
                    3,
                    "unknown",
                    Command::ObserveUnknown {
                        evidence_id: "unknown-receipt".into()
                    }
                )),
                Ok(Receipt::Applied { revision: 4 })
            );
            let before = store.inspect().unwrap();
            drop(store);
            let mut store = Store::open(&path, scope.clone()).unwrap();
            assert_eq!(store.inspect().unwrap(), before);
            assert_eq!(before.active.unwrap().phase, Phase::Uncertain);
            assert_eq!(
                store.apply(envelope(
                    &scope,
                    4,
                    "new",
                    "new-run",
                    "new-attempt",
                    admit()
                )),
                Err(Error::ActiveRun)
            );
            assert_eq!(
                store.apply(e(
                    &scope,
                    4,
                    "bad-settle",
                    Command::Settle {
                        outcome: Outcome::Cancelled,
                        evidence_id: "terminal".into()
                    }
                )),
                Err(Error::InvalidTransition)
            );
            assert_eq!(
                store.apply(e(
                    &scope,
                    4,
                    "reused-evidence",
                    Command::Reconcile {
                        outcome: Outcome::Completed,
                        evidence_id: "real-start".into()
                    }
                )),
                Err(Error::EvidenceConflict)
            );
            let terminal = e(
                &scope,
                4,
                "terminal",
                Command::Reconcile {
                    outcome: Outcome::Completed,
                    evidence_id: "settled-completed".into(),
                },
            );
            assert_eq!(
                store.apply(terminal.clone()),
                Ok(Receipt::Applied { revision: 5 })
            );
            let projection = store.inspect().unwrap();
            assert!(projection.active.is_none());
            let run = projection.last_settled.unwrap();
            assert_eq!(run.settlement, Some(Outcome::Completed));
            assert!(run.cancel_requested);
            assert_eq!(
                store.apply(terminal),
                Ok(Receipt::Duplicate { revision: 5 })
            );
            assert_eq!(
                store.apply(envelope(
                    &scope,
                    5,
                    "reused",
                    "new-run",
                    "fixture-attempt",
                    admit()
                )),
                Err(Error::RunReuse)
            );
            assert_eq!(
                store.apply(envelope(
                    &scope,
                    5,
                    "new",
                    "new-run",
                    "new-attempt",
                    admit()
                )),
                Ok(Receipt::Applied { revision: 6 })
            );
            assert_eq!(
                store.apply(e(
                    &scope,
                    6,
                    "old-attempt-after-reuse",
                    Command::RequestCancel {}
                )),
                Err(Error::AttemptMismatch)
            );
            assert_eq!(store.inspect().unwrap().revision, 6);
            drop(store);
            tmp.cleanup().unwrap();
        }

        #[test]
        fn concurrent_connections_exact_cas_only_one_admission_persists() {
            let mut tmp = Scratch::create().unwrap();
            let scope = fixture_scope();
            let path = tmp.path();
            drop(Store::create(&path, scope.clone()).unwrap());
            let barrier = Arc::new(Barrier::new(2));
            // Open both before starting the barrier; a failed open cannot
            // strand the other test thread waiting indefinitely.
            let stores = [
                Store::open(&path, scope.clone()).unwrap(),
                Store::open(&path, scope.clone()).unwrap(),
            ];
            let workers = stores
                .into_iter()
                .enumerate()
                .map(|(i, mut store)| {
                    let barrier = barrier.clone();
                    let scope = scope.clone();
                    thread::spawn(move || {
                        let request = envelope(
                            &scope,
                            0,
                            &format!("request-{i}"),
                            &format!("run-{i}"),
                            &format!("attempt-{i}"),
                            admit(),
                        );
                        barrier.wait();
                        let result = store.apply(request.clone());
                        (request, result)
                    })
                })
                .collect::<Vec<_>>();
            let results = workers
                .into_iter()
                .map(|w| w.join().unwrap())
                .collect::<Vec<_>>();
            assert_eq!(
                results
                    .iter()
                    .filter(|(_, r)| *r == Ok(Receipt::Applied { revision: 1 }))
                    .count(),
                1
            );
            assert_eq!(
                results
                    .iter()
                    .filter(|(_, r)| *r == Err(Error::RevisionConflict))
                    .count(),
                1
            );
            let winner = results
                .iter()
                .find(|(_, r)| r == &Ok(Receipt::Applied { revision: 1 }))
                .unwrap()
                .0
                .clone();
            let mut reopened = Store::open(&path, scope).unwrap();
            assert_eq!(
                reopened.inspect().unwrap().active.as_ref().unwrap().run_id,
                winner.run_id
            );
            assert_eq!(
                reopened.apply(winner),
                Ok(Receipt::Duplicate { revision: 1 })
            );
            assert_eq!(reopened.inspect().unwrap().revision, 1);
            drop(reopened);
            tmp.cleanup().unwrap();
        }

        #[test]
        fn wrong_scope_and_tampered_journal_are_not_accepted() {
            let mut tmp = Scratch::create().unwrap();
            let scope = fixture_scope();
            let path = tmp.path();
            let mut store = Store::create(&path, scope.clone()).unwrap();
            store.apply(e(&scope, 0, "admit", admit())).unwrap();
            drop(store);
            let mut wrong = scope.clone();
            wrong.incarnation_id = "different-incarnation".into();
            assert!(matches!(Store::open(&path, wrong), Err(Error::WrongScope)));
            let conn = connect(&path).unwrap();
            conn.execute(
                "UPDATE run_events SET head=?1 WHERE revision=1",
                params!["0".repeat(64)],
            )
            .unwrap();
            drop(conn);
            assert!(matches!(
                Store::open(&path, scope),
                Err(Error::CorruptStore)
            ));
            tmp.cleanup().unwrap();
        }

        unsafe extern "C" fn deny_commit(
            _: *mut std::ffi::c_void,
            action: std::ffi::c_int,
            value: *const std::ffi::c_char,
            _: *const std::ffi::c_char,
            _: *const std::ffi::c_char,
            _: *const std::ffi::c_char,
        ) -> std::ffi::c_int {
            if action == rusqlite::ffi::SQLITE_TRANSACTION && !value.is_null() {
                // SAFETY: SQLite supplies a NUL-terminated action for this callback.
                if unsafe { std::ffi::CStr::from_ptr(value) }.to_bytes() == b"COMMIT" {
                    return rusqlite::ffi::SQLITE_DENY;
                }
            }
            rusqlite::ffi::SQLITE_OK
        }
        #[test]
        fn actual_sqlite_commit_failure_is_unknown_and_closes_connection() {
            let mut tmp = Scratch::create().unwrap();
            let scope = fixture_scope();
            let path = tmp.path();
            let mut store = Store::create(&path, scope.clone()).unwrap();
            // SAFETY: test connection owns callback; no userdata, no unwinding.
            assert_eq!(
                unsafe {
                    rusqlite::ffi::sqlite3_set_authorizer(
                        store.connection.as_ref().unwrap().handle(),
                        Some(deny_commit),
                        std::ptr::null_mut(),
                    )
                },
                rusqlite::ffi::SQLITE_OK
            );
            let request = e(&scope, 0, "admit", admit());
            assert_eq!(store.apply(request.clone()), Err(Error::OutcomeUnknown));
            assert!(store.connection.is_none());
            assert_eq!(store.apply(request.clone()), Err(Error::OutcomeUnknown));
            drop(store);
            let mut reopened = Store::open(&path, scope).unwrap();
            assert_eq!(reopened.inspect().unwrap().revision, 0);
            // Only explicit replay-confirmed caller retry; no automatic retry.
            assert_eq!(
                reopened.apply(request),
                Ok(Receipt::Applied { revision: 1 })
            );
            drop(reopened);
            tmp.cleanup().unwrap();
        }

        static SAW_GENESIS_UPDATE: std::sync::atomic::AtomicBool =
            std::sync::atomic::AtomicBool::new(false);
        unsafe extern "C" fn deny_update_and_rollback(
            _: *mut std::ffi::c_void,
            action: std::ffi::c_int,
            value: *const std::ffi::c_char,
            _: *const std::ffi::c_char,
            _: *const std::ffi::c_char,
            _: *const std::ffi::c_char,
        ) -> std::ffi::c_int {
            if !value.is_null() {
                // SAFETY: SQLite supplies NUL-terminated strings for these
                // action arguments. Deny the genesis UPDATE after actual event
                // INSERT, and deny confirmed rollback of that transaction.
                let value = unsafe { std::ffi::CStr::from_ptr(value) }.to_bytes();
                if action == rusqlite::ffi::SQLITE_UPDATE && value == b"run_genesis" {
                    SAW_GENESIS_UPDATE.store(true, Ordering::SeqCst);
                    return rusqlite::ffi::SQLITE_DENY;
                }
                if action == rusqlite::ffi::SQLITE_TRANSACTION && value == b"ROLLBACK" {
                    return rusqlite::ffi::SQLITE_DENY;
                }
            }
            rusqlite::ffi::SQLITE_OK
        }
        #[test]
        fn durable_provider_step_requires_current_host_and_matching_request_hash() {
            let scratch = Scratch::create().unwrap();
            let scope = fixture_scope();
            let mut store = Store::create(&scratch.path(), scope.clone()).unwrap();
            store
                .apply(e(&scope, 0, "provider-admit", admit()))
                .unwrap();
            let evidence = ProviderStepEvidence {
                schema_version: 1,
                evidence_id: "fixture-step-evidence".into(),
                request_sha256: "a".repeat(64),
                receipt_sha256: "b".repeat(64),
                event_count: 5,
                disposition: ProviderStepDisposition::Finished {
                    reason: provider_stream::FinishReason::ToolUse,
                },
            };
            let command = Command::ObserveProviderStep {
                evidence: evidence.clone(),
            };
            assert_eq!(
                store.apply(e(&scope, 1, "before-host", command.clone())),
                Err(Error::InvalidTransition)
            );
            store
                .apply(e(
                    &scope,
                    1,
                    "provider-host",
                    Command::ObserveHostStarted {
                        evidence_id: "fixture-host-ready".into(),
                    },
                ))
                .unwrap();
            let wrong = ProviderStepEvidence {
                request_sha256: "0".repeat(64),
                ..evidence.clone()
            };
            assert_eq!(
                store.apply(e(
                    &scope,
                    2,
                    "wrong-request",
                    Command::ObserveProviderStep { evidence: wrong }
                )),
                Err(Error::InvalidTransition)
            );
            let mut stale = e(&scope, 2, "wrong-attempt", command.clone());
            stale.attempt_id = "fixture-old-attempt".into();
            assert_eq!(store.apply(stale), Err(Error::AttemptMismatch));
            let request = e(&scope, 2, "provider-step", command.clone());
            assert_eq!(
                store.apply(request.clone()),
                Ok(Receipt::Applied { revision: 3 })
            );
            let after = store.inspect().unwrap();
            assert_eq!(after.active.as_ref().unwrap().phase, Phase::Running);
            assert_eq!(after.active.as_ref().unwrap().provider_step, Some(evidence));
            assert_eq!(after.active.as_ref().unwrap().settlement, None);
            assert!(after.last_settled.is_none());
            assert_eq!(
                store.apply(e(&scope, 3, "step-replayed", command)),
                Err(Error::EvidenceConflict)
            );
            drop(store);
            let mut reopened = Store::open(&scratch.path(), scope.clone()).unwrap();
            assert_eq!(reopened.inspect().unwrap(), after);
            assert_eq!(
                reopened.apply(request),
                Ok(Receipt::Duplicate { revision: 3 })
            );
        }
        #[cfg(target_os = "linux")]
        #[test]
        fn stopped_transport_cannot_adopt_byte_identical_replacement_database() {
            let mut session = SyntheticSession::new();
            session.open().unwrap();
            let (_, p) = session
                .apply(e(&fixture_scope(), 0, "admit", admit()))
                .unwrap();
            assert_eq!(session.stop().unwrap(), p);
            let path = session.scratch.as_ref().unwrap().path();
            let original = metadata(&path).unwrap();
            let parked = path.with_extension("sqlite.fixture-original");
            fs::rename(&path, &parked).unwrap();
            fs::copy(&parked, &path).unwrap();
            assert!(same_identity(&path, &original).is_err());
            let inspected = session.inspect();
            let resumed = session.resume(p.revision, &p.head_sha256);
            let refused_cleanup = session.shutdown();
            assert_eq!(refused_cleanup, Err(Error::CleanupFailed));
            assert!(path.exists() && parked.exists());
            assert_eq!(session.phase(), "faulted");
            // Restore only our isolated generated fixture before asserting
            // baseline failure, so cleanup never touches unrelated paths.
            session.store.take();
            fs::remove_file(&path).unwrap();
            fs::rename(&parked, &path).unwrap();
            session.shutdown().unwrap();
            assert_eq!(inspected, Err(Error::OutcomeUnknown));
            assert_eq!(resumed, Err(Error::OutcomeUnknown));
        }
        #[cfg(target_os = "linux")]
        #[test]
        fn run_transport_confirmed_corruption_faults_owner_without_replay() {
            let mut session = SyntheticSession::new();
            session.open().unwrap();
            let (_, p) = session
                .apply(e(&fixture_scope(), 0, "admit", admit()))
                .unwrap();
            let path = session.scratch.as_ref().unwrap().path();
            let foreign = connect(&path).unwrap();
            foreign
                .execute(
                    "UPDATE run_events SET head=?1 WHERE revision=1",
                    params!["0".repeat(64)],
                )
                .unwrap();
            drop(foreign);
            assert_eq!(
                session.apply(e(
                    &fixture_scope(),
                    p.revision,
                    "cancel",
                    Command::RequestCancel {}
                )),
                Err(Error::CorruptStore)
            );
            assert_eq!(session.phase(), "faulted");
            assert!(session.store.is_none());
            assert_eq!(session.inspect(), Err(Error::CorruptStore));
            assert_eq!(
                session.resume(p.revision, &p.head_sha256),
                Err(Error::CorruptStore)
            );
            assert_eq!(session.phase(), "faulted");
            // The corrupt file is still the admitted fixture inode, so the
            // private owner may clean it up without claiming a run outcome.
            session.shutdown().unwrap();
            assert_eq!(session.phase(), "closed");
        }
        #[cfg(target_os = "linux")]
        #[test]
        fn faulted_transport_owner_requires_explicit_read_only_checkpoint_reopen() {
            let mut session = SyntheticSession::new();
            let initial = session.open().unwrap();
            let store = session.store.as_ref().unwrap();
            // SAFETY: isolated synthetic connection's test-only authorizer.
            assert_eq!(
                unsafe {
                    rusqlite::ffi::sqlite3_set_authorizer(
                        store.connection.as_ref().unwrap().handle(),
                        Some(deny_commit),
                        std::ptr::null_mut(),
                    )
                },
                rusqlite::ffi::SQLITE_OK
            );
            let request = e(&fixture_scope(), 0, "admit", admit());
            assert_eq!(session.apply(request.clone()), Err(Error::OutcomeUnknown));
            assert_eq!(session.phase(), "faulted");
            assert!(session.store.is_none());
            assert_eq!(
                session.apply(request.clone()),
                Err(Error::InvalidTransition)
            );
            assert_eq!(
                session.resume(1, &initial.head_sha256),
                Err(Error::RevisionConflict)
            );
            assert_eq!(session.phase(), "faulted");
            let replay = session.inspect().unwrap();
            assert_eq!(replay, initial);
            assert_eq!(
                session.resume(replay.revision, &replay.head_sha256),
                Ok(initial)
            );
            assert_eq!(session.phase(), "open");
            assert_eq!(
                session.apply(request).unwrap().0,
                Receipt::Applied { revision: 1 }
            );
            session.shutdown().unwrap();
            assert_eq!(session.phase(), "closed");
        }

        #[test]
        fn actual_rollback_denial_after_provisional_insert_is_not_definite_rejection() {
            let mut tmp = Scratch::create().unwrap();
            let scope = fixture_scope();
            let path = tmp.path();
            let mut store = Store::create(&path, scope.clone()).unwrap();
            // SAFETY: callback only on local generated test connection.
            assert_eq!(
                unsafe {
                    rusqlite::ffi::sqlite3_set_authorizer(
                        store.connection.as_ref().unwrap().handle(),
                        Some(deny_update_and_rollback),
                        std::ptr::null_mut(),
                    )
                },
                rusqlite::ffi::SQLITE_OK
            );
            let request = e(&scope, 0, "admit", admit());
            assert_eq!(store.apply(request.clone()), Err(Error::OutcomeUnknown));
            assert!(
                SAW_GENESIS_UPDATE.load(Ordering::SeqCst),
                "actual event insert was followed by denied genesis update"
            );
            assert!(store.connection.is_none());
            assert_eq!(store.inspect(), Err(Error::OutcomeUnknown));
            drop(store);
            let mut reopened = Store::open(&path, scope).unwrap();
            assert_eq!(reopened.inspect().unwrap().revision, 0);
            assert_eq!(
                reopened.apply(request),
                Ok(Receipt::Applied { revision: 1 })
            );
            drop(reopened);
            tmp.cleanup().unwrap();
        }

        #[test]
        fn strict_wire_rejects_malformed_duplicate_and_untrusted_payload() {
            let scope = fixture_scope();
            let e = e(&scope, 0, "admission", admit());
            let serialized = canonical(&e).unwrap();
            assert_eq!(decode_envelope(&serialized), Ok(e));
            for extra in ["{\"schemaVersion\":1,", "{\"path\":\"/forbidden\","] {
                let bad = serialized.replacen('{', extra, 1);
                assert_eq!(decode_envelope(&bad), Err(Error::InvalidWire));
            }
            let bad = serialized.replacen(
                "\"inputSha256\":",
                "\"prompt\":\"must not be accepted\",\"inputSha256\":",
                1,
            );
            assert_eq!(decode_envelope(&bad), Err(Error::InvalidWire));
            assert_eq!(
                decode_envelope(&"x".repeat(MAX_COMMAND_BYTES + 1)),
                Err(Error::LimitExceeded)
            );
        }
    }

    pub(super) fn run_synthetic_fixture() -> Result<Projection, Error> {
        let mut scratch = Scratch::create()?;
        let scope = fixture_scope();
        let path = scratch.path();
        let result = (|| {
            let mut store = Store::create(&path, scope.clone())?;
            let e = |rev, id, command| {
                envelope(
                    &scope,
                    rev,
                    id,
                    "fixture-run-one",
                    "fixture-attempt-one",
                    command,
                )
            };
            expect_applied(&mut store, e(0, "admit", admit()), 1)?;
            expect_applied(&mut store, e(1, "cancel", Command::RequestCancel {}), 2)?;
            expect_applied(
                &mut store,
                e(
                    2,
                    "late-start",
                    Command::ObserveHostStarted {
                        evidence_id: "fixture-start-receipt".into(),
                    },
                ),
                3,
            )?;
            expect_applied(
                &mut store,
                e(
                    3,
                    "lost",
                    Command::ObserveUnknown {
                        evidence_id: "fixture-unknown-receipt".into(),
                    },
                ),
                4,
            )?;
            let uncertain = store.inspect()?;
            drop(store);
            let mut store = Store::open(&path, scope.clone())?;
            if store.inspect()? != uncertain
                || uncertain
                    .active
                    .as_ref()
                    .map(|r| (&r.phase, r.host_started, r.cancel_requested))
                    != Some((&Phase::Uncertain, true, true))
            {
                return Err(Error::CorruptStore);
            }
            let new = envelope(
                &scope,
                4,
                "too-early",
                "fixture-run-two",
                "fixture-attempt-two",
                admit(),
            );
            if store.apply(new) != Err(Error::ActiveRun) {
                return Err(Error::CorruptStore);
            }
            let reconcile = e(
                4,
                "reconcile",
                Command::Reconcile {
                    outcome: Outcome::Completed,
                    evidence_id: "fixture-terminal-receipt".into(),
                },
            );
            expect_applied(&mut store, reconcile.clone(), 5)?;
            if store.apply(reconcile)? != (Receipt::Duplicate { revision: 5 }) {
                return Err(Error::CorruptStore);
            }
            expect_applied(
                &mut store,
                envelope(
                    &scope,
                    5,
                    "admit-two",
                    "fixture-run-two",
                    "fixture-attempt-two",
                    admit(),
                ),
                6,
            )?;
            expect_applied(
                &mut store,
                envelope(
                    &scope,
                    6,
                    "not-started",
                    "fixture-run-two",
                    "fixture-attempt-two",
                    Command::Settle {
                        outcome: Outcome::NotStarted,
                        evidence_id: "fixture-not-started-receipt".into(),
                    },
                ),
                7,
            )?;
            let final_state = store.inspect()?;
            drop(store);
            let mut reopened = Store::open(&path, scope)?;
            if reopened.inspect()? != final_state || final_state.active.is_some() {
                return Err(Error::CorruptStore);
            }
            drop(reopened);
            Ok(final_state)
        })();
        scratch.cleanup()?;
        result
    }
}
#[cfg(unix)]
pub(super) fn run_synthetic_fixture() -> Result<super::Projection, super::Error> {
    unix::run_synthetic_fixture()
}

#[cfg(target_os = "linux")]
pub(crate) use unix::SyntheticSession;

#[cfg(unix)]
pub(crate) use unix::{connect, metadata, same_identity, Scratch};
