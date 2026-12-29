//! Bounded single-owner V2 writer prototype. A trusted synthetic profile
//! capability is required; no public IPC, live worker or legacy integration.
use crate::{
    actor::{AdmissionKind, MAX_QUEUE_BATCHES},
    baseline_v2_store::{Genesis, StoreErrorV2},
    owned_storage::{OwnedProfile, StorageError},
    owned_v2::{AdapterError, OwnedV2Writer},
    MAX_BATCH_COMMANDS,
};
use std::{
    fmt,
    sync::{mpsc, Arc, Mutex},
    thread::{self, JoinHandle},
    time::Duration,
};
use team_domain::baseline_v2::{Command, Envelope, Outcome};

#[derive(Debug)]
pub enum StartError {
    InvalidQueueCapacity,
    Spawn,
    Store(AdapterError),
    OwnerLost,
}
#[derive(Debug)]
pub struct AdmissionError {
    pub kind: AdmissionKind,
    /// Not admitted; original batch remains available for explicit decision.
    pub batch: Vec<Envelope>,
}
#[derive(Debug)]
pub enum ReceiptError {
    /// Adapter established rejection (no successful committed outcome).
    Rejected(AdapterError),
    /// Owner intentionally stopped before starting this already admitted batch.
    NotAttempted,
    /// Timeout, lost owner/ack, or uncertain durable transaction. No retry.
    Unknown,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShutdownError {
    OwnerPanicked,
    WriterInvalidated,
}
impl fmt::Display for StartError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidQueueCapacity => {
                write!(f, "V2 queue capacity must be 1..={MAX_QUEUE_BATCHES}")
            }
            Self::Spawn => f.write_str("V2 owner thread failed to start"),
            Self::Store(error) => write!(f, "V2 owner initialization denied: {error}"),
            Self::OwnerLost => f.write_str("V2 owner disconnected during initialization"),
        }
    }
}
impl std::error::Error for StartError {}
impl fmt::Display for AdmissionError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "V2 batch not admitted: {:?}", self.kind)
    }
}
impl std::error::Error for AdmissionError {}
impl fmt::Display for ReceiptError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Rejected(error) => write!(f, "V2 batch rejected: {error}"),
            Self::NotAttempted => f.write_str("V2 owner stopped before attempting batch"),
            Self::Unknown => {
                f.write_str("V2 acknowledgement outcome unknown; reconcile before any retry")
            }
        }
    }
}
impl std::error::Error for ReceiptError {}
impl fmt::Display for ShutdownError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::OwnerPanicked => {
                f.write_str("V2 owner panicked; admitted outcomes may be unknown")
            }
            Self::WriterInvalidated => f.write_str("V2 owner invalidated; reconcile receipts"),
        }
    }
}
impl std::error::Error for ShutdownError {}

type Response = Result<Vec<Outcome>, ReceiptError>;
#[derive(Debug)]
pub struct PendingReceipt {
    reply: mpsc::Receiver<Response>,
}
impl PendingReceipt {
    pub fn wait(self) -> Response {
        self.reply.recv().unwrap_or(Err(ReceiptError::Unknown))
    }
    /// Timeout abandons only the reply, not an admitted transaction. The
    /// caller must explicitly reconcile via replay; no cancellation/retry.
    pub fn wait_timeout(self, timeout: Duration) -> Response {
        self.reply
            .recv_timeout(timeout)
            .unwrap_or(Err(ReceiptError::Unknown))
    }
}
struct Request {
    batch: Vec<Envelope>,
    reply: mpsc::SyncSender<Response>,
}
type Admission = Arc<Mutex<Option<mpsc::SyncSender<Request>>>>;

