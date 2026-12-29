//! Owned synthetic V2 rollback-journal store. Independent app ID, schema,
//! genesis and events: never open/mutate a V1 store or legacy source.
//! Caller must provide a trusted isolated path and externally pinned plan.
//! No live migration, IPC, host launch, or payment. No authority to dispatch.
use crate::{reader, MAX_BATCH_COMMANDS, MAX_EVENTS, MAX_EVENT_BYTES, MAX_LOG_BYTES};
use rusqlite::{
    params, Connection, OpenFlags, OptionalExtension, Transaction, TransactionBehavior,
};
use sha2::{Digest, Sha256};
use std::{fmt, fs, io::Read, path::Path, time::Duration};
use team_domain::baseline_v2::{Envelope, Error as DomainError, Event, Outcome, Plan, Team};

const APP_ID: i64 = 0x5049_5632; // PIV2, deliberately not V1 PITS
const STORE_VERSION: i64 = 2;
const MAX_PLAN_BYTES: usize = 2 * 1024 * 1024;
const GENESIS_SCHEMA: &str = "CREATE TABLE v2_genesis (
                singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
                plan_sha256 TEXT NOT NULL,
                plan_json TEXT NOT NULL,
                revision INTEGER NOT NULL CHECK (revision >= 0),
                head_sha256 TEXT NOT NULL
             ) STRICT";
const EVENTS_SCHEMA: &str = "CREATE TABLE v2_accepted_events (
                revision INTEGER PRIMARY KEY CHECK (revision > 0),
                command_id TEXT NOT NULL UNIQUE,
                payload TEXT NOT NULL,
                chain_sha256 TEXT NOT NULL
             ) STRICT";

#[derive(Debug)]
pub enum StoreErrorV2 {
    Io(std::io::Error),
    Sql(rusqlite::Error),
    /// A commit/rollback boundary was not verified. Connection discarded.
    TransactionOutcomeUnknown,
    Domain(DomainError),
    InvalidGenesis,
    IdentityMismatch,
    UnsupportedStore,
    InvalidPath,
    CorruptLog,
    LimitExceeded,
    InvalidBatchSize,
}
impl From<std::io::Error> for StoreErrorV2 {
    fn from(error: std::io::Error) -> Self {
        Self::Io(error)
    }
}
impl From<rusqlite::Error> for StoreErrorV2 {
    fn from(error: rusqlite::Error) -> Self {
        Self::Sql(error)
    }
}
impl fmt::Display for StoreErrorV2 {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        // Stable details only; no file contents, paths, or SQL in user-visible errors.
        match self {
            Self::Io(_) => f.write_str("v2 store IO unavailable"),
            Self::Sql(_) => f.write_str("v2 SQLite unavailable"),
            Self::TransactionOutcomeUnknown => f.write_str("v2 transaction outcome unknown"),
            Self::Domain(e) => write!(f, "v2 domain denied: {e:?}"),
            Self::InvalidGenesis => f.write_str("invalid v2 genesis"),
            Self::IdentityMismatch => f.write_str("v2 genesis identity mismatch"),
            Self::UnsupportedStore => f.write_str("unsupported v2 store"),
            Self::InvalidPath => f.write_str("invalid or changed v2 store path"),
            Self::CorruptLog => f.write_str("corrupt v2 journal"),
            Self::LimitExceeded => f.write_str("v2 journal limits exceeded"),
            Self::InvalidBatchSize => f.write_str("invalid v2 command batch size"),
        }
    }
}
impl std::error::Error for StoreErrorV2 {}

