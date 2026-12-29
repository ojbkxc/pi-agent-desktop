//! One-shot, explicit read-only queries of the owned rollback-journal store.
//! No arbitrary path is ever exposed through an application or IPC endpoint.
use std::{
    fs::{self, File, Metadata},
    io::Read,
    path::Path,
    time::Duration,
};

use rusqlite::{config::DbConfig, Connection, OpenFlags, Transaction};
use serde::Serialize;
use team_domain::wire::{project_team, TeamExecutionSnapshotV1};

use crate::{load_within, Genesis, StoreError, EVENTS_SCHEMA, GENESIS_SCHEMA};

/// A generous physical cap in addition to the tighter authoritative logical
/// event/byte caps. Reject unrelated or unexpectedly large SQLite files before
/// running schema queries. No unbounded directory scans.
pub const MAX_DATABASE_BYTES: u64 = 128 * 1024 * 1024;

/// Deliberately sanitized and stable error vocabulary for a future caller.
/// No raw SQL, database pathname, row contents or identifiers in errors.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum InspectError {
    Missing,
    InvalidPath,
    InvalidGenesis,
    IdentityMismatch,
    UnsupportedStore,
    CorruptLog,
    LimitExceeded,
    Busy,
    Unavailable,
    PathChanged,
}

impl std::fmt::Display for InspectError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let code = match self {
            Self::Missing => "missing",
            Self::InvalidPath => "invalid_path",
            Self::InvalidGenesis => "invalid_genesis",
            Self::IdentityMismatch => "identity_mismatch",
            Self::UnsupportedStore => "unsupported_store",
            Self::CorruptLog => "corrupt_log",
            Self::LimitExceeded => "limit_exceeded",
            Self::Busy => "busy",
            Self::Unavailable => "unavailable",
            Self::PathChanged => "path_changed",
        };
        f.write_str(code)
    }
}
impl std::error::Error for InspectError {}

fn map_store(error: StoreError) -> InspectError {
    match error {
        StoreError::InvalidGenesis | StoreError::Domain(_) => InspectError::InvalidGenesis,
        StoreError::IdentityMismatch => InspectError::IdentityMismatch,
        StoreError::UnsupportedStore => InspectError::UnsupportedStore,
        StoreError::CorruptLog | StoreError::Wire(_) => InspectError::CorruptLog,
        StoreError::LimitExceeded => InspectError::LimitExceeded,
        StoreError::Sql(error) => map_sql(error),
        _ => InspectError::Unavailable,
    }
}

fn map_sql(error: rusqlite::Error) -> InspectError {
    use rusqlite::{Error, ErrorCode};
    match error {
        Error::SqliteFailure(code, _) => match code.code {
            ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked => InspectError::Busy,
            ErrorCode::DatabaseCorrupt | ErrorCode::NotADatabase => InspectError::CorruptLog,
            ErrorCode::TooBig => InspectError::LimitExceeded,
            _ => InspectError::Unavailable,
        },
        Error::InvalidColumnType(..) | Error::FromSqlConversionFailure(..) => {
            InspectError::CorruptLog
        }
        _ => InspectError::Unavailable,
    }
}

pub(crate) fn metadata(path: &Path) -> Result<Metadata, InspectError> {
    let result = fs::symlink_metadata(path).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            InspectError::Missing
        } else {
            InspectError::Unavailable
        }
    })?;
    if !result.file_type().is_file() {
        return Err(InspectError::InvalidPath);
    }
    if result.len() > MAX_DATABASE_BYTES {
        return Err(InspectError::LimitExceeded);
    }
    Ok(result)
}

#[cfg(unix)]
fn same_file(a: &Metadata, b: &Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    a.dev() == b.dev() && a.ino() == b.ino()
}

#[cfg(not(unix))]
fn same_file(a: &Metadata, b: &Metadata) -> bool {
    // Portable best effort; no claim of race-proof hostile-path confinement.
    // Unlike size/mtime, creation time does not change on normal commits.
    matches!((a.created(), b.created()), (Ok(x), Ok(y)) if x == y)
}

pub(crate) fn ensure_same(path: &Path, original: &Metadata) -> Result<(), InspectError> {
    let now = metadata(path).map_err(|_| InspectError::PathChanged)?;
    if same_file(original, &now) {
        Ok(())
    } else {
        Err(InspectError::PathChanged)
    }
}

