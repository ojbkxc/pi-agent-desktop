//! Executable rehearsal only. Deliberately no arbitrary database path,
//! runtime/desktop/worker access, or arbitrary fixture identity admission.
use serde::Deserialize;
use serde_json::{json, value::RawValue, Value};
use std::{
    fs::{self, DirBuilder},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};
use team_domain::{
    wire::{
        decode_envelope_json, decode_event_json, encode_envelope_json, encode_projection_json,
        project_team,
    },
    ApplyOutcome, Command, Delivery, Envelope, Error as DomainError, Event, Team,
};
use team_store::{
    actor::{ReceiptError, Writer},
    reader::inspect,
    Genesis, StoreError, TeamStore,
};

const BUILTIN: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../tests/fixtures/team-events-v1.json"
));
const MAX_INPUT_BYTES: usize = 64 * 1024;
const OUTPUT_VERSION: u16 = 1;

#[derive(Debug, Clone, Copy)]
enum Failure {
    Usage,
    InputRead,
    InputTooLarge,
    InvalidInput,
    FixtureInvalid,
    TemporaryStore,
    ActorStart,
    ActorAdmission,
    ActorReceipt,
    ActorShutdown,
    EvidenceMismatch,
    Cleanup,
}

impl Failure {
    fn code(self) -> &'static str {
        match self {
            Self::Usage => "usage",
            Self::InputRead => "input_read",
            Self::InputTooLarge => "input_too_large",
            Self::InvalidInput => "invalid_input",
            Self::FixtureInvalid => "fixture_invalid",
            Self::TemporaryStore => "temporary_store",
            Self::ActorStart => "actor_start",
            Self::ActorAdmission => "actor_admission",
            Self::ActorReceipt => "actor_receipt",
            Self::ActorShutdown => "actor_shutdown",
            Self::EvidenceMismatch => "evidence_mismatch",
            Self::Cleanup => "cleanup",
        }
    }

    fn exit_code(self) -> i32 {
        match self {
            Self::Usage | Self::InputRead | Self::InputTooLarge | Self::InvalidInput => 2,
            _ => 1,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FixtureWire {
    team_id: String,
    incarnation_id: String,
    capacity: usize,
    // Preserve the raw event JSON: parsing into Value first would collapse
    // duplicate keys before the strict event codec can reject them.
    events: Vec<Box<RawValue>>,
}

#[derive(Debug, PartialEq, Eq)]
struct Fixture {
    genesis: Genesis,
    events: Vec<Event>,
}

impl Fixture {
    fn decode(input: &str) -> Result<Self, ()> {
        let fixture: FixtureWire = serde_json::from_str(input).map_err(|_| ())?;
        let events = fixture
            .events
            .iter()
            .map(|event| decode_event_json(event.get()).map_err(|_| ()))
            .collect::<Result<Vec<_>, _>>()?;
        Ok(Self {
            genesis: Genesis {
                team_id: fixture.team_id,
                incarnation_id: fixture.incarnation_id,
                capacity: fixture.capacity,
            },
            events,
        })
    }

    fn replay(&self) -> Result<Team, Failure> {
        Team::replay(
            self.genesis.team_id.clone(),
            self.genesis.incarnation_id.clone(),
            self.genesis.capacity,
            self.events.clone(),
        )
        .map_err(|_| Failure::FixtureInvalid)
    }
}

fn bounded_stdin(mut reader: impl Read) -> Result<String, Failure> {
    let mut bytes = Vec::new();
    reader
        .by_ref()
        .take(MAX_INPUT_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| Failure::InputRead)?;
    if bytes.len() > MAX_INPUT_BYTES {
        return Err(Failure::InputTooLarge);
    }
    String::from_utf8(bytes).map_err(|_| Failure::InvalidInput)
}

/// Only our own freshly created directory is removed. No CLI path, legacy
/// application directory or existing database is used, even in stdin mode.
struct TemporaryStore {
    dir: PathBuf,
    removed: bool,
}
impl TemporaryStore {
    fn create() -> Result<Self, Failure> {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| Failure::TemporaryStore)?
            .as_nanos();
        for suffix in 0..16 {
            let dir = std::env::temp_dir().join(format!(
                "owned-team-rehearsal-{}-{now}-{suffix}",
                std::process::id()
            ));
            let mut builder = DirBuilder::new();
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                builder.mode(0o700);
            }
            match builder.create(&dir) {
                Ok(()) => {
                    return Ok(Self {
                        dir,
                        removed: false,
                    })
                }
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(_) => return Err(Failure::TemporaryStore),
            }
        }
        Err(Failure::TemporaryStore)
    }

    fn path(&self) -> PathBuf {
        self.dir.join("fixture.sqlite3")
    }

    fn cleanup(mut self) -> Result<(), Failure> {
        fs::remove_dir_all(&self.dir).map_err(|_| Failure::Cleanup)?;
        self.removed = true;
        Ok(())
    }
}