fn hash(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
/// Domain-separated chain detects accidental record changes, including otherwise
/// valid replacement events. Not an external signature or anti-rollback anchor.
pub(crate) fn event_hash(previous: &str, payload: &str) -> String {
    let mut hash = Sha256::new();
    hash.update(b"pi-team-v2-event-chain\0");
    hash.update(previous.as_bytes());
    hash.update(payload.as_bytes());
    format!("{:x}", hash.finalize())
}
fn canonical_plan(plan: &Plan) -> Result<String, StoreErrorV2> {
    Team::new(plan.clone()).map_err(StoreErrorV2::Domain)?;
    let json = serde_json::to_string(plan).map_err(|_| StoreErrorV2::InvalidGenesis)?;
    if json.len() > MAX_PLAN_BYTES {
        return Err(StoreErrorV2::LimitExceeded);
    }
    Ok(json)
}
/// Hash of the exact compact serde JSON representation of a validated V2
/// Plan, retaining array order and every field. Not a signed attestation.
pub fn plan_sha256(plan: &Plan) -> Result<String, StoreErrorV2> {
    Ok(hash(canonical_plan(plan)?.as_bytes()))
}

/// Expected immutable full plan plus externally supplied digest. Fields are
/// private so the caller cannot modify a validated plan after pinning it.
#[derive(Debug, Clone)]
pub struct Genesis {
    plan: Plan,
    plan_json: String,
    plan_sha256: String,
}
impl Genesis {
    pub fn new(plan: Plan, expected_sha256: &str) -> Result<Self, StoreErrorV2> {
        let plan_json = canonical_plan(&plan)?;
        let plan_sha256 = hash(plan_json.as_bytes());
        if plan_sha256 != expected_sha256 {
            return Err(StoreErrorV2::IdentityMismatch);
        }
        Ok(Self {
            plan,
            plan_json,
            plan_sha256,
        })
    }
    pub fn plan(&self) -> &Plan {
        &self.plan
    }
    pub fn plan_sha256(&self) -> &str {
        &self.plan_sha256
    }
}

/// Trusted caller-owned target. This helper is not a hostile-directory
/// confinement mechanism; later file capability must own the root and path.
fn file_metadata(path: &Path) -> Result<fs::Metadata, StoreErrorV2> {
    let metadata = reader::metadata(path).map_err(|e| match e {
        reader::InspectError::LimitExceeded => StoreErrorV2::LimitExceeded,
        _ => StoreErrorV2::InvalidPath,
    })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if metadata.nlink() != 1 {
            return Err(StoreErrorV2::InvalidPath);
        }
    }
    Ok(metadata)
}
fn ensure_same(path: &Path, original: &fs::Metadata) -> Result<(), StoreErrorV2> {
    file_metadata(path)?;
    reader::ensure_same(path, original).map_err(|_| StoreErrorV2::InvalidPath)
}
fn verify_header(path: &Path, original: &fs::Metadata) -> Result<(), StoreErrorV2> {
    let mut file = fs::File::open(path)?;
    let mut header = [0; 100];
    file.read_exact(&mut header)
        .map_err(|_| StoreErrorV2::UnsupportedStore)?;
    if &header[..16]!=b"SQLite format 3\0"
        || header[18..20]!=[1,1] // refuse WAL/unsupported format before SQLite open
        || i32::from_be_bytes(header[60..64].try_into().unwrap()) as i64!=STORE_VERSION
        || i32::from_be_bytes(header[68..72].try_into().unwrap()) as i64!=APP_ID
    {
        return Err(StoreErrorV2::UnsupportedStore);
    }
    ensure_same(path, original)
}
fn connect(path: &Path, write: bool) -> Result<Connection, StoreErrorV2> {
    let mode = if write {
        OpenFlags::SQLITE_OPEN_READ_WRITE
    } else {
        OpenFlags::SQLITE_OPEN_READ_ONLY
    };
    let connection = Connection::open_with_flags(path, mode | OpenFlags::SQLITE_OPEN_NOFOLLOW)?;
    connection.busy_timeout(Duration::from_secs(5))?;
    connection.pragma_update(None, "trusted_schema", false)?;
    if write {
        connection.pragma_update(None, "synchronous", "FULL")?;
    }
    Ok(connection)
}
fn verify_format(tx: &Transaction<'_>) -> Result<(), StoreErrorV2> {
    let app: i64 = tx.pragma_query_value(None, "application_id", |r| r.get(0))?;
    let version: i64 = tx.pragma_query_value(None, "user_version", |r| r.get(0))?;
    let mode: String = tx.pragma_query_value(None, "journal_mode", |r| r.get(0))?;
    if app != APP_ID || version != STORE_VERSION || mode != "delete" {
        return Err(StoreErrorV2::UnsupportedStore);
    }
    let page_size: i64 = tx.pragma_query_value(None, "page_size", |r| r.get(0))?;
    let page_count: i64 = tx.pragma_query_value(None, "page_count", |r| r.get(0))?;
    let max = i64::try_from(reader::MAX_DATABASE_BYTES).unwrap();
    if page_size <= 0
        || page_count <= 0
        || page_size.checked_mul(page_count).map_or(true, |n| n > max)
    {
        return Err(StoreErrorV2::LimitExceeded);
    }
    Ok(())
}
fn verify_schema(tx: &Transaction<'_>) -> Result<(), StoreErrorV2> {
    // Exact owned schema, no views/triggers/extra objects. Bounded metadata
    // reads before storing strings; reject familiar app ID with foreign schema.
    let mut statement = tx.prepare(
        "SELECT
        CASE WHEN length(CAST(type AS BLOB)) <= 32 THEN type END,
        CASE WHEN length(CAST(name AS BLOB)) <= 256 THEN name END,
        CASE WHEN length(CAST(tbl_name AS BLOB)) <= 256 THEN tbl_name END,
        CASE WHEN length(CAST(sql AS BLOB)) <= 4096 THEN sql END,
        sql IS NULL FROM sqlite_schema LIMIT 4",
    )?;
    let mut rows = statement.query([])?;
    let mut found = [false; 3];
    while let Some(row) = rows.next()? {
        let kind: Option<String> = row.get(0)?;
        let name: Option<String> = row.get(1)?;
        let table: Option<String> = row.get(2)?;
        let sql: Option<String> = row.get(3)?;
        let null_sql: bool = row.get(4)?;
        let idx = match (
            kind.as_deref(),
            name.as_deref(),
            table.as_deref(),
            sql.as_deref(),
            null_sql,
        ) {
            (
                Some("table"),
                Some("v2_genesis"),
                Some("v2_genesis"),
                Some(GENESIS_SCHEMA),
                false,
            ) => 0,
            (
                Some("table"),
                Some("v2_accepted_events"),
                Some("v2_accepted_events"),
                Some(EVENTS_SCHEMA),
                false,
            ) => 1,
            (
                Some("index"),
                Some("sqlite_autoindex_v2_accepted_events_1"),
                Some("v2_accepted_events"),
                None,
                true,
            ) => 2,
            _ => return Err(StoreErrorV2::UnsupportedStore),
        };
        if found[idx] {
            return Err(StoreErrorV2::UnsupportedStore);
        }
        found[idx] = true;
    }
    if found != [true; 3] {
        return Err(StoreErrorV2::UnsupportedStore);
    }
    let count: i64 = tx.query_row(
        "SELECT count(*) FROM (SELECT singleton FROM v2_genesis LIMIT 2)",
        [],
        |r| r.get(0),
    )?;
    if count != 1 {
        return Err(StoreErrorV2::CorruptLog);
    }
    Ok(())
}
type Replay = (Team, usize, String, Vec<Event>);

