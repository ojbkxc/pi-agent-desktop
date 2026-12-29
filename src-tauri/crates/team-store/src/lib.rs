//! Isolated team aggregate persistence experiment; never linked into the live
//! desktop or pointed at legacy session files. No external dispatch occurs.
use rusqlite::{
    params, Connection, OpenFlags, OptionalExtension, Transaction, TransactionBehavior,
};
use std::{fmt, path::Path, time::Duration};
use team_domain::wire::{decode_event_json, encode_event_json, WireError};
use team_domain::{ApplyOutcome, Envelope, Event, Team};

const GENESIS_SCHEMA: &str = "CREATE TABLE genesis (
                singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
                team_id TEXT NOT NULL,
                incarnation_id TEXT NOT NULL,
                capacity INTEGER NOT NULL CHECK (capacity > 0),
                revision INTEGER NOT NULL CHECK (revision >= 0)
             ) STRICT";
const EVENTS_SCHEMA: &str = "CREATE TABLE accepted_events (
                revision INTEGER PRIMARY KEY CHECK (revision > 0),
                command_id TEXT NOT NULL UNIQUE,
                payload TEXT NOT NULL
             ) STRICT";
const STORE_VERSION: i64 = 1;
const APPLICATION_ID: i64 = 0x5049_5453; // PITS, distinguish unrelated databases
pub const MAX_EVENTS: usize = 8_192;
/// Maximum commands admitted by one batch transaction, including exact retries.
pub const MAX_BATCH_COMMANDS: usize = 64;
pub const MAX_EVENT_BYTES: usize = 64 * 1024;
pub const MAX_LOG_BYTES: usize = 16 * 1024 * 1024;
const MAX_CAPACITY: usize = u16::MAX as usize;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Genesis {
    pub team_id: String,
    pub incarnation_id: String,
    pub capacity: usize,
}

impl Genesis {
    fn validate(&self) -> Result<(), StoreError> {
        if self.capacity > MAX_CAPACITY {
            return Err(StoreError::InvalidGenesis);
        }
        Team::new(
            self.team_id.clone(),
            self.incarnation_id.clone(),
            self.capacity,
        )
        .map(|_| ())
        .map_err(StoreError::Domain)
    }
}

#[derive(Debug)]
pub enum StoreError {
    Io(std::io::Error),
    Sql(rusqlite::Error),
    Domain(team_domain::Error),
    Wire(WireError),
    InvalidGenesis,
    InvalidBatchSize,
    UnsupportedStore,
    IdentityMismatch,
    CorruptLog,
    LimitExceeded,
}

impl fmt::Display for StoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io(error) => write!(f, "store file: {error}"),
            Self::Sql(error) => write!(f, "store database: {error}"),
            Self::Domain(error) => write!(f, "domain command rejected: {error:?}"),
            Self::Wire(error) => write!(f, "event encoding rejected: {error}"),
            Self::InvalidGenesis => write!(f, "invalid store genesis"),
            Self::InvalidBatchSize => {
                write!(f, "batch must contain 1..={MAX_BATCH_COMMANDS} commands")
            }
            Self::UnsupportedStore => write!(f, "not a supported team-store database"),
            Self::IdentityMismatch => write!(f, "store identity does not match requested genesis"),
            Self::CorruptLog => write!(f, "invalid or inconsistent accepted event log"),
            Self::LimitExceeded => write!(f, "event log exceeds bounded prototype limits"),
        }
    }
}
impl std::error::Error for StoreError {}
impl From<std::io::Error> for StoreError {
    fn from(error: std::io::Error) -> Self {
        Self::Io(error)
    }
}
impl From<rusqlite::Error> for StoreError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Sql(error)
    }
}
impl From<WireError> for StoreError {
    fn from(error: WireError) -> Self {
        Self::Wire(error)
    }
}

/// One explicit team/incarnation per database. A caller must supply its expected
/// genesis on create/open; there is no default path or automatic migration.
/// `&mut self` requires serial access per connection; SQLite's write lock
/// serializes independent connections/processes to the same database.
pub struct TeamStore {
    connection: Connection,
    genesis: Genesis,
}

fn connect(path: &Path) -> Result<Connection, StoreError> {
    // No CREATE here: open must never accidentally create a different database.
    let connection = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    connection.busy_timeout(Duration::from_secs(5))?;
    connection.pragma_update(None, "foreign_keys", true)?;
    connection.pragma_update(None, "trusted_schema", false)?;
    // Do not downgrade SQLite durability. FULL is scoped to this connection.
    connection.pragma_update(None, "synchronous", "FULL")?;
    Ok(connection)
}

fn verify_store(connection: &Connection) -> Result<(), StoreError> {
    let version: i64 = connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
    let app_id: i64 = connection.pragma_query_value(None, "application_id", |row| row.get(0))?;
    if version != STORE_VERSION || app_id != APPLICATION_ID {
        return Err(StoreError::UnsupportedStore);
    }
    Ok(())
}