fn verify_schema(tx: &Transaction<'_>) -> Result<(), InspectError> {
    let mut statement = tx
        .prepare(
            "SELECT
          CASE WHEN length(CAST(type AS BLOB)) <= 32 THEN type END,
          CASE WHEN length(CAST(name AS BLOB)) <= 256 THEN name END,
          CASE WHEN length(CAST(tbl_name AS BLOB)) <= 256 THEN tbl_name END,
          CASE WHEN length(CAST(sql AS BLOB)) <= 4096 THEN sql END,
          sql IS NULL
         FROM sqlite_schema LIMIT 4",
        )
        .map_err(map_sql)?;
    let mut rows = statement.query([]).map_err(map_sql)?;
    let mut found = [false; 3];
    while let Some(row) = rows.next().map_err(map_sql)? {
        let kind: Option<String> = row.get(0).map_err(map_sql)?;
        let name: Option<String> = row.get(1).map_err(map_sql)?;
        let table: Option<String> = row.get(2).map_err(map_sql)?;
        let sql: Option<String> = row.get(3).map_err(map_sql)?;
        let null_sql: bool = row.get(4).map_err(map_sql)?;
        // SQLite stores the original CREATE statement without its terminator.
        // Both historical and current writer emit this exact v1 schema.
        let matched = match (
            kind.as_deref(),
            name.as_deref(),
            table.as_deref(),
            sql.as_deref(),
            null_sql,
        ) {
            (Some("table"), Some("genesis"), Some("genesis"), Some(GENESIS_SCHEMA), false) => 0,
            (
                Some("table"),
                Some("accepted_events"),
                Some("accepted_events"),
                Some(EVENTS_SCHEMA),
                false,
            ) => 1,
            (
                Some("index"),
                Some("sqlite_autoindex_accepted_events_1"),
                Some("accepted_events"),
                None,
                true,
            ) => 2,
            _ => return Err(InspectError::UnsupportedStore),
        };
        if found[matched] {
            return Err(InspectError::UnsupportedStore);
        }
        found[matched] = true;
    }
    if found != [true; 3] {
        return Err(InspectError::UnsupportedStore);
    }
    let count: i64 = tx
        .query_row(
            "SELECT count(*) FROM (SELECT singleton FROM genesis LIMIT 2)",
            [],
            |row| row.get(0),
        )
        .map_err(map_sql)?;
    if count != 1 {
        return Err(InspectError::CorruptLog);
    }
    Ok(())
}

/// Inspect an explicitly supplied existing regular database, with expected
/// genesis supplied separately by the trusted caller. A successful result is
/// one committed transaction snapshot, not a live worker/activity probe.
/// Never creates a database or changes on-disk PRAGMAs. WAL is deliberately
/// unsupported: even an SQLite read-only connection can create WAL sidecars.
/// Use the owned rollback-journal format; never use immutable=1, which could
/// read inconsistent bytes during a concurrent commit. Missing, corrupt or
/// unavailable evidence produces an error, not an empty/success snapshot.
///
/// The path must be in a trusted caller-owned directory. File identity checks
/// reject ordinary replacement during inspection on Unix; other platforms use
/// best-effort creation-time comparison. This is not a hostile-path sandbox
/// (including ABA replacements or a concurrent switch to WAL by another
/// process). The app must not expose arbitrary user-supplied paths.
pub fn inspect(path: &Path, expected: &Genesis) -> Result<TeamExecutionSnapshotV1, InspectError> {
    inspect_inner(path, expected, || {})
}

fn inspect_inner(
    path: &Path,
    expected: &Genesis,
    after_replay: impl FnOnce(),
) -> Result<TeamExecutionSnapshotV1, InspectError> {
    expected.validate().map_err(map_store)?;
    let original = metadata(path)?;
    {
        // Reject WAL before asking SQLite to open, avoiding creation of -shm
        // or -wal even on an otherwise read-only connection.
        let mut file = File::open(path).map_err(|_| InspectError::Unavailable)?;
        if !same_file(
            &original,
            &file.metadata().map_err(|_| InspectError::Unavailable)?,
        ) {
            return Err(InspectError::PathChanged);
        }
        let mut header = [0u8; 20];
        file.read_exact(&mut header)
            .map_err(|_| InspectError::CorruptLog)?;
        if &header[..16] != b"SQLite format 3\0" {
            return Err(InspectError::UnsupportedStore);
        }
        if header[18..20] != [1, 1] {
            return Err(InspectError::UnsupportedStore);
        }
    }
    ensure_same(path, &original)?;
    let mut conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )
    .map_err(map_sql)?;
    conn.busy_timeout(Duration::from_secs(2)).map_err(map_sql)?;
    // In-memory connection configuration, not database writes.
    conn.set_db_config(DbConfig::SQLITE_DBCONFIG_TRUSTED_SCHEMA, false)
        .map_err(map_sql)?;
    let tx = conn.transaction().map_err(map_sql)?;
    let mode: String = tx
        .pragma_query_value(None, "journal_mode", |row| row.get(0))
        .map_err(map_sql)?;
    if mode != "delete" {
        return Err(InspectError::UnsupportedStore);
    }
    crate::verify_store(&tx).map_err(map_store)?;
    verify_schema(&tx)?;
    let (team, _) = load_within(&tx, expected).map_err(map_store)?;
    let projection = project_team(&team).map_err(|_| InspectError::CorruptLog)?;
    after_replay();
    ensure_same(path, &original)?;
    tx.commit().map_err(map_sql)?;
    ensure_same(path, &original)?;
    Ok(projection)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::TeamStore;

    #[test]
    fn replacement_during_snapshot_is_rejected_even_with_same_genesis() {
        let dir = std::env::temp_dir().join(format!(
            "pi-reader-replace-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&dir).unwrap();
        let path = dir.join("team.sqlite3");
        let replacement = dir.join("replacement.sqlite3");
        let genesis = Genesis {
            team_id: "team".into(),
            incarnation_id: "incarnation".into(),
            capacity: 1,
        };
        drop(TeamStore::create(&path, genesis.clone()).unwrap());
        drop(TeamStore::create(&replacement, genesis.clone()).unwrap());
        let outcome = inspect_inner(&path, &genesis, || {
            fs::rename(&replacement, &path).unwrap();
        });
        fs::remove_dir_all(dir).unwrap();
        assert_eq!(outcome, Err(InspectError::PathChanged));
    }
}