fn load_within(
    tx: &Transaction<'_>,
    expected: &Genesis,
) -> Result<(Team, usize, String), StoreErrorV2> {
    let (team, bytes, digest, _) = load_replay(tx, expected, false)?;
    Ok((team, bytes, digest))
}
fn load_replay(
    tx: &Transaction<'_>,
    expected: &Genesis,
    retain_events: bool,
) -> Result<Replay, StoreErrorV2> {
    verify_format(tx)?;
    verify_schema(tx)?;
    let (digest,plan_json,head,head_digest)=tx.query_row(
        "SELECT CASE WHEN typeof(plan_sha256)='text' AND length(CAST(plan_sha256 AS BLOB))=64 THEN plan_sha256 END,
         CASE WHEN typeof(plan_json)='text' AND length(CAST(plan_json AS BLOB))<=?1 THEN plan_json END,
         revision, CASE WHEN typeof(head_sha256)='text' AND length(CAST(head_sha256 AS BLOB))=64 THEN head_sha256 END FROM v2_genesis WHERE singleton=1",
        [MAX_PLAN_BYTES as i64],
        |r|Ok((r.get::<_,Option<String>>(0)?,r.get::<_,Option<String>>(1)?,r.get::<_,i64>(2)?,r.get::<_,Option<String>>(3)?))
    ).optional()?.ok_or(StoreErrorV2::CorruptLog)?;
    let digest = digest.ok_or(StoreErrorV2::CorruptLog)?;
    let plan_json = plan_json.ok_or(StoreErrorV2::CorruptLog)?;
    if hash(plan_json.as_bytes()) != digest {
        return Err(StoreErrorV2::CorruptLog);
    }
    let recorded: Plan = serde_json::from_str(&plan_json).map_err(|_| StoreErrorV2::CorruptLog)?;
    if canonical_plan(&recorded).map_err(|_| StoreErrorV2::CorruptLog)? != plan_json {
        return Err(StoreErrorV2::CorruptLog);
    }
    if digest != expected.plan_sha256
        || plan_json != expected.plan_json
        || &recorded != expected.plan()
    {
        return Err(StoreErrorV2::IdentityMismatch);
    }
    let head_digest = head_digest.ok_or(StoreErrorV2::CorruptLog)?;
    let head = usize::try_from(head).map_err(|_| StoreErrorV2::CorruptLog)?;
    if head > MAX_EVENTS {
        return Err(StoreErrorV2::LimitExceeded);
    }
    let mut statement=tx.prepare("SELECT revision,
        CASE WHEN typeof(command_id)='text' AND length(CAST(command_id AS BLOB))<=256 THEN command_id END,
        CASE WHEN typeof(payload)='text' AND length(CAST(payload AS BLOB))<=?1 THEN payload END,
        CASE WHEN typeof(chain_sha256)='text' AND length(CAST(chain_sha256 AS BLOB))=64 THEN chain_sha256 END
        FROM v2_accepted_events ORDER BY revision LIMIT ?2")?;
    let mut rows = statement.query(params![MAX_EVENT_BYTES as i64, MAX_EVENTS as i64 + 1])?;
    let mut events = Vec::with_capacity(head);
    let mut bytes = 0usize;
    let mut chain_digest = digest;
    while let Some(row) = rows.next()? {
        if events.len() >= MAX_EVENTS {
            return Err(StoreErrorV2::LimitExceeded);
        }
        let db_revision: i64 = row.get(0)?;
        let command_id = row
            .get::<_, Option<String>>(1)?
            .ok_or(StoreErrorV2::CorruptLog)?;
        let payload = row
            .get::<_, Option<String>>(2)?
            .ok_or(StoreErrorV2::LimitExceeded)?;
        bytes = bytes
            .checked_add(payload.len())
            .filter(|sum| *sum <= MAX_LOG_BYTES)
            .ok_or(StoreErrorV2::LimitExceeded)?;
        let chain = row
            .get::<_, Option<String>>(3)?
            .ok_or(StoreErrorV2::CorruptLog)?;
        chain_digest = event_hash(&chain_digest, &payload);
        if chain != chain_digest {
            return Err(StoreErrorV2::CorruptLog);
        }
        let event: Event = serde_json::from_str(&payload).map_err(|_| StoreErrorV2::CorruptLog)?;
        if db_revision != (events.len() + 1) as i64
            || event.revision != db_revision as u64
            || event.envelope.command_id != command_id
            || serde_json::to_string(&event).map_err(|_| StoreErrorV2::CorruptLog)? != payload
        {
            return Err(StoreErrorV2::CorruptLog);
        }
        events.push(event);
    }
    if events.len() != head || chain_digest != head_digest {
        return Err(StoreErrorV2::CorruptLog);
    }
    // Ordinary load/apply still consumes the bounded log without extra
    // copies. Only the synthetic receipt query retains accepted events.
    let (team, events) = if retain_events {
        let team = Team::replay(expected.plan(), recorded, events.iter().cloned())
            .map_err(|_| StoreErrorV2::CorruptLog)?;
        (team, events)
    } else {
        let team = Team::replay(expected.plan(), recorded, events)
            .map_err(|_| StoreErrorV2::CorruptLog)?;
        (team, Vec::new())
    };
    if team.revision() != head as u64 {
        return Err(StoreErrorV2::CorruptLog);
    }
    Ok((team, bytes, chain_digest, events))
}

/// Explicit independent store; no default path, migration, or external effects.
pub struct TeamStoreV2 {
    // A transaction whose outcome is unknown permanently closes this handle.
    connection: Option<Connection>,
    genesis: Genesis,
    original: fs::Metadata,
}
impl TeamStoreV2 {
    /// Anchor the adapter to the identity used to open this connection, not
    /// a later pathname snapshot. Not protection against a hostile ABA race.
    pub(crate) fn original_file_metadata(&self) -> &fs::Metadata {
        &self.original
    }
    pub fn create(path: &Path, genesis: Genesis) -> Result<Self, StoreErrorV2> {
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        Self::create_reserved(path, genesis, options.open(path)?)
    }

    /// A trusted owned-storage adapter may reserve the fixed database file
    /// with exclusive descriptor-relative creation and pass that file here.
    /// No further filesystem creation occurs through `path`.
    pub(crate) fn create_reserved(
        path: &Path,
        genesis: Genesis,
        created: fs::File,
    ) -> Result<Self, StoreErrorV2> {
        // Pin the actual newly reserved empty file, rather than a subsequent
        // path lookup that could identify an unexpected replacement.
        let original = created.metadata()?;
        if !original.is_file() || original.len() != 0 {
            return Err(StoreErrorV2::InvalidPath);
        }
        ensure_same(path, &original)?;
        let mut connection = connect(path, true)?;
        ensure_same(path, &original)?;
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute_batch(GENESIS_SCHEMA)?;
        tx.execute_batch(EVENTS_SCHEMA)?;
        tx.pragma_update(None, "application_id", APP_ID)?;
        tx.pragma_update(None, "user_version", STORE_VERSION)?;
        tx.execute(
            "INSERT INTO v2_genesis(singleton,plan_sha256,plan_json,revision,head_sha256)VALUES(1,?1,?2,0,?1)",
            params![genesis.plan_sha256, genesis.plan_json],
        )?;
        tx.commit()?;
        ensure_same(path, &original)?;
        Ok(Self {
            connection: Some(connection),
            genesis,
            original,
        })
    }

    pub fn open(path: &Path, genesis: Genesis) -> Result<Self, StoreErrorV2> {
        let original = file_metadata(path)?;
        verify_header(path, &original)?;
        let connection = connect(path, true)?;
        ensure_same(path, &original)?;
        let mut store = Self {
            connection: Some(connection),
            genesis,
            original,
        };
        store.load()?;
        ensure_same(path, store.original_file_metadata())?;
        Ok(store)
    }

    /// Run exactly one transaction, with explicit outcome resolution. Drop
    /// silently ignores rollback errors; it is never positive receipt evidence.
    fn checked_transaction<T>(
        &mut self,
        behavior: TransactionBehavior,
        work: impl FnOnce(&Transaction<'_>, &Genesis) -> Result<T, StoreErrorV2>,
    ) -> Result<T, StoreErrorV2> {
        fn run<T>(
            connection: &mut Connection,
            genesis: &Genesis,
            behavior: TransactionBehavior,
            work: impl FnOnce(&Transaction<'_>, &Genesis) -> Result<T, StoreErrorV2>,
        ) -> Result<T, StoreErrorV2> {
            if !connection.is_autocommit() {
                return Err(StoreErrorV2::TransactionOutcomeUnknown);
            }
            let result = match connection.transaction_with_behavior(behavior) {
                Ok(tx) => {
                    match work(&tx, genesis) {
                        Ok(value) => tx
                            .commit()
                            .map(|_| value)
                            .map_err(|_| StoreErrorV2::TransactionOutcomeUnknown),
                        Err(error) => {
                            // finish() explicitly reports rollback failure;
                            // any subsequent best-effort Drop is not evidence.
                            match tx.finish() {
                                Ok(()) => Err(error),
                                Err(_) => Err(StoreErrorV2::TransactionOutcomeUnknown),
                            }
                        }
                    }
                }
                Err(error) => Err(StoreErrorV2::Sql(error)),
            };
            // A returned error is not trustworthy if a transaction remains
            // open; only a successful COMMIT or verified rollback+idle state
            // can support an exact receipt.
            if !connection.is_autocommit() {
                return Err(StoreErrorV2::TransactionOutcomeUnknown);
            }
            result
        }
        let result = run(
            self.connection
                .as_mut()
                .ok_or(StoreErrorV2::TransactionOutcomeUnknown)?,
            &self.genesis,
            behavior,
            work,
        );
        if matches!(result, Err(StoreErrorV2::TransactionOutcomeUnknown)) {
            // No subsequent transaction on this connection, even if a Drop
            // fallback happened to roll back. Explicit fresh replay/reopen only.
            self.connection.take();
        }
        result
    }

    /// A coherent committed snapshot, replaying bounded native V2 events.
    pub fn load(&mut self) -> Result<Team, StoreErrorV2> {
        self.checked_transaction(TransactionBehavior::Deferred, |tx, genesis| {
            let (team, _, _) = load_within(tx, genesis)?;
            Ok(team)
        })
    }

    #[cfg(test)]
    pub(crate) fn deny_rollback_for_test(&mut self) {
        // SAFETY: SQLite connection owns callback registration; no userdata,
        // test-only callback never unwinds.
        assert_eq!(
            unsafe {
                rusqlite::ffi::sqlite3_set_authorizer(
                    self.connection.as_ref().unwrap().handle(),
                    Some(transaction_fault_tests::deny_rollback),
                    std::ptr::null_mut(),
                )
            },
            rusqlite::ffi::SQLITE_OK
        );
    }

    pub fn apply(&mut self, envelope: Envelope) -> Result<Outcome, StoreErrorV2> {
        Ok(self
            .apply_batch(vec![envelope])?
            .pop()
            .expect("one command outcome"))
    }

    /// Write reservation is held from replay to final commit. Rejected
    /// commands, CAS conflicts and limit violations roll back the whole batch.
    /// No outcome is returned before durable SQL commit.
    pub fn apply_batch(&mut self, envelopes: Vec<Envelope>) -> Result<Vec<Outcome>, StoreErrorV2> {
        if envelopes.is_empty() || envelopes.len() > MAX_BATCH_COMMANDS {
            return Err(StoreErrorV2::InvalidBatchSize);
        }
        self.checked_transaction(TransactionBehavior::Immediate, |tx, genesis| {
            apply_within(tx, genesis, envelopes)
        })
    }
}

fn apply_within(
    tx: &Transaction<'_>,
    genesis: &Genesis,
    envelopes: Vec<Envelope>,
) -> Result<Vec<Outcome>, StoreErrorV2> {
    let (mut team, mut bytes, mut chain_digest) = load_within(tx, genesis)?;
    let old = team.revision();
    let old_digest = chain_digest.clone();
    let mut results = Vec::with_capacity(envelopes.len());
    {
        let mut insert = tx.prepare(
                "INSERT INTO v2_accepted_events(revision,command_id,payload,chain_sha256)VALUES(?1,?2,?3,?4)",
            )?;
        for envelope in envelopes {
            let outcome = team.apply(envelope).map_err(StoreErrorV2::Domain)?;
            if let Outcome::Applied(event) = &outcome {
                let payload = serde_json::to_string(event).map_err(|_| StoreErrorV2::CorruptLog)?;
                if event.revision > MAX_EVENTS as u64 || payload.len() > MAX_EVENT_BYTES {
                    return Err(StoreErrorV2::LimitExceeded);
                }
                bytes = bytes
                    .checked_add(payload.len())
                    .filter(|sum| *sum <= MAX_LOG_BYTES)
                    .ok_or(StoreErrorV2::LimitExceeded)?;
                chain_digest = event_hash(&chain_digest, &payload);
                insert.execute(params![
                    event.revision as i64,
                    event.envelope.command_id,
                    payload,
                    chain_digest
                ])?;
            }
            results.push(outcome);
        }
    }
    let new = team.revision();
    if new != old
            && tx.execute(
                "UPDATE v2_genesis SET revision=?1,head_sha256=?2 WHERE singleton=1 AND revision=?3 AND head_sha256=?4",
                params![new as i64,chain_digest,old as i64,old_digest],
            )? != 1
        {
            return Err(StoreErrorV2::CorruptLog);
        }
    Ok(results)
}

/// Read-only replay, never creates a store, changes schema/PRAGMAs on disk,
/// or recovers a hot journal. An unavailable/ambiguous snapshot is an error.
pub fn inspect(path: &Path, genesis: &Genesis) -> Result<Team, StoreErrorV2> {
    let (team, _, _, _) = inspect_replay(path, genesis, false)?;
    Ok(team)
}

/// One committed synthetic read transaction supplies the plan, revision,
/// chain head, accepted records and derived state together. No partial receipt.
pub fn inspect_receipt(
    path: &Path,
    genesis: &Genesis,
) -> Result<crate::baseline_v2_receipt::ReplayReceiptV2, StoreErrorV2> {
    let (team, _, digest, events) = inspect_replay(path, genesis, true)?;
    crate::baseline_v2_receipt::from_replay(genesis, &team, digest, events)
        .map_err(|_| StoreErrorV2::CorruptLog)
}

fn inspect_replay(
    path: &Path,
    genesis: &Genesis,
    retain_events: bool,
) -> Result<Replay, StoreErrorV2> {
    let original = file_metadata(path)?;
    verify_header(path, &original)?;
    let mut connection = connect(path, false)?;
    ensure_same(path, &original)?;
    let tx = connection.transaction()?;
    let replay = load_replay(&tx, genesis, retain_events)?;
    ensure_same(path, &original)?;
    tx.commit()?;
    ensure_same(path, &original)?;
    Ok(replay)
}

#[cfg(all(test, unix))]
mod reserved_tests {
    use super::*;
    #[test]
    fn reserved_file_must_be_empty_and_match_path_before_sqlite_open() {
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Fixture {
            plan: Plan,
            plan_sha256: String,
        }
        let fixture: Fixture = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/synthetic-v2-replay-receipts.json"
        ))
        .unwrap();
        let genesis = Genesis::new(fixture.plan, &fixture.plan_sha256).unwrap();
        let directory = std::env::temp_dir().join(format!(
            "synthetic-v2-reservation-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&directory).unwrap();
        struct Cleanup(std::path::PathBuf);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }
        let _cleanup = Cleanup(directory.clone());
        let first = directory.join("first");
        let second = directory.join("second");
        let reserved = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&first)
            .unwrap();
        fs::File::create(&second).unwrap();
        assert!(matches!(
            TeamStoreV2::create_reserved(&second, genesis.clone(), reserved),
            Err(StoreErrorV2::InvalidPath)
        ));
        assert!(fs::read(&first).unwrap().is_empty());
        assert!(fs::read(&second).unwrap().is_empty());
        fs::write(&first, b"already occupied").unwrap();
        let nonempty = fs::File::open(&first).unwrap();
        assert!(matches!(
            TeamStoreV2::create_reserved(&first, genesis.clone(), nonempty),
            Err(StoreErrorV2::InvalidPath)
        ));
        assert_eq!(fs::read(&first).unwrap(), b"already occupied");
        let reserved = fs::OpenOptions::new().write(true).open(&second).unwrap();
        let store = TeamStoreV2::create_reserved(&second, genesis.clone(), reserved).unwrap();
        drop(store);
        assert_eq!(inspect(&second, &genesis).unwrap().revision(), 0);
    }
}

#[cfg(test)]
mod transaction_fault_tests {
    use super::*;
    use rusqlite::ffi;
    use std::{
        ffi::{c_char, c_int, c_void, CStr},
        path::PathBuf,
        time::{SystemTime, UNIX_EPOCH},
    };

    /// Test-only real SQLite authorization fault at transaction boundaries.
    /// No mocked storage result or production authorizer configuration.
    pub(super) unsafe extern "C" fn deny_rollback(
        _: *mut c_void,
        action: c_int,
        value: *const c_char,
        _: *const c_char,
        _: *const c_char,
        _: *const c_char,
    ) -> c_int {
        if action == ffi::SQLITE_TRANSACTION && !value.is_null() {
            // SAFETY: SQLite supplies a NUL-terminated transaction operation
            // string valid for this callback invocation.
            if unsafe { CStr::from_ptr(value) }.to_bytes() == b"ROLLBACK" {
                return ffi::SQLITE_DENY;
            }
        }
        ffi::SQLITE_OK
    }
    unsafe extern "C" fn deny_commit(
        _: *mut c_void,
        action: c_int,
        value: *const c_char,
        _: *const c_char,
        _: *const c_char,
        _: *const c_char,
    ) -> c_int {
        if action == ffi::SQLITE_TRANSACTION && !value.is_null() {
            // SAFETY: valid SQLite callback operation string.
            if unsafe { CStr::from_ptr(value) }.to_bytes() == b"COMMIT" {
                return ffi::SQLITE_DENY;
            }
        }
        ffi::SQLITE_OK
    }
    struct Scratch(PathBuf);
    impl Scratch {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!(
                "pi-v2-rollback-fault-{}-{}",
                std::process::id(),
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
            fs::create_dir(&path).unwrap();
            Self(path)
        }
    }
    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    fn fixture() -> (Genesis, Envelope, Envelope) {
        let raw: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/synthetic-team-plan-v2.json"
        ))
        .unwrap();
        let plan: Plan = serde_json::from_value(raw["plan"].clone()).unwrap();
        let genesis = Genesis::new(plan.clone(), &plan_sha256(&plan).unwrap()).unwrap();
        let first: Envelope = serde_json::from_value(raw["steps"][1]["envelope"].clone()).unwrap();
        let mut invalid: Envelope =
            serde_json::from_value(raw["steps"][0]["envelope"].clone()).unwrap();
        invalid.expected_revision = 1;
        (genesis, first, invalid)
    }
    #[test]
    fn rollback_ack_must_be_confirmed() {
        let scratch = Scratch::new();
        let path = scratch.0.join("fault.sqlite3");
        let (g, first, invalid) = fixture();
        let mut store = TeamStoreV2::create(&path, g.clone()).unwrap();
        store.deny_rollback_for_test();
        let result = store.apply_batch(vec![first.clone(), invalid]);
        assert!(matches!(
            result,
            Err(StoreErrorV2::TransactionOutcomeUnknown)
        ));
        assert!(
            store.connection.is_none(),
            "unknown transaction must close handle"
        );
        assert!(matches!(
            store.load(),
            Err(StoreErrorV2::TransactionOutcomeUnknown)
        ));
        assert!(matches!(
            store.apply(first.clone()),
            Err(StoreErrorV2::TransactionOutcomeUnknown)
        ));
        // Reconciliation from a new read-only connection proves no accepted
        // event; only then explicitly reopen and retry exact command.
        assert_eq!(inspect(&path, &g).unwrap().revision(), 0);
        let mut reopened = TeamStoreV2::open(&path, g.clone()).unwrap();
        assert!(matches!(
            reopened.apply(first.clone()),
            Ok(Outcome::Applied(_))
        ));
        assert_eq!(
            reopened.apply(first).unwrap(),
            Outcome::Duplicate { revision: 1 }
        );
        drop(reopened);
        assert_eq!(inspect(&path, &g).unwrap().revision(), 1);
    }
    #[test]
    fn commit_error_is_unknown_even_when_best_effort_rollback_succeeds() {
        let scratch = Scratch::new();
        let path = scratch.0.join("commit-fault.sqlite3");
        let (g, first, _) = fixture();
        let mut store = TeamStoreV2::create(&path, g.clone()).unwrap();
        // SAFETY: test-only authorizer no userdata; live owned connection.
        assert_eq!(
            unsafe {
                ffi::sqlite3_set_authorizer(
                    store.connection.as_ref().unwrap().handle(),
                    Some(deny_commit),
                    std::ptr::null_mut(),
                )
            },
            ffi::SQLITE_OK
        );
        assert!(matches!(
            store.apply(first.clone()),
            Err(StoreErrorV2::TransactionOutcomeUnknown)
        ));
        assert!(store.connection.is_none());
        assert!(matches!(
            store.apply(first.clone()),
            Err(StoreErrorV2::TransactionOutcomeUnknown)
        ));
        assert_eq!(inspect(&path, &g).unwrap().revision(), 0);
        let mut reopened = TeamStoreV2::open(&path, g.clone()).unwrap();
        assert!(matches!(reopened.apply(first), Ok(Outcome::Applied(_))));
        drop(reopened);
        assert_eq!(inspect(&path, &g).unwrap().revision(), 1);
    }
}
