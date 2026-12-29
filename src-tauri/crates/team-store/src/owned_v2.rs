//! Narrow adapter between the independent owned directory capability and the
//! V2 journal. Only validated synthetic plans, fixed filenames and prior
//! trusted profile admission; never a client path, legacy store or live worker.
use crate::{
    baseline_v2_store::{Genesis, StoreErrorV2},
    owned_storage::{OwnedProfile, StorageError},
};
use std::fmt;
use team_domain::baseline_v2::{Envelope, Outcome, Team};

#[derive(Debug)]
pub enum AdapterError {
    Storage(StorageError),
    Journal(StoreErrorV2),
    /// A write reached the journal boundary but its durable outcome cannot be
    /// established safely. Do not translate to rollback or auto-retry.
    WriteOutcomeUnknown,
    /// Previously admitted writer capability has been invalidated.
    WriterInvalidated,
    /// Explicit recovery checkpoint no longer matches the durable journal.
    CheckpointMismatch,
}
impl From<StorageError> for AdapterError {
    fn from(error: StorageError) -> Self {
        Self::Storage(error)
    }
}
impl From<StoreErrorV2> for AdapterError {
    fn from(error: StoreErrorV2) -> Self {
        Self::Journal(error)
    }
}
impl fmt::Display for AdapterError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Storage(error) => write!(f, "owned storage: {error}"),
            Self::Journal(error) => write!(f, "owned journal: {error}"),
            Self::WriteOutcomeUnknown => f.write_str("write_outcome_unknown"),
            Self::WriterInvalidated => f.write_str("writer_invalidated"),
            Self::CheckpointMismatch => f.write_str("checkpoint_mismatch"),
        }
    }
}
impl std::error::Error for AdapterError {}

#[cfg(unix)]
mod unix {
    use super::*;
    use crate::{
        baseline_v2_store::{inspect, TeamStoreV2},
        owned_storage::{OwnedTeam, TeamIdentity, V2DatabasePin, V2Pin},
    };
    use std::path::{Path, PathBuf};

    fn identity(genesis: &Genesis) -> TeamIdentity {
        TeamIdentity {
            team_id: genesis.plan().team_id.clone(),
            incarnation_id: genesis.plan().incarnation_id.clone(),
        }
    }
    fn require_synthetic(genesis: &Genesis, opted_in: bool) -> Result<(), AdapterError> {
        if !opted_in {
            return Err(StorageError::OptInRequired.into());
        }
        // Genesis already validates the full V2 Plan and caller-supplied
        // digest. Repeat the explicit synthetic-only guard at this boundary.
        if genesis.plan().kind != "synthetic-team-plan-v2"
            || !genesis.plan().fixture_id.starts_with("fixture-")
        {
            return Err(StoreErrorV2::InvalidGenesis.into());
        }
        Ok(())
    }

    struct Scope {
        team: OwnedTeam,
        pin: V2Pin,
        database: V2DatabasePin,
        genesis: Genesis,
    }
    impl Scope {
        fn checked(&self) -> Result<PathBuf, AdapterError> {
            self.team.checked_directory()?;
            self.team.check_v2_plan_pin(&self.pin)?;
            self.team.check_v2_database(&self.database)?;
            Ok(self.team.v2_database_path()?)
        }
        fn read<T>(
            &self,
            reader: impl FnOnce(&Path, &Genesis) -> Result<T, StoreErrorV2>,
        ) -> Result<T, AdapterError> {
            let path = self.checked()?;
            let result = reader(&path, &self.genesis);
            // Discard even a successful snapshot if any pinned directory,
            // plan marker or DB identity changed during the transaction.
            self.checked()?;
            Ok(result?)
        }
    }