impl Drop for TemporaryStore {
    fn drop(&mut self) {
        if !self.removed {
            let _ = fs::remove_dir_all(&self.dir);
        }
    }
}

// Exercise the actual native command JSON boundary, even when the input was
// a shared event fixture. Decoding a claim alone is never acceptance.
fn native_command(envelope: &Envelope) -> Result<Envelope, Failure> {
    let json = encode_envelope_json(envelope).map_err(|_| Failure::FixtureInvalid)?;
    decode_envelope_json(&json).map_err(|_| Failure::FixtureInvalid)
}

fn submit(writer: &Writer, envelopes: Vec<Envelope>) -> Result<Vec<ApplyOutcome>, Failure> {
    writer
        .client()
        .try_submit(envelopes)
        .map_err(|_| Failure::ActorAdmission)?
        .wait()
        .map_err(|_| Failure::ActorReceipt)
}

fn expect_domain_rejection(
    writer: &Writer,
    envelope: Envelope,
    wanted: DomainError,
) -> Result<(), Failure> {
    let receipt = writer
        .client()
        .try_submit(vec![native_command(&envelope)?])
        .map_err(|_| Failure::ActorAdmission)?;
    match receipt.wait() {
        Err(ReceiptError::Store(StoreError::Domain(actual))) if actual == wanted => Ok(()),
        _ => Err(Failure::EvidenceMismatch),
    }
}