impl TeamStore {
    /// Create a fresh, explicit database path. Never overwrite/truncate an
    /// existing file. Parent directory creation and recovery of a failed
    /// initialization are the caller's responsibility.
    pub fn create(path: &Path, genesis: Genesis) -> Result<Self, StoreError> {
        genesis.validate()?;
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        options.open(path)?;
        let mut connection = connect(path)?;
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute_batch(GENESIS_SCHEMA)?;
        tx.execute_batch(EVENTS_SCHEMA)?;
        tx.pragma_update(None, "application_id", APPLICATION_ID)?;
        tx.pragma_update(None, "user_version", STORE_VERSION)?;
        tx.execute(
            "INSERT INTO genesis(singleton,team_id,incarnation_id,capacity,revision) VALUES (1,?1,?2,?3,0)",
            params![genesis.team_id, genesis.incarnation_id, genesis.capacity as i64],
        )?;
        tx.commit()?;
        Ok(Self {
            connection,
            genesis,
        })
    }

    /// Open an existing owned store, validate format, genesis and complete
    /// replay before returning it. Never mutate or initialize unknown files.
    pub fn open(path: &Path, genesis: Genesis) -> Result<Self, StoreError> {
        genesis.validate()?;
        let connection = connect(path)?;
        verify_store(&connection)?;
        let mut store = Self {
            connection,
            genesis,
        };
        store.load()?;
        Ok(store)
    }

    /// Consistent transaction snapshot. This prototype replays bounded history;
    /// it does not claim an incremental/checkpointed production performance path.
    pub fn load(&mut self) -> Result<Team, StoreError> {
        let tx = self.connection.transaction()?;
        let (team, _) = load_within(&tx, &self.genesis)?;
        tx.commit()?;
        Ok(team)
    }

    /// Single-command convenience API. Uses the same transaction path and
    /// revision/idempotency rules as a one-command batch.
    pub fn apply(&mut self, envelope: Envelope) -> Result<ApplyOutcome, StoreError> {
        let mut outcomes = self.apply_batch(vec![envelope])?;
        Ok(outcomes
            .pop()
            .expect("one-command batch returns one outcome"))
    }

    /// Atomically apply a bounded, ordered batch of native command envelopes.
    ///
    /// Acquire the SQLite write reservation, validate and replay the complete
    /// authoritative history exactly once, and apply commands in caller order.
    /// Each new command carries the revision of the preceding accepted event;
    /// exact duplicates return their original revision without advancing it.
    /// Any error (including a later command's conflict or a log limit) rolls
    /// back every newly accepted event and the head update in this transaction.
    /// No acknowledgements escape before the commit. Never dispatch external
    /// work from this method; adapters must act only on committed outcomes.
    pub fn apply_batch(
        &mut self,
        envelopes: Vec<Envelope>,
    ) -> Result<Vec<ApplyOutcome>, StoreError> {
        if envelopes.is_empty() || envelopes.len() > MAX_BATCH_COMMANDS {
            return Err(StoreError::InvalidBatchSize);
        }
        let tx = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let (mut team, mut existing_bytes) = load_within(&tx, &self.genesis)?;
        let old_revision = team.revision();
        let mut outcomes = Vec::with_capacity(envelopes.len());
        {
            let mut insert = tx.prepare(
                "INSERT INTO accepted_events(revision,command_id,payload) VALUES (?1,?2,?3)",
            )?;
            for envelope in envelopes {
                let outcome = team.apply(envelope).map_err(StoreError::Domain)?;
                if let ApplyOutcome::Applied(ref event) = outcome {
                    let payload = encode_event_json(event)?;
                    if event.revision > MAX_EVENTS as u64 || payload.len() > MAX_EVENT_BYTES {
                        return Err(StoreError::LimitExceeded);
                    }
                    existing_bytes = existing_bytes
                        .checked_add(payload.len())
                        .filter(|bytes| *bytes <= MAX_LOG_BYTES)
                        .ok_or(StoreError::LimitExceeded)?;
                    insert.execute(params![
                        event.revision as i64,
                        event.envelope.command_id,
                        payload
                    ])?;
                }
                outcomes.push(outcome);
            }
        }
        let final_revision = team.revision();
        if final_revision != old_revision
            && tx.execute(
                "UPDATE genesis SET revision=?1 WHERE singleton=1 AND revision=?2",
                params![final_revision as i64, old_revision as i64],
            )? != 1
        {
            return Err(StoreError::CorruptLog);
        }
        tx.commit()?;
        Ok(outcomes)
    }
}