    /// Explicitly synthetic V2 journal admission. Linux writers hold an
    /// exclusive pinned DB lease; no construction from a client path.
    pub struct OwnedV2Writer {
        // SQLite connection closes before scope releases its pinned lease.
        store: Option<TeamStoreV2>,
        scope: Scope,
    }
    impl OwnedV2Writer {
        pub fn create(
            profile: &OwnedProfile,
            genesis: Genesis,
            opted_in: bool,
        ) -> Result<Self, AdapterError> {
            Self::create_inner(profile, genesis, None, opted_in, |_| {})
        }
        pub(crate) fn create_reviewed(
            profile: &OwnedProfile,
            genesis: Genesis,
            digest: &str,
            opted_in: bool,
        ) -> Result<Self, AdapterError> {
            Self::create_inner(profile, genesis, Some(digest), opted_in, |_| {})
        }
        fn create_inner(
            profile: &OwnedProfile,
            genesis: Genesis,
            review: Option<&str>,
            opted_in: bool,
            after_create: impl FnOnce(&Path),
        ) -> Result<Self, AdapterError> {
            require_synthetic(&genesis, opted_in)?;
            let team = profile.create_v2_team(&identity(&genesis))?;
            team.checked_write_directory()?;
            // Reserve the one fixed name descriptor-relatively, then capture
            // that exact inode in a durable scope marker before SQLite opens.
            let reserved = team.reserve_v2_database()?;
            let database = team.pin_v2_database()?;
            #[cfg(target_os = "linux")]
            database.acquire_writer_lease()?;
            let reserved_metadata = reserved.metadata().map_err(|_| StorageError::Unavailable)?;
            if !database.matches(&reserved_metadata) {
                return Err(StorageError::PathChanged.into());
            }
            let pin = team.create_v2_plan_pin(genesis.plan_sha256(), review, &database)?;
            team.check_v2_plan_pin(&pin)?;
            team.check_v2_database(&database)?;
            let path = team.v2_database_path()?;
            let store = TeamStoreV2::create_reserved(&path, genesis.clone(), reserved)?;
            after_create(&path);
            // Bind to the core's original exclusive reservation, never a
            // later pathname snapshot. Also re-check actual pinned path.
            if !database.matches(store.original_file_metadata()) {
                return Err(StorageError::PathChanged.into());
            }
            let scope = Scope {
                team,
                pin,
                database,
                genesis,
            };
            scope.checked()?;
            // Independent read-only snapshot ensures genesis/format and
            // fixed path actually describe the newly created empty log.
            let snapshot = scope.read(inspect)?;
            if snapshot.revision() != 0 {
                return Err(StoreErrorV2::CorruptLog.into());
            }
            Ok(Self {
                scope,
                store: Some(store),
            })
        }

        /// Explicit resume of a clean existing Linux-local synthetic journal.
        /// Caller must supply a separately reviewed, exact committed checkpoint.
        /// No recovery/retry of pending external effects or arbitrary path.
        pub fn resume(
            profile: &OwnedProfile,
            genesis: Genesis,
            expected_revision: u64,
            expected_head_sha256: &str,
            opted_in: bool,
        ) -> Result<Self, AdapterError> {
            Self::resume_inner(
                profile,
                genesis,
                None,
                expected_revision,
                expected_head_sha256,
                opted_in,
            )
        }
        pub(crate) fn resume_reviewed(
            profile: &OwnedProfile,
            genesis: Genesis,
            digest: &str,
            expected_revision: u64,
            expected_head_sha256: &str,
            opted_in: bool,
        ) -> Result<Self, AdapterError> {
            Self::resume_inner(
                profile,
                genesis,
                Some(digest),
                expected_revision,
                expected_head_sha256,
                opted_in,
            )
        }
        fn resume_inner(
            profile: &OwnedProfile,
            genesis: Genesis,
            review: Option<&str>,
            expected_revision: u64,
            expected_head_sha256: &str,
            opted_in: bool,
        ) -> Result<Self, AdapterError> {
            require_synthetic(&genesis, opted_in)?;
            #[cfg(not(target_os = "linux"))]
            {
                let _ = (profile, review, expected_revision, expected_head_sha256);
                return Err(StorageError::UnsupportedPlatform.into());
            }
            #[cfg(target_os = "linux")]
            {
                let team = profile.resume_v2_team(&identity(&genesis))?;
                let database = team.pin_v2_database()?;
                database.acquire_writer_lease()?;
                let pin = team.open_v2_plan_pin(genesis.plan_sha256(), review, &database)?;
                let scope = Scope {
                    team,
                    pin,
                    database,
                    genesis,
                };
                scope.team.require_clean_v2_sidecars()?;
                let receipt = scope.read(crate::baseline_v2_store::inspect_receipt)?;
                if receipt.revision != expected_revision
                    || receipt.head_sha256 != expected_head_sha256
                {
                    return Err(AdapterError::CheckpointMismatch);
                }
                scope.team.require_clean_v2_sidecars()?;
                let path = scope.checked()?;
                let store = TeamStoreV2::open(&path, scope.genesis.clone())?;
                if !scope.database.matches(store.original_file_metadata()) {
                    return Err(StorageError::PathChanged.into());
                }
                // Recheck exact evidence after opening the actual writer.
                let receipt = scope.read(crate::baseline_v2_store::inspect_receipt)?;
                if receipt.revision != expected_revision
                    || receipt.head_sha256 != expected_head_sha256
                {
                    return Err(AdapterError::CheckpointMismatch);
                }
                Ok(Self {
                    store: Some(store),
                    scope,
                })
            }
        }

