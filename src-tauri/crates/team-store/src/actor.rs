//! One owner thread for an explicitly opened/created prototype database.
//! Producers cannot queue unbounded work or infer rollback from a lost reply.
//! This actor is not an OS-wide exclusive writer lock, a scheduler, or a live
//! desktop integration. SQLite continues to serialize other connections.
use crate::{Genesis, StoreError, TeamStore, MAX_BATCH_COMMANDS};
use std::{
    fmt,
    path::PathBuf,
    sync::{mpsc, Arc, Mutex},
    thread::{self, JoinHandle},
};
use team_domain::{wire::encode_envelope_json, ApplyOutcome, Envelope};

/// Bounds the number of queued requests, in addition to one in service.
pub const MAX_QUEUE_BATCHES: usize = 64;

#[derive(Debug)]
pub enum StartError {
    InvalidQueueCapacity,
    Spawn(std::io::Error),
    Store(StoreError),
    OwnerLost,
}
impl fmt::Display for StartError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidQueueCapacity => {
                write!(f, "writer queue capacity must be 1..={MAX_QUEUE_BATCHES}")
            }
            Self::Spawn(error) => write!(f, "writer thread failed to start: {error}"),
            Self::Store(error) => write!(f, "writer store initialization failed: {error}"),
            Self::OwnerLost => write!(f, "writer thread disconnected during initialization"),
        }
    }
}
impl std::error::Error for StartError {}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AdmissionKind {
    InvalidBatch,
    InvalidEnvelope,
    Full,
    Closed,
}

/// A returned batch was NOT admitted by this actor. The caller retains exact
/// envelopes/IDs for an explicit later decision. Never silently retry.
#[derive(Debug)]
pub struct AdmissionError {
    pub kind: AdmissionKind,
    pub batch: Vec<Envelope>,
}
impl fmt::Display for AdmissionError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "writer request not admitted: {:?}", self.kind)
    }
}
impl std::error::Error for AdmissionError {}

#[derive(Debug)]
pub enum ReceiptError {
    /// Exact store error. This is not a blanket proof that a filesystem/commit
    /// fault cannot have reached persistence; reconcile uncertain I/O failures.
    Store(StoreError),
    /// Admitted but acknowledgement disconnected. The database may have
    /// committed: reconcile or retry only with the exact original envelopes.
    Unknown,
}
impl fmt::Display for ReceiptError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Store(error) => write!(f, "writer store returned error: {error}"),
            Self::Unknown => write!(f, "writer acknowledgement lost; outcome unknown"),
        }
    }
}
impl std::error::Error for ReceiptError {}

/// An admitted one-shot acknowledgement. Dropping it abandons the reply, NOT
/// the queued transaction. No cancellation or automatic retry is implied.
#[derive(Debug)]
pub struct PendingReceipt {
    reply: mpsc::Receiver<Result<Vec<ApplyOutcome>, StoreError>>,
}
impl PendingReceipt {
    /// Blocks until the owner replies after commit or reports a store error.
    pub fn wait(self) -> Result<Vec<ApplyOutcome>, ReceiptError> {
        self.reply
            .recv()
            .map_err(|_| ReceiptError::Unknown)?
            .map_err(ReceiptError::Store)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShutdownError {
    OwnerPanicked,
}
impl fmt::Display for ShutdownError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "writer thread did not finish normally; admitted outcomes may be unknown"
        )
    }
}
impl std::error::Error for ShutdownError {}

struct Request {
    batch: Vec<Envelope>,
    reply: mpsc::SyncSender<Result<Vec<ApplyOutcome>, StoreError>>,
}
type Admission = Arc<Mutex<Option<mpsc::SyncSender<Request>>>>;

/// Clonable admission handle. All handles share the same sender, so closing
/// that sender is an atomic admission boundary with no stray producer clones.
#[derive(Clone)]
pub struct WriterClient {
    admission: Admission,
}