fn run_database(path: &Path, fixture: &Fixture, expected: Team) -> Result<Value, Failure> {
    let first = fixture.events.first().ok_or(Failure::FixtureInvalid)?;
    let second = fixture.events.get(1).ok_or(Failure::FixtureInvalid)?;

    // Abandon the acknowledgement only, not the operation. A normal shutdown
    // drains it. Exact retry after a real reopen proves durable reconciliation.
    let writer = Writer::create(path.to_owned(), fixture.genesis.clone(), 2)
        .map_err(|_| Failure::ActorStart)?;
    let lost = writer
        .client()
        .try_submit(vec![native_command(&first.envelope)?])
        .map_err(|_| Failure::ActorAdmission)?;
    drop(lost);
    writer.shutdown().map_err(|_| Failure::ActorShutdown)?;
    let writer = Writer::open(path.to_owned(), fixture.genesis.clone(), 2)
        .map_err(|_| Failure::ActorStart)?;
    if submit(&writer, vec![native_command(&first.envelope)?])?
        != vec![ApplyOutcome::Duplicate {
            revision: first.revision,
        }]
    {
        return Err(Failure::EvidenceMismatch);
    }

    let mut stale = second.envelope.clone();
    stale.expected_revision = 0;
    expect_domain_rejection(
        &writer,
        stale,
        DomainError::RevisionConflict {
            current: first.revision,
        },
    )?;
    let mut late_scope = second.envelope.clone();
    late_scope.incarnation_id = "inc-fixture-old".into();
    expect_domain_rejection(&writer, late_scope, DomainError::InvalidIdentity)?;

    // Apply exact fixture commands in bounded ordered batches. Every committed
    // receipt must equal the expected accepted event, including revision/ID.
    for group in fixture.events[1..].chunks(8) {
        let commands = group
            .iter()
            .map(|event| native_command(&event.envelope))
            .collect::<Result<_, _>>()?;
        let actual = submit(&writer, commands)?;
        let expected_receipts: Vec<_> = group.iter().cloned().map(ApplyOutcome::Applied).collect();
        if actual != expected_receipts {
            return Err(Failure::EvidenceMismatch);
        }
    }

    // A closed fixture attempt must not accept a late receipt at the current
    // head. This is distinct from the old-incarnation check above.
    let closed_identity = fixture
        .events
        .iter()
        .find_map(|event| match &event.envelope.command {
            Command::AdmitAttempt { identity } => Some(identity.clone()),
            _ => None,
        })
        .ok_or(Failure::FixtureInvalid)?;
    let mut late_attempt = first.envelope.clone();
    late_attempt.expected_revision = expected.revision();
    late_attempt.command_id = "rehearsal-late-attempt".into();
    late_attempt.command = Command::RecordDelivery {
        identity: closed_identity,
        delivery: Delivery::Sent,
    };
    expect_domain_rejection(&writer, late_attempt, DomainError::InvalidTransition)?;
    writer.shutdown().map_err(|_| Failure::ActorShutdown)?;

    // Independent read/replay of the durable log, not the actor's memory.
    let mut reopened =
        TeamStore::open(path, fixture.genesis.clone()).map_err(|_| Failure::TemporaryStore)?;
    let observed = reopened.load().map_err(|_| Failure::EvidenceMismatch)?;
    if observed != expected {
        return Err(Failure::EvidenceMismatch);
    }
    drop(reopened);
    let projection = inspect(path, &fixture.genesis).map_err(|_| Failure::EvidenceMismatch)?;
    if projection != project_team(&expected).map_err(|_| Failure::EvidenceMismatch)? {
        return Err(Failure::EvidenceMismatch);
    }
    let projection_json =
        encode_projection_json(&projection).map_err(|_| Failure::EvidenceMismatch)?;
    let projection_json: Value =
        serde_json::from_str(&projection_json).map_err(|_| Failure::EvidenceMismatch)?;
    Ok(json!({
        "schemaVersion": OUTPUT_VERSION,
        "ok": true,
        "source": "synthetic-fixture",
        "appliedEvents": fixture.events.len(),
        "finalRevision": observed.revision(),
        "checks": {
            "abandonedAcknowledgementReconciled": true,
            "duplicateIdempotent": true,
            "staleRevisionRejected": true,
            "lateScopeRejected": true,
            "lateAttemptRejected": true,
            "orderedReceiptsVerified": true,
            "restartReplayMatches": true
        },
        "projection": projection_json
    }))
}

fn run() -> Result<Value, Failure> {
    let args: Vec<_> = std::env::args_os().skip(1).take(2).collect();
    let supplied = match args.as_slice() {
        [arg] if arg == "--fixture" => None,
        [arg] if arg == "--stdin" => Some(bounded_stdin(io::stdin().lock())?),
        _ => return Err(Failure::Usage),
    };
    let fixture = Fixture::decode(BUILTIN).map_err(|_| Failure::FixtureInvalid)?;
    if let Some(input) = supplied {
        // Stdin is a fixture transport, NOT a general mutation CLI. Reject any
        // different content before creating a database or echoing a value.
        let submitted = Fixture::decode(&input).map_err(|_| Failure::InvalidInput)?;
        if submitted != fixture {
            return Err(Failure::InvalidInput);
        }
    }
    let expected = fixture.replay()?;
    let store = TemporaryStore::create()?;
    let result = run_database(&store.path(), &fixture, expected);
    // Cleanup is checked explicitly on both success and failure. No owned
    // database or internal path leaks into structured output.
    store.cleanup()?;
    result.map(|mut output| {
        output["checks"]["temporaryStoreRemoved"] = json!(true);
        output
    })
}

fn main() {
    let (output, exit) = match run() {
        Ok(output) => (output, 0),
        Err(error) => (
            json!({ "schemaVersion": OUTPUT_VERSION, "ok": false, "error": { "code": error.code() } }),
            error.exit_code(),
        ),
    };
    // Output comes only from the fixed fixture or a stable error code; do not
    // include paths, raw input, SQL errors, environment, or stack traces.
    if writeln!(io::stdout().lock(), "{output}").is_err() {
        // Consumer disconnected after the owned database was closed/cleaned.
        std::process::exit(1);
    }
    if exit != 0 {
        std::process::exit(exit);
    }
}