        /// Trusted synthetic envelopes only, never worker execution. Any
        /// observed identity change invalidates this writer. If a transaction
        /// was attempted but scope/connection evidence disappeared, report
        /// unknown rather than returning an ambiguous durable receipt.
        pub fn apply_batch(
            &mut self,
            envelopes: Vec<Envelope>,
        ) -> Result<Vec<Outcome>, AdapterError> {
            self.apply_inner(envelopes, |_| {})
        }
        pub fn apply(&mut self, envelope: Envelope) -> Result<Outcome, AdapterError> {
            Ok(self
                .apply_batch(vec![envelope])?
                .pop()
                .expect("one validated receipt"))
        }
        fn apply_inner(
            &mut self,
            envelopes: Vec<Envelope>,
            after_transaction: impl FnOnce(&Path),
        ) -> Result<Vec<Outcome>, AdapterError> {
            if self.store.is_none() {
                return Err(AdapterError::WriterInvalidated);
            }
            let path = match self.scope.checked() {
                Ok(path) => path,
                Err(error) => {
                    self.store.take();
                    return Err(error);
                }
            };
            let result = self
                .store
                .as_mut()
                .expect("checked writer")
                .apply_batch(envelopes);
            after_transaction(&path);
            if self.scope.checked().is_err() {
                self.store.take();
                return Err(AdapterError::WriteOutcomeUnknown);
            }
            match result {
                Ok(outcome) => Ok(outcome),
                Err(
                    StoreErrorV2::Sql(_)
                    | StoreErrorV2::Io(_)
                    | StoreErrorV2::InvalidPath
                    | StoreErrorV2::TransactionOutcomeUnknown,
                ) => {
                    self.store.take();
                    Err(AdapterError::WriteOutcomeUnknown)
                }
                Err(error) => Err(error.into()),
            }
        }
        #[cfg(all(test, target_os = "linux"))]
        pub(crate) fn deny_rollback_for_test(&mut self) {
            self.store.as_mut().unwrap().deny_rollback_for_test();
        }

        /// Read-only snapshot of the same pinned journal. This does not treat
        /// a pending/admitted task as an executed worker or accepted result.
        pub fn inspect(&self) -> Result<Team, AdapterError> {
            if self.store.is_none() {
                return Err(AdapterError::WriterInvalidated);
            }
            self.scope.read(inspect)
        }
    }

    /// Reopen only read-only, passing the independently pinned full genesis
    /// and profile capability. Missing or changed evidence is not auto-created
    /// or interpreted as an empty successful team.
    pub struct OwnedV2Reader {
        scope: Scope,
    }
    impl OwnedV2Reader {
        pub fn open(
            profile: &OwnedProfile,
            genesis: Genesis,
            opted_in: bool,
        ) -> Result<Self, AdapterError> {
            Self::open_inner(profile, genesis, None, opted_in)
        }
        pub(crate) fn open_reviewed(
            profile: &OwnedProfile,
            genesis: Genesis,
            digest: &str,
            opted_in: bool,
        ) -> Result<Self, AdapterError> {
            Self::open_inner(profile, genesis, Some(digest), opted_in)
        }
        fn open_inner(
            profile: &OwnedProfile,
            genesis: Genesis,
            review: Option<&str>,
            opted_in: bool,
        ) -> Result<Self, AdapterError> {
            require_synthetic(&genesis, opted_in)?;
            let team = profile.open_v2_team(&identity(&genesis))?;
            let database = team.pin_v2_database()?;
            let pin = team.open_v2_plan_pin(genesis.plan_sha256(), review, &database)?;
            let scope = Scope {
                team,
                pin,
                database,
                genesis,
            };
            scope.read(inspect)?;
            Ok(Self { scope })
        }
        pub fn inspect(&self) -> Result<Team, AdapterError> {
            self.with_verified_read(inspect)
        }
        /// Complete V2 replay receipt from the same scoped read transaction.
        /// Marker/database pins are checked before and after producing it.
        pub fn inspect_receipt(
            &self,
        ) -> Result<crate::baseline_v2_receipt::ReplayReceiptV2, AdapterError> {
            self.with_verified_read(crate::baseline_v2_store::inspect_receipt)
        }
        /// Crate-internal hook for the independent receipt contract; never
        /// exposes raw paths or allows a consumer to bypass pre/post checks.
        pub(crate) fn with_verified_read<T>(
            &self,
            reader: impl FnOnce(&Path, &Genesis) -> Result<T, StoreErrorV2>,
        ) -> Result<T, AdapterError> {
            self.scope.read(reader)
        }
    }