#[derive(Clone)]
pub struct WriterClient {
    admission: Admission,
}
fn close(admission: &Admission) {
    admission
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .take();
}
fn bounded(envelope: &Envelope) -> bool {
    // V2 namespaced tokens are at most 55 fixture + kind + 48 suffix.
    // Also cap allocated capacity, not just length, since these are owned
    // typed values. Domain truth/identity/CAS is checked in the transaction.
    fn token(s: &String) -> bool {
        s.len() <= 128 && s.capacity() <= 128
    }
    let command_ok = match &envelope.command {
        Command::AdmitTask { task_id } => token(task_id),
        Command::ReportResult { task_id, result_id }
        | Command::AcceptResult { task_id, result_id }
        | Command::RejectResult { task_id, result_id } => token(task_id) && token(result_id),
    };
    token(&envelope.team_id)
        && token(&envelope.incarnation_id)
        && token(&envelope.command_id)
        && token(&envelope.actor_id)
        && command_ok
}
impl WriterClient {
    /// Nonblocking admission; at most queue_capacity batches plus one active.
    pub fn try_submit(&self, batch: Vec<Envelope>) -> Result<PendingReceipt, AdmissionError> {
        if batch.is_empty()
            || batch.len() > MAX_BATCH_COMMANDS
            || batch.capacity() > MAX_BATCH_COMMANDS
        {
            return Err(AdmissionError {
                kind: AdmissionKind::InvalidBatch,
                batch,
            });
        }
        if batch.iter().any(|envelope| !bounded(envelope)) {
            return Err(AdmissionError {
                kind: AdmissionKind::InvalidEnvelope,
                batch,
            });
        }
        let admission = match self.admission.lock() {
            Ok(admission) => admission,
            Err(_) => {
                return Err(AdmissionError {
                    kind: AdmissionKind::Closed,
                    batch,
                })
            }
        };
        let Some(sender) = admission.as_ref() else {
            return Err(AdmissionError {
                kind: AdmissionKind::Closed,
                batch,
            });
        };
        let (reply, receiver) = mpsc::sync_channel(1);
        match sender.try_send(Request { batch, reply }) {
            Ok(()) => Ok(PendingReceipt { reply: receiver }),
            Err(mpsc::TrySendError::Full(request)) => Err(AdmissionError {
                kind: AdmissionKind::Full,
                batch: request.batch,
            }),
            Err(mpsc::TrySendError::Disconnected(request)) => Err(AdmissionError {
                kind: AdmissionKind::Closed,
                batch: request.batch,
            }),
        }
    }
}