impl WriterClient {
    /// Try to enqueue one bounded atomic batch; never waits for queue capacity.
    /// A successful return means admitted, not yet committed. All producers
    /// serialize only the brief admission check/send, not SQLite execution.
    pub fn try_submit(&self, batch: Vec<Envelope>) -> Result<PendingReceipt, AdmissionError> {
        if batch.is_empty() || batch.len() > MAX_BATCH_COMMANDS {
            return Err(AdmissionError {
                kind: AdmissionKind::InvalidBatch,
                batch,
            });
        }
        // Native ID and payload wire shape limits also bound queued memory.
        // No live domain transition is inferred from this static validation.
        if batch
            .iter()
            .any(|envelope| encode_envelope_json(envelope).is_err())
        {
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

/// Owns the single connection thread and guarantees orderly shutdown on
/// normal Drop. The application must construct at most one writer actor per
/// database; separate actors/processes are still subject to SQLite locking.
pub struct Writer {
    admission: Admission,
    owner: Option<JoinHandle<()>>,
}

enum StartMode {
    Create,
    Open,
}

impl Writer {
    pub fn create(
        path: PathBuf,
        genesis: Genesis,
        queue_capacity: usize,
    ) -> Result<Self, StartError> {
        Self::start(path, genesis, queue_capacity, StartMode::Create)
    }
    pub fn open(
        path: PathBuf,
        genesis: Genesis,
        queue_capacity: usize,
    ) -> Result<Self, StartError> {
        Self::start(path, genesis, queue_capacity, StartMode::Open)
    }

    fn start(
        path: PathBuf,
        genesis: Genesis,
        queue_capacity: usize,
        mode: StartMode,
    ) -> Result<Self, StartError> {
        if !(1..=MAX_QUEUE_BATCHES).contains(&queue_capacity) {
            return Err(StartError::InvalidQueueCapacity);
        }
        let (sender, receiver) = mpsc::sync_channel::<Request>(queue_capacity);
        let (initialized, startup) = mpsc::sync_channel(1);
        let owner = thread::Builder::new()
            .name("team-store-writer".into())
            .spawn(move || {
                let store = match mode {
                    StartMode::Create => TeamStore::create(&path, genesis),
                    StartMode::Open => TeamStore::open(&path, genesis),
                };
                let mut store = match store {
                    Ok(store) => {
                        if initialized.send(Ok(())).is_err() {
                            return;
                        }
                        store
                    }
                    Err(error) => {
                        let _ = initialized.send(Err(error));
                        return;
                    }
                };
                // Dropping the only producer sender closes admission. The receiver
                // keeps draining already accepted work in FIFO order until empty.
                // A missing receiver for an individual reply does not cancel or
                // retry that database operation and cannot delay the next request.
                for request in receiver {
                    let outcome = store.apply_batch(request.batch);
                    let _ = request.reply.send(outcome);
                }
            })
            .map_err(StartError::Spawn)?;
        match startup.recv() {
            Ok(Ok(())) => Ok(Self {
                admission: Arc::new(Mutex::new(Some(sender))),
                owner: Some(owner),
            }),
            Ok(Err(error)) => {
                let _ = owner.join();
                Err(StartError::Store(error))
            }
            Err(_) => {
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

    /// Stop accepting requests, drain all admitted work, join the owner.
    /// Normal return means all accepted work obtained a store outcome (a
    /// caller may have discarded the response). A panic leaves unanswered
    /// receipts unknown; there is intentionally no automatic restart/replay.
    pub fn shutdown(mut self) -> Result<(), ShutdownError> {
        self.close_and_join()
    }

    fn close_and_join(&mut self) -> Result<(), ShutdownError> {
        // If a producer panicked in the mutex, close admission anyway.
        let mut admission = self
            .admission
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        admission.take();
        drop(admission);
        if let Some(owner) = self.owner.take() {
            owner.join().map_err(|_| ShutdownError::OwnerPanicked)?;
        }
        Ok(())
    }
}

impl Drop for Writer {
    fn drop(&mut self) {
        // No detached writer after normal drop. It can block while the bounded
        // backlog drains; use explicit shutdown to observe abnormal outcome.
        let _ = self.close_and_join();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lost_acknowledgement_is_unknown_not_definite_rollback() {
        let (reply, receiver) = mpsc::sync_channel(1);
        let pending = PendingReceipt { reply: receiver };
        drop(reply);
        assert!(matches!(pending.wait(), Err(ReceiptError::Unknown)));
    }
}