    #[cfg(test)]
    mod races {
        use super::*;
        use crate::{baseline_v2_store::plan_sha256, owned_storage::PROFILE_BASENAME};
        use std::{
            fs,
            time::{SystemTime, UNIX_EPOCH},
        };
        use team_domain::baseline_v2::Plan;

        #[test]
        fn incomplete_reviewed_create_never_adopted_or_repaired() {
            let base = std::env::temp_dir().join(format!(
                "pi-v2-adapter-incomplete-{}-{}",
                std::process::id(),
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
            fs::create_dir(&base).unwrap();
            let root = fs::canonicalize(&base).unwrap().join(PROFILE_BASENAME);
            fs::create_dir(&root).unwrap();
            let fixture: serde_json::Value = serde_json::from_str(include_str!(
                "../../../../tests/fixtures/synthetic-team-plan-v2.json"
            ))
            .unwrap();
            let plan: Plan = serde_json::from_value(fixture["plan"].clone()).unwrap();
            let genesis = Genesis::new(plan.clone(), &plan_sha256(&plan).unwrap()).unwrap();
            let profile = OwnedProfile::create(&root, "profile", true).unwrap();
            let digest = "a".repeat(64);
            let team = profile.create_v2_team(&identity(&genesis)).unwrap();
            let reserved = team.reserve_v2_database().unwrap();
            let db = team.pin_v2_database().unwrap();
            let pin = team
                .create_v2_plan_pin(genesis.plan_sha256(), Some(&digest), &db)
                .unwrap();
            // Simulated interruption after durable marker, before any SQLite
            // initialization. A partial tree is never interpreted as success.
            let path = team.v2_database_path().unwrap();
            let before = fs::read(path.parent().unwrap().join("v2-plan-pin.json")).unwrap();
            drop((pin, db, reserved, team, profile));
            let read = OwnedProfile::open_read_only(&root, "profile", true).unwrap();
            assert!(OwnedV2Reader::open_reviewed(&read, genesis.clone(), &digest, true).is_err());
            let fresh = OwnedProfile::open_for_create(&root, "profile", true).unwrap();
            assert!(matches!(
                OwnedV2Writer::create_reviewed(&fresh, genesis.clone(), &digest, true),
                Err(AdapterError::Storage(StorageError::Collision))
            ));
            #[cfg(target_os = "linux")]
            {
                let resume = OwnedProfile::open_for_resume(&root, "profile", true).unwrap();
                assert!(OwnedV2Writer::resume_reviewed(
                    &resume,
                    genesis.clone(),
                    &digest,
                    0,
                    genesis.plan_sha256(),
                    true
                )
                .is_err());
            }
            assert_eq!(fs::metadata(&path).unwrap().len(), 0);
            assert_eq!(
                fs::read(path.parent().unwrap().join("v2-plan-pin.json")).unwrap(),
                before
            );
            fs::remove_dir_all(&base).unwrap();
        }

        #[test]
        fn replacement_between_core_create_and_adapter_pin_is_not_admitted() {
            let base = std::env::temp_dir().join(format!(
                "pi-v2-adapter-create-race-{}-{}",
                std::process::id(),
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
            fs::create_dir(&base).unwrap();
            let root = fs::canonicalize(&base).unwrap().join(PROFILE_BASENAME);
            fs::create_dir(&root).unwrap();
            let fixture: serde_json::Value = serde_json::from_str(include_str!(
                "../../../../tests/fixtures/synthetic-team-plan-v2.json"
            ))
            .unwrap();
            let plan: Plan = serde_json::from_value(fixture["plan"].clone()).unwrap();
            let genesis = Genesis::new(plan.clone(), &plan_sha256(&plan).unwrap()).unwrap();
            let profile = OwnedProfile::create(&root, "profile", true).unwrap();
            let original = base.join("original.sqlite3");
            let result =
                OwnedV2Writer::create_inner(&profile, genesis.clone(), None, true, |path| {
                    fs::rename(path, &original).unwrap();
                    fs::copy(&original, path).unwrap();
                });
            assert!(matches!(
                result,
                Err(AdapterError::Storage(StorageError::PathChanged))
            ));
            assert_eq!(inspect(&original, &genesis).unwrap().revision(), 0);
            fs::remove_dir_all(&base).unwrap();
        }

        #[test]
        fn path_changed_after_real_commit_is_unknown_and_writer_is_invalidated() {
            let base = std::env::temp_dir().join(format!(
                "pi-v2-adapter-race-{}-{}",
                std::process::id(),
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
            fs::create_dir(&base).unwrap();
            let root = fs::canonicalize(&base).unwrap().join(PROFILE_BASENAME);
            fs::create_dir(&root).unwrap();
            let result = (|| {
                let fixture: serde_json::Value = serde_json::from_str(include_str!(
                    "../../../../tests/fixtures/synthetic-team-plan-v2.json"
                ))
                .unwrap();
                let plan: Plan = serde_json::from_value(fixture["plan"].clone()).unwrap();
                let genesis = Genesis::new(plan.clone(), &plan_sha256(&plan).unwrap()).unwrap();
                let first: Envelope =
                    serde_json::from_value(fixture["steps"][1]["envelope"].clone()).unwrap();
                let profile = OwnedProfile::create(&root, "profile", true).unwrap();
                let mut writer = OwnedV2Writer::create(&profile, genesis.clone(), true).unwrap();
                let old = base.join("old.sqlite3");
                let result = writer.apply_inner(vec![first.clone()], |path| {
                    // Actual transaction already completed; substitute a new
                    // inode at its pathname before verification of the reply.
                    fs::rename(path, &old).unwrap();
                    fs::copy(&old, path).unwrap();
                });
                assert!(matches!(result, Err(AdapterError::WriteOutcomeUnknown)));
                assert!(matches!(
                    writer.apply(first),
                    Err(AdapterError::WriterInvalidated)
                ));
                // No retry, actual durable evidence in the original file.
                assert_eq!(inspect(&old, &genesis).unwrap().revision(), 1);
            })();
            fs::remove_dir_all(&base).unwrap();
            result
        }
    }
}

#[cfg(unix)]
pub use unix::{OwnedV2Reader, OwnedV2Writer};

#[cfg(not(unix))]
mod unsupported {
    use super::*;
    pub struct OwnedV2Writer {
        _private: (),
    }
    pub struct OwnedV2Reader {
        _private: (),
    }
    fn denied<T>(opted_in: bool) -> Result<T, AdapterError> {
        Err(if opted_in {
            StorageError::UnsupportedPlatform
        } else {
            StorageError::OptInRequired
        }
        .into())
    }
    impl OwnedV2Writer {
        pub fn create(_: &OwnedProfile, _: Genesis, opted_in: bool) -> Result<Self, AdapterError> {
            denied(opted_in)
        }
        pub(crate) fn create_reviewed(
            _: &OwnedProfile,
            _: Genesis,
            _: &str,
            opted_in: bool,
        ) -> Result<Self, AdapterError> {
            denied(opted_in)
        }
        pub(crate) fn resume_reviewed(
            _: &OwnedProfile,
            _: Genesis,
            _: &str,
            _: u64,
            _: &str,
            opted_in: bool,
        ) -> Result<Self, AdapterError> {
            denied(opted_in)
        }
        pub fn resume(
            _: &OwnedProfile,
            _: Genesis,
            _: u64,
            _: &str,
            opted_in: bool,
        ) -> Result<Self, AdapterError> {
            denied(opted_in)
        }
        pub fn apply_batch(&mut self, _: Vec<Envelope>) -> Result<Vec<Outcome>, AdapterError> {
            denied(true)
        }
        pub fn apply(&mut self, _: Envelope) -> Result<Outcome, AdapterError> {
            denied(true)
        }
        pub fn inspect(&self) -> Result<Team, AdapterError> {
            denied(true)
        }
    }
    impl OwnedV2Reader {
        pub fn open(_: &OwnedProfile, _: Genesis, opted_in: bool) -> Result<Self, AdapterError> {
            denied(opted_in)
        }
        pub(crate) fn open_reviewed(
            _: &OwnedProfile,
            _: Genesis,
            _: &str,
            opted_in: bool,
        ) -> Result<Self, AdapterError> {
            denied(opted_in)
        }
        pub fn inspect(&self) -> Result<Team, AdapterError> {
            denied(true)
        }
        pub fn inspect_receipt(
            &self,
        ) -> Result<crate::baseline_v2_receipt::ReplayReceiptV2, AdapterError> {
            denied(true)
        }
    }
}
#[cfg(not(unix))]
pub use unsupported::{OwnedV2Reader, OwnedV2Writer};