/// The single owner retains the pinned inode lease until connection closure.
/// Only Linux supports this exclusive lease/restart prototype; no fallback.
pub struct Writer {
    admission: Admission,
    owner: Option<JoinHandle<Result<(), ShutdownError>>>,
}
enum StartMode {
    Create,
    Resume {
        revision: u64,
        head: String,
    },
    CreateReviewed {
        digest: String,
    },
    ResumeReviewed {
        digest: String,
        revision: u64,
        head: String,
    },
}
impl Writer {
    pub fn create(
        profile: OwnedProfile,
        genesis: Genesis,
        opted_in: bool,
        queue_capacity: usize,
    ) -> Result<Self, StartError> {
        Self::start(
            profile,
            genesis,
            opted_in,
            queue_capacity,
            StartMode::Create,
        )
    }
    pub fn resume(
        profile: OwnedProfile,
        genesis: Genesis,
        expected_revision: u64,
        expected_head_sha256: String,
        opted_in: bool,
        queue_capacity: usize,
    ) -> Result<Self, StartError> {
        Self::start(
            profile,
            genesis,
            opted_in,
            queue_capacity,
            StartMode::Resume {
                revision: expected_revision,
                head: expected_head_sha256,
            },
        )
    }
    pub(crate) fn create_reviewed(
        profile: OwnedProfile,
        genesis: Genesis,
        digest: String,
        queue_capacity: usize,
    ) -> Result<Self, StartError> {
        Self::start(
            profile,
            genesis,
            true,
            queue_capacity,
            StartMode::CreateReviewed { digest },
        )
    }
    pub(crate) fn resume_reviewed(
        profile: OwnedProfile,
        genesis: Genesis,
        digest: String,
        revision: u64,
        head: String,
        queue_capacity: usize,
    ) -> Result<Self, StartError> {
        Self::start(
            profile,
            genesis,
            true,
            queue_capacity,
            StartMode::ResumeReviewed {
                digest,
                revision,
                head,
            },
        )
    }
    fn start(
        profile: OwnedProfile,
        genesis: Genesis,
        opted_in: bool,
        queue_capacity: usize,
        mode: StartMode,
    ) -> Result<Self, StartError> {
        if !opted_in {
            return Err(StartError::Store(StorageError::OptInRequired.into()));
        }
        if !cfg!(target_os = "linux") {
            return Err(StartError::Store(StorageError::UnsupportedPlatform.into()));
        }
        if !(1..=MAX_QUEUE_BATCHES).contains(&queue_capacity) {
            return Err(StartError::InvalidQueueCapacity);
        }
        let (sender, receiver) = mpsc::sync_channel::<Request>(queue_capacity);
        let admission = Arc::new(Mutex::new(Some(sender)));
        let owner_admission = Arc::clone(&admission);
        let (initialized, startup) = mpsc::sync_channel(1);
        let owner = thread::Builder::new()
            .name("owned-v2-writer".into())
            .spawn(move || {
                let store = match mode {
                    StartMode::Create => OwnedV2Writer::create(&profile, genesis, opted_in),
                    StartMode::CreateReviewed { digest } => {
                        OwnedV2Writer::create_reviewed(&profile, genesis, &digest, opted_in)
                    }
                    StartMode::ResumeReviewed {
                        digest,
                        revision,
                        head,
                    } => OwnedV2Writer::resume_reviewed(
                        &profile, genesis, &digest, revision, &head, opted_in,
                    ),
                    StartMode::Resume { revision, head } => {
                        OwnedV2Writer::resume(&profile, genesis, revision, &head, opted_in)
                    }
                };
                let mut store = match store {
                    Ok(store) => {
                        if initialized.send(Ok(())).is_err() {
                            return Err(ShutdownError::WriterInvalidated);
                        }
                        store
                    }
                    Err(error) => {
                        let _ = initialized.send(Err(error));
                        return Err(ShutdownError::WriterInvalidated);
                    }
                };
                run_owner(&mut store, receiver, &owner_admission)
            })
            .map_err(|_| StartError::Spawn)?;
        match startup.recv() {
            Ok(Ok(())) => Ok(Self {
                admission,
                owner: Some(owner),
            }),
            Ok(Err(error)) => {
                close(&admission);
                let _ = owner.join();
                Err(StartError::Store(error))
            }
            Err(_) => {
                close(&admission);
                let _ = owner.join();
                Err(StartError::OwnerLost)
            }
        }
    }
    pub fn client(&self) -> WriterClient {
        WriterClient {
            admission: self.admission.clone(),
        }
    }
    pub fn shutdown(mut self) -> Result<(), ShutdownError> {
        self.close_and_join()
    }
    fn close_and_join(&mut self) -> Result<(), ShutdownError> {
        close(&self.admission);
        if let Some(owner) = self.owner.take() {
            owner.join().map_err(|_| ShutdownError::OwnerPanicked)?
        } else {
            Ok(())
        }
    }
}
impl Drop for Writer {
    fn drop(&mut self) {
        let _ = self.close_and_join();
    }
}
fn run_owner(
    store: &mut OwnedV2Writer,
    receiver: mpsc::Receiver<Request>,
    admission: &Admission,
) -> Result<(), ShutdownError> {
    // Normal shutdown drains the accepted FIFO. An uncertain or invalid
    // writer closes admission and acknowledges remaining admitted requests
    // as not attempted. A lost reply never blocks or cancels a transaction.
    for request in &receiver {
        let (outcome, fatal) = match store.apply_batch(request.batch) {
            Ok(outcomes) => (Ok(outcomes), false),
            Err(AdapterError::WriteOutcomeUnknown) => (Err(ReceiptError::Unknown), true),
            Err(
                error @ AdapterError::Journal(
                    StoreErrorV2::Domain(_)
                    | StoreErrorV2::LimitExceeded
                    | StoreErrorV2::InvalidBatchSize,
                ),
            ) => (Err(ReceiptError::Rejected(error)), false),
            Err(error) => (Err(ReceiptError::Rejected(error)), true),
        };
        if fatal {
            close(admission);
        }
        let _ = request.reply.send(outcome);
        if fatal {
            for waiting in receiver {
                let _ = waiting.reply.send(Err(ReceiptError::NotAttempted));
            }
            return Err(ShutdownError::WriterInvalidated);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn disconnected_or_timed_out_receipts_are_unknown() {
        let (tx, rx) = mpsc::sync_channel(1);
        assert!(matches!(
            PendingReceipt { reply: rx }.wait_timeout(Duration::ZERO),
            Err(ReceiptError::Unknown)
        ));
        assert!(tx.send(Err(ReceiptError::NotAttempted)).is_err());
        let (tx, rx) = mpsc::sync_channel(1);
        drop(tx);
        assert!(matches!(
            PendingReceipt { reply: rx }.wait(),
            Err(ReceiptError::Unknown)
        ));
    }
    #[cfg(target_os = "linux")]
    #[test]
    fn actual_rollback_fault_closes_owner_and_backlog_never_attempted() {
        use crate::baseline_v2_store::plan_sha256;
        use crate::owned_storage::{OwnedProfile, PROFILE_BASENAME};
        use std::{
            fs,
            time::{SystemTime, UNIX_EPOCH},
        };
        use team_domain::baseline_v2::Plan;
        let scratch = std::env::temp_dir().join(format!(
            "pi-v2-actor-rollback-fault-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&scratch).unwrap();
        struct Cleanup(std::path::PathBuf);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }
        let _cleanup = Cleanup(scratch.clone());
        let root = fs::canonicalize(&scratch).unwrap().join(PROFILE_BASENAME);
        fs::create_dir(&root).unwrap();
        let raw: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/synthetic-team-plan-v2.json"
        ))
        .unwrap();
        let plan: Plan = serde_json::from_value(raw["plan"].clone()).unwrap();
        let genesis = Genesis::new(plan.clone(), &plan_sha256(&plan).unwrap()).unwrap();
        let first: Envelope = serde_json::from_value(raw["steps"][1]["envelope"].clone()).unwrap();
        let second: Envelope = serde_json::from_value(raw["steps"][2]["envelope"].clone()).unwrap();
        let mut invalid: Envelope =
            serde_json::from_value(raw["steps"][0]["envelope"].clone()).unwrap();
        invalid.expected_revision = 1;
        let profile = OwnedProfile::create(&root, "profile", true).unwrap();
        let mut writer = OwnedV2Writer::create(&profile, genesis.clone(), true).unwrap();
        writer.deny_rollback_for_test();
        let (sender, receiver) = mpsc::sync_channel(2);
        let admission = Arc::new(Mutex::new(Some(sender)));
        let client = WriterClient {
            admission: Arc::clone(&admission),
        };
        // Both batches enter the actual owner FIFO before execution begins.
        let failing = client.try_submit(vec![first.clone(), invalid]).unwrap();
        let waiting = client.try_submit(vec![second]).unwrap();
        assert_eq!(
            run_owner(&mut writer, receiver, &admission),
            Err(ShutdownError::WriterInvalidated)
        );
        assert!(matches!(failing.wait(), Err(ReceiptError::Unknown)));
        assert!(matches!(waiting.wait(), Err(ReceiptError::NotAttempted)));
        assert_eq!(
            client.try_submit(vec![first.clone()]).unwrap_err().kind,
            AdmissionKind::Closed
        );
        assert!(matches!(
            writer.inspect(),
            Err(AdapterError::WriterInvalidated)
        ));
        drop(writer);
        let read = crate::owned_v2::OwnedV2Reader::open(&profile, genesis.clone(), true).unwrap();
        let receipt = read.inspect_receipt().unwrap();
        assert_eq!(receipt.revision, 0);
        assert!(receipt.events.is_empty());
        #[cfg(target_os = "linux")]
        {
            let resumed = Writer::resume(
                OwnedProfile::open_for_resume(&root, "profile", true).unwrap(),
                genesis.clone(),
                receipt.revision,
                receipt.head_sha256,
                true,
                1,
            )
            .unwrap();
            assert!(matches!(
                resumed
                    .client()
                    .try_submit(vec![first.clone()])
                    .unwrap()
                    .wait()
                    .unwrap()[0],
                Outcome::Applied(_)
            ));
            assert_eq!(
                resumed
                    .client()
                    .try_submit(vec![first])
                    .unwrap()
                    .wait()
                    .unwrap(),
                vec![Outcome::Duplicate { revision: 1 }]
            );
            resumed.shutdown().unwrap();
            assert_eq!(read.inspect().unwrap().revision(), 1);
        }
    }
}