fn load_within(tx: &Transaction<'_>, expected: &Genesis) -> Result<(Team, usize), StoreError> {
    verify_store(tx)?;
    let row = tx
        .query_row(
            "SELECT
               CASE WHEN typeof(team_id)='text' AND length(CAST(team_id AS BLOB)) <= 256 THEN team_id ELSE NULL END,
               CASE WHEN typeof(incarnation_id)='text' AND length(CAST(incarnation_id AS BLOB)) <= 256 THEN incarnation_id ELSE NULL END,
               capacity, revision FROM genesis WHERE singleton=1",
            [],
            |row| {
                Ok((
                    row.get::<_, Option<String>>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, i64>(3)?,
                ))
            },
        )
        .optional()?
        .ok_or(StoreError::CorruptLog)?;
    if row.0.is_none() || row.1.is_none() {
        return Err(StoreError::CorruptLog);
    }
    if row.0.as_deref() != Some(expected.team_id.as_str())
        || row.1.as_deref() != Some(expected.incarnation_id.as_str())
        || row.2 != expected.capacity as i64
    {
        return Err(StoreError::IdentityMismatch);
    }
    let revision = usize::try_from(row.3).map_err(|_| StoreError::CorruptLog)?;
    if revision > MAX_EVENTS {
        return Err(StoreError::LimitExceeded);
    }

    // Check text length and type in SQL before allocating Rust Strings. A
    // damaged oversized payload must not turn a bounded replay into an
    // unbounded allocation. Read at most limit+1 rows to detect extra events.
    let mut stmt = tx.prepare(
        "SELECT revision,
          CASE WHEN typeof(command_id) = 'text' AND length(CAST(command_id AS BLOB)) <= 256 THEN command_id ELSE NULL END,
          CASE WHEN typeof(payload) = 'text' AND length(CAST(payload AS BLOB)) <= ?1 THEN payload ELSE NULL END
         FROM accepted_events ORDER BY revision LIMIT ?2"
    )?;
    let mut rows = stmt.query(params![MAX_EVENT_BYTES as i64, MAX_EVENTS as i64 + 1])?;
    let mut events = Vec::<Event>::with_capacity(revision);
    let mut bytes = 0usize;
    while let Some(row) = rows.next()? {
        let db_revision = row.get::<_, i64>(0)?;
        if events.len() >= MAX_EVENTS {
            return Err(StoreError::LimitExceeded);
        }
        let command_id = row
            .get::<_, Option<String>>(1)?
            .ok_or(StoreError::CorruptLog)?;
        let payload = row
            .get::<_, Option<String>>(2)?
            .ok_or(StoreError::LimitExceeded)?;
        bytes = bytes
            .checked_add(payload.len())
            .ok_or(StoreError::LimitExceeded)?;
        if bytes > MAX_LOG_BYTES {
            return Err(StoreError::LimitExceeded);
        }
        let event = decode_event_json(&payload).map_err(|_| StoreError::CorruptLog)?;
        if db_revision != event.revision as i64
            || command_id != event.envelope.command_id
            || db_revision != (events.len() as i64) + 1
        {
            return Err(StoreError::CorruptLog);
        }
        events.push(event);
    }
    if events.len() != revision {
        return Err(StoreError::CorruptLog);
    }
    let team = Team::replay(
        expected.team_id.clone(),
        expected.incarnation_id.clone(),
        expected.capacity,
        events,
    )
    .map_err(|_| StoreError::CorruptLog)?;
    if team.revision() != revision as u64 {
        return Err(StoreError::CorruptLog);
    }
    Ok((team, bytes))
}

/// Isolated bounded writer actor; not connected to live desktop state.
pub mod actor;

/// Explicit, isolated read-only snapshot boundary. No application integration.
pub mod reader;

/// Scoped bounded in-process query capability; no live IPC or writer.
pub mod query;

/// Read-only synthetic baseline assessment; never imports or executes.
pub mod baseline_admission;
/// Fixed synthetic native-query rehearsal; never accepts a store path.
pub mod native_probe;
#[cfg(target_os = "linux")]
mod native_v2_event_page;
pub mod native_v2_session;

/// Independent synthetic V2 persistent roster/DAG journal.
pub mod baseline_v2_store;

/// Descriptor-anchored independent owned profile/team admission.
pub mod owned_storage;

/// Versioned synthetic V2 read/replay receipt evidence.
pub mod baseline_v2_receipt;

/// Fixed-path synthetic owned V2 journal adapter.
pub mod owned_v2;

/// Pure synthetic V2 plan candidate ingress; no store or worker authority.
pub mod baseline_v2_ingress;

/// Bounded exclusive synthetic V2 owned-writer actor.
pub mod owned_v2_actor;

/// Signed synthetic review evidence; never a production approval.
pub mod baseline_v2_review;

/// Explicit reviewed synthetic draft preparation and leased commit.
pub mod owned_v2_reviewed_actor;

// A synthetic executable design contract; never compiled into production.
#[cfg(test)]
mod windows_owned_contract;
