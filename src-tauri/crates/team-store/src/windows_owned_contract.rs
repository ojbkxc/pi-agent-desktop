//! Executable **test-only** design contract for a future Win32 owned adapter.
//! Observations are synthetic, not OS attestations, and no function opens a
//! file, acquires a lock, grants an authority, or enables Windows V2.
use std::collections::BTreeSet;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
struct FileId {
    volume: u64,
    // FILE_ID_INFO's complete identifier, not a truncated file index.
    id: [u8; 16],
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Volume {
    LocalFixedNtfs,
    Other,
    Unconfirmed,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Open {
    Existing,
    ExclusiveNew,
    OpenOrCreate,
    Unconfirmed,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Object {
    Directory,
    File,
    Other,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Dacl {
    // Proposed strict protected DACL: validated owner, explicit allow ACEs
    // only for expected user and trusted SYSTEM, no other/unknown grants.
    ExactProtectedOwnerSystem,
    Null,
    InheritedOrUnexpected,
    Unconfirmed,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Share {
    ReadOnlyNoDelete,
    ReadWriteNoDelete,
    DeleteAllowed,
    Unconfirmed,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Role {
    Root,
    Namespace,
    ProfileMarker,
    Team,
    TeamMarker,
    PlanPin,
    Database,
    Lease,
}
const ROLES: [Role; 8] = [
    Role::Root,
    Role::Namespace,
    Role::ProfileMarker,
    Role::Team,
    Role::TeamMarker,
    Role::PlanPin,
    Role::Database,
    Role::Lease,
];
fn parent(role: Role) -> Option<usize> {
    match role {
        Role::Root => None,
        Role::Namespace => Some(0),
        Role::ProfileMarker | Role::Team => Some(1),
        _ => Some(3),
    }
}
fn directory(role: Role) -> bool {
    matches!(role, Role::Root | Role::Namespace | Role::Team)
}
#[derive(Clone, Debug)]
struct Handle {
    role: Role,
    id: FileId,
    parent: Option<FileId>,
    /// Verified retained-handle single-component resolution, not a caller
    /// assertion inferred from a string's canonical spelling.
    relative_open: bool,
    retained_noninherited: bool,
    exact_name: bool,
    name: String,
    object: Object,
    open: Open,
    volume: Volume,
    reparse_attribute: bool,
    reparse_tag: u32,
    delete_pending: bool,
    /// Only regular files require a single link; directory link counts are
    /// filesystem-specific and must not be treated as an ordinary file count.
    links: u32,
    default_stream_only: bool,
    /// Synthetic expected user SID digest, not a real Windows token.
    owner: [u8; 32],
    dacl: Dacl,
    share: Share,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct ScopePin {
    profile: String,
    team: String,
    incarnation: String,
    plan_sha256: [u8; 32],
    reviewed_snapshot_sha256: Option<[u8; 32]>,
    physical_ids: [FileId; 8],
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Head {
    revision: u64,
    sha: [u8; 32],
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Mode {
    ReadOnly,
    Fresh,
    Resume(Head),
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Lease {
    NotRequired,
    Held {
        id: FileId,
        offset: u64,
        length: u64,
        exclusive: bool,
        confirmed_sync: bool,
    },
    Busy,
    Unconfirmed,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Vfs {
    /// Current path-based SQLite VFS is **not** Windows containment evidence.
    PathBased,
    HypotheticalPinnedHandlesAndRelativeSidecars,
    Unconfirmed,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Sidecars {
    Clean,
    Present,
    Unconfirmed,
}
#[derive(Clone, Debug)]
struct Snapshot {
    handles: [Handle; 8],
    /// Separate trusted fixed local root anchor + per-hop proof, not user path.
    root_anchor_verified: bool,
    namespace_walk_verified: bool,
    pin: ScopePin,
    marker_durable: bool,
    lease: Lease,
    vfs: Vfs,
    sidecars: Sidecars,
    full_sync: bool,
    replay_verified: bool,
    events: u64,
    head: Head,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Denial {
    UntrustedRoot,
    Name,
    UnknownHandle,
    Volume,
    Identity,
    Reparse,
    WrongObject,
    OpenDisposition,
    Link,
    AlternateStream,
    DeletePending,
    Owner,
    Dacl,
    Share,
    Scope,
    Marker,
    Busy,
    Lease,
    Vfs,
    Sidecar,
    Journal,
    Checkpoint,
}
/// Never means an installed/authorized Windows capability. Merely proves
/// the fixture satisfies the proposed set of evidence predicates.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RehearsalAssessment {
    PredicatesSatisfiedOnly,
    Denied(Denial),
}

fn valid_component(s: &str) -> bool {
    // Only allow the project's canonical ASCII generated components. User
    // Windows names, paths, devices and alternate streams are never accepted.
    if s.is_empty()
        || s.len() > 160
        || !s.bytes().all(|b| {
            b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'_' | b'.')
        })
    {
        return false;
    }
    if s.starts_with('.') || s.ends_with('.') {
        return false;
    }
    let stem = s.split('.').next().unwrap();
    // DOS devices including CONIN$/CONOUT$ are already excluded by alphabet.
    if matches!(stem, "con" | "prn" | "aux" | "nul")
        || (stem.len() == 4
            && (stem.starts_with("com") || stem.starts_with("lpt"))
            && stem.as_bytes()[3].is_ascii_digit())
    {
        return false;
    }
    true
}

fn verify(
    snapshot: &Snapshot,
    expected: &ScopePin,
    expected_owner: [u8; 32],
    mode: Mode,
) -> Result<(), Denial> {
    if !snapshot.root_anchor_verified || !snapshot.namespace_walk_verified {
        return Err(Denial::UntrustedRoot);
    }
    let valid_token = |s: &str| {
        !s.is_empty()
            && s.len() <= 48
            && s.bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'_'))
    };
    let Some(fixture) = expected.team.strip_suffix(":v2-team") else {
        return Err(Denial::Name);
    };
    let Some(fixture_token) = fixture.strip_prefix("fixture-") else {
        return Err(Denial::Name);
    };
    let prefix = format!("{fixture}:v2-inc:");
    if !valid_component(&expected.profile)
        || !valid_token(fixture_token)
        || expected.team.len() > 64
        || !expected
            .incarnation
            .strip_prefix(&prefix)
            .is_some_and(valid_token)
    {
        return Err(Denial::Name);
    }
    let team_component = format!(
        "team-{}",
        expected
            .team
            .bytes()
            .map(|b| format!("{b:02x}"))
            .collect::<String>()
    );
    debug_assert!(valid_component(&team_component));
    let mut unique = BTreeSet::new();
    let volume = snapshot.handles[0].id.volume;
    for (index, handle) in snapshot.handles.iter().enumerate() {
        let role = ROLES[index];
        let expected_name = match role {
            Role::Root => crate::owned_storage::PROFILE_BASENAME,
            Role::Namespace => crate::owned_storage::STORAGE_NAMESPACE,
            Role::ProfileMarker | Role::TeamMarker => "owned-scope.json",
            Role::Team => &team_component,
            Role::PlanPin => "v2-plan-pin.json",
            Role::Database => "owned-v2.sqlite3",
            Role::Lease => "owned-v2-writer.lock",
        };
        if handle.role != role
            || !handle.retained_noninherited
            || !handle.exact_name
            || (role != Role::Root && !handle.relative_open)
        {
            return Err(Denial::UnknownHandle);
        }
        if handle.name != expected_name {
            return Err(Denial::Name);
        }
        if handle.volume != Volume::LocalFixedNtfs || handle.id.volume != volume || volume == 0 {
            return Err(Denial::Volume);
        }
        if handle.id.id == [0; 16] || !unique.insert(handle.id) {
            return Err(Denial::Identity);
        }
        if handle.parent != parent(role).map(|n| snapshot.handles[n].id) {
            return Err(Denial::Identity);
        }
        if handle.reparse_attribute || handle.reparse_tag != 0 {
            return Err(Denial::Reparse);
        }
        if handle.object
            != if directory(role) {
                Object::Directory
            } else {
                Object::File
            }
        {
            return Err(Denial::WrongObject);
        }
        let expected_open = if mode == Mode::Fresh && index >= 3 {
            Open::ExclusiveNew
        } else {
            Open::Existing
        };
        if handle.open != expected_open {
            return Err(Denial::OpenDisposition);
        }
        if !directory(role) && handle.links != 1 {
            return Err(Denial::Link);
        }
        if handle.delete_pending {
            return Err(Denial::DeletePending);
        }
        if !handle.default_stream_only {
            return Err(Denial::AlternateStream);
        }
        if expected_owner == [0; 32] || handle.owner != expected_owner {
            return Err(Denial::Owner);
        }
        if handle.dacl != Dacl::ExactProtectedOwnerSystem {
            return Err(Denial::Dacl);
        }
        // SQLite may need compatible concurrent DB opens. Directory and marker
        // private pins deny delete/write sharing; dedicated lease avoids
        // conflict with SQLite's own DB byte-range locks.
        let required = if matches!(role, Role::Database | Role::Lease) {
            Share::ReadWriteNoDelete
        } else {
            Share::ReadOnlyNoDelete
        };
        if handle.share != required {
            return Err(Denial::Share);
        }
    }
    if &snapshot.pin != expected
        || snapshot.pin.physical_ids != snapshot.handles.each_ref().map(|h| h.id)
    {
        return Err(Denial::Scope);
    }
    if !snapshot.marker_durable {
        return Err(Denial::Marker);
    }
    match (mode, snapshot.lease) {
        (Mode::ReadOnly, Lease::NotRequired) => (),
        (Mode::ReadOnly, _) => return Err(Denial::Lease),
        (_, Lease::Busy) => return Err(Denial::Busy),
        (
            _,
            Lease::Held {
                id,
                offset: 0,
                length: 1,
                exclusive: true,
                confirmed_sync: true,
            },
        ) if id == snapshot.handles[7].id => (),
        _ => return Err(Denial::Lease),
    }
    // Crucial unresolved dependency: hypothetical VFS evidence cannot be
    // manufactured by pathname comparisons or the current Windows refusal.
    if snapshot.vfs != Vfs::HypotheticalPinnedHandlesAndRelativeSidecars {
        return Err(Denial::Vfs);
    }
    if snapshot.sidecars != Sidecars::Clean {
        return Err(Denial::Sidecar);
    }
    if !snapshot.replay_verified
        || !snapshot.full_sync
        || snapshot.events != snapshot.head.revision
        || snapshot.events > crate::MAX_EVENTS as u64
    {
        return Err(Denial::Journal);
    }
    match mode {
        Mode::Fresh
            if snapshot.head
                != (Head {
                    revision: 0,
                    sha: expected.plan_sha256,
                }) =>
        {
            Err(Denial::Checkpoint)
        }
        Mode::Resume(head) if head != snapshot.head => Err(Denial::Checkpoint),
        _ => Ok(()),
    }
}
fn assess(
    snapshot: &Snapshot,
    expected: &ScopePin,
    owner: [u8; 32],
    mode: Mode,
) -> RehearsalAssessment {
    match verify(snapshot, expected, owner, mode) {
        Ok(()) => RehearsalAssessment::PredicatesSatisfiedOnly,
        Err(error) => RehearsalAssessment::Denied(error),
    }
}

/// Model only: an already attempted transaction with lost/changed evidence
/// is Unknown even when the backend reported commit. No automatic retry.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum TransactionEvidence {
    NotAttempted,
    RollbackProven,
    CommitAck {
        head: Head,
        exact_outcomes_verified: bool,
    },
    Uncertain,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Receipt {
    NotAttempted,
    Rejected,
    ConfirmedOnly,
    Unknown,
}
fn hypothetical_receipt(
    pre: &Snapshot,
    post: &Snapshot,
    scope: &ScopePin,
    owner: [u8; 32],
    transaction: TransactionEvidence,
) -> Receipt {
    if transaction == TransactionEvidence::NotAttempted {
        return Receipt::NotAttempted;
    }
    // Verify retained owner, pin, same lease/objects, exact committed head
    // before accepting an outcome. Reopen is logically Existing after create.
    if verify(pre, scope, owner, Mode::Resume(pre.head)).is_err()
        || verify(post, scope, owner, Mode::Resume(post.head)).is_err()
    {
        return Receipt::Unknown;
    }
    match transaction {
        TransactionEvidence::RollbackProven if post.head == pre.head => Receipt::Rejected,
        TransactionEvidence::CommitAck {
            head,
            exact_outcomes_verified: true,
        } if head == post.head
            && post.head.revision >= pre.head.revision
            && post.head.revision - pre.head.revision <= crate::MAX_BATCH_COMMANDS as u64
            && (post.head.revision != pre.head.revision || post.head == pre.head) =>
        {
            Receipt::ConfirmedOnly
        }
        _ => Receipt::Unknown,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const OWNER: [u8; 32] = [4; 32];
    fn fixture(mode: Mode) -> (Snapshot, ScopePin) {
        let ids = std::array::from_fn(|n| FileId {
            volume: 10,
            id: [(n + 1) as u8; 16],
        });
        let pin = ScopePin {
            profile: "profile-test".into(),
            team: "fixture-win-owned:v2-team".into(),
            incarnation: "fixture-win-owned:v2-inc:one".into(),
            plan_sha256: [5; 32],
            reviewed_snapshot_sha256: Some([6; 32]),
            physical_ids: ids,
        };
        let head = match mode {
            Mode::Fresh => Head {
                revision: 0,
                sha: [5; 32],
            },
            Mode::Resume(head) => head,
            Mode::ReadOnly => Head {
                revision: 1,
                sha: [7; 32],
            },
        };
        let handles = std::array::from_fn(|index| {
            let role = ROLES[index];
            Handle {
                role,
                id: ids[index],
                parent: parent(role).map(|p| ids[p]),
                relative_open: role != Role::Root,
                retained_noninherited: true,
                exact_name: true,
                name: match role {
                    Role::Root => crate::owned_storage::PROFILE_BASENAME.into(),
                    Role::Namespace => crate::owned_storage::STORAGE_NAMESPACE.into(),
                    Role::ProfileMarker | Role::TeamMarker => "owned-scope.json".into(),
                    Role::Team => format!(
                        "team-{}",
                        pin.team
                            .bytes()
                            .map(|b| format!("{b:02x}"))
                            .collect::<String>()
                    ),
                    Role::PlanPin => "v2-plan-pin.json".into(),
                    Role::Database => "owned-v2.sqlite3".into(),
                    Role::Lease => "owned-v2-writer.lock".into(),
                },
                object: if directory(role) {
                    Object::Directory
                } else {
                    Object::File
                },
                open: if mode == Mode::Fresh && index >= 3 {
                    Open::ExclusiveNew
                } else {
                    Open::Existing
                },
                volume: Volume::LocalFixedNtfs,
                reparse_attribute: false,
                reparse_tag: 0,
                delete_pending: false,
                links: 1,
                default_stream_only: true,
                owner: OWNER,
                dacl: Dacl::ExactProtectedOwnerSystem,
                share: if matches!(role, Role::Database | Role::Lease) {
                    Share::ReadWriteNoDelete
                } else {
                    Share::ReadOnlyNoDelete
                },
            }
        });
        let lease = if mode == Mode::ReadOnly {
            Lease::NotRequired
        } else {
            Lease::Held {
                id: ids[7],
                offset: 0,
                length: 1,
                exclusive: true,
                confirmed_sync: true,
            }
        };
        (
            Snapshot {
                handles,
                root_anchor_verified: true,
                namespace_walk_verified: true,
                pin: pin.clone(),
                marker_durable: true,
                lease,
                vfs: Vfs::HypotheticalPinnedHandlesAndRelativeSidecars,
                sidecars: Sidecars::Clean,
                full_sync: true,
                replay_verified: true,
                events: head.revision,
                head,
            },
            pin,
        )
    }
    fn denied(s: &Snapshot, p: &ScopePin, mode: Mode, error: Denial) {
        assert_eq!(
            assess(s, p, OWNER, mode),
            RehearsalAssessment::Denied(error)
        );
    }
    #[test]
    fn evidence_model_never_returns_runtime_authorization() {
        for mode in [
            Mode::Fresh,
            Mode::ReadOnly,
            Mode::Resume(Head {
                revision: 3,
                sha: [8; 32],
            }),
        ] {
            let (mut s, p) = fixture(mode);
            assert_eq!(
                assess(&s, &p, OWNER, mode),
                RehearsalAssessment::PredicatesSatisfiedOnly
            );
            s.vfs = Vfs::PathBased;
            denied(&s, &p, mode, Denial::Vfs);
        }
        let (mut s, p) = fixture(Mode::Fresh);
        s.vfs = Vfs::Unconfirmed;
        denied(&s, &p, Mode::Fresh, Denial::Vfs);
    }
    #[test]
    fn dangerous_names_and_missing_handle_relative_root_evidence_rejected() {
        for name in [
            "",
            "..",
            ".",
            "CON",
            "con",
            "nul.db",
            "lpt1",
            "com0.txt",
            "a:b",
            "a/b",
            "a\\b",
            "\\\\server",
            "a ",
            "a.",
            "a\0b",
            "a?b",
            "aé",
            "Z:\\temp",
        ] {
            assert!(!valid_component(name), "{name:?}");
        }
        assert!(valid_component("team-abcdef012345"));
        let (s, p) = fixture(Mode::Fresh);
        let mut bad = s.clone();
        bad.root_anchor_verified = false;
        denied(&bad, &p, Mode::Fresh, Denial::UntrustedRoot);
        let mut bad = s.clone();
        bad.namespace_walk_verified = false;
        denied(&bad, &p, Mode::Fresh, Denial::UntrustedRoot);
        let mut bad = s.clone();
        bad.handles[2].relative_open = false;
        denied(&bad, &p, Mode::Fresh, Denial::UnknownHandle);
        let mut bad = s.clone();
        bad.handles[6].name = "owned-v2.sqlite3:stream".into();
        denied(&bad, &p, Mode::Fresh, Denial::Name);
        let mut bad = s.clone();
        bad.handles[5].exact_name = false;
        denied(&bad, &p, Mode::Fresh, Denial::UnknownHandle);
        let mut bad = s.clone();
        bad.handles[0].retained_noninherited = false;
        denied(&bad, &p, Mode::Fresh, Denial::UnknownHandle);
    }
    #[test]
    fn every_path_component_must_be_ordinary_local_and_pinned() {
        let (s, p) = fixture(Mode::Fresh);
        for index in 0..ROLES.len() {
            for (attr, tag) in [(true, 0), (false, 0xa0000003), (true, 0xa000000c)] {
                let mut bad = s.clone();
                bad.handles[index].reparse_attribute = attr;
                bad.handles[index].reparse_tag = tag;
                denied(&bad, &p, Mode::Fresh, Denial::Reparse);
            }
            let mut bad = s.clone();
            bad.handles[index].volume = Volume::Other;
            denied(&bad, &p, Mode::Fresh, Denial::Volume);
            let mut bad = s.clone();
            bad.handles[index].volume = Volume::Unconfirmed;
            denied(&bad, &p, Mode::Fresh, Denial::Volume);
            let mut bad = s.clone();
            bad.handles[index].delete_pending = true;
            denied(&bad, &p, Mode::Fresh, Denial::DeletePending);
            let mut bad = s.clone();
            bad.handles[index].default_stream_only = false;
            denied(&bad, &p, Mode::Fresh, Denial::AlternateStream);
            let mut bad = s.clone();
            bad.handles[index].object = Object::Other;
            denied(&bad, &p, Mode::Fresh, Denial::WrongObject);
        }
        let mut bad = s.clone();
        bad.handles[5].links = 2;
        denied(&bad, &p, Mode::Fresh, Denial::Link);
        let mut bad = s.clone();
        bad.handles[5].id.id[15] ^= 1;
        denied(&bad, &p, Mode::Fresh, Denial::Scope);
        let mut bad = s.clone();
        bad.handles[5].id = bad.handles[4].id;
        denied(&bad, &p, Mode::Fresh, Denial::Identity);
        let mut bad = s.clone();
        bad.handles[5].parent = Some(bad.handles[0].id);
        denied(&bad, &p, Mode::Fresh, Denial::Identity);
    }
    #[test]
    fn acl_owner_share_disposition_and_lease_fail_closed() {
        let (s, p) = fixture(Mode::Fresh);
        for index in 0..ROLES.len() {
            for dacl in [Dacl::Null, Dacl::InheritedOrUnexpected, Dacl::Unconfirmed] {
                let mut bad = s.clone();
                bad.handles[index].dacl = dacl;
                denied(&bad, &p, Mode::Fresh, Denial::Dacl);
            }
            let mut bad = s.clone();
            bad.handles[index].owner = [1; 32];
            denied(&bad, &p, Mode::Fresh, Denial::Owner);
            for share in [Share::DeleteAllowed, Share::Unconfirmed] {
                let mut bad = s.clone();
                bad.handles[index].share = share;
                denied(&bad, &p, Mode::Fresh, Denial::Share);
            }
            for open in [Open::OpenOrCreate, Open::Unconfirmed] {
                let mut bad = s.clone();
                bad.handles[index].open = open;
                denied(&bad, &p, Mode::Fresh, Denial::OpenDisposition);
            }
        }
        let mut bad = s.clone();
        bad.lease = Lease::Busy;
        denied(&bad, &p, Mode::Fresh, Denial::Busy);
        let mut bad = s.clone();
        bad.lease = Lease::Unconfirmed;
        denied(&bad, &p, Mode::Fresh, Denial::Lease);
        let mut bad = s.clone();
        bad.lease = Lease::Held {
            id: s.handles[5].id,
            offset: 0,
            length: 1,
            exclusive: true,
            confirmed_sync: true,
        };
        denied(&bad, &p, Mode::Fresh, Denial::Lease);
        let mut bad = s.clone();
        bad.lease = Lease::Held {
            id: s.handles[7].id,
            offset: 0,
            length: 1,
            exclusive: true,
            confirmed_sync: false,
        };
        denied(&bad, &p, Mode::Fresh, Denial::Lease);
    }
    #[test]
    fn interrupted_initialization_and_wrong_review_or_checkpoint_do_not_repair() {
        let (s, p) = fixture(Mode::Fresh);
        let mut bad = s.clone();
        bad.marker_durable = false;
        denied(&bad, &p, Mode::Fresh, Denial::Marker);
        let mut bad = s.clone();
        bad.replay_verified = false;
        denied(&bad, &p, Mode::Fresh, Denial::Journal);
        let mut bad = s.clone();
        bad.pin.reviewed_snapshot_sha256 = None;
        denied(&bad, &p, Mode::Fresh, Denial::Scope);
        let mut bad = s.clone();
        bad.pin.reviewed_snapshot_sha256 = Some([9; 32]);
        denied(&bad, &p, Mode::Fresh, Denial::Scope);
        let mut bad = s.clone();
        bad.full_sync = false;
        denied(&bad, &p, Mode::Fresh, Denial::Journal);
        let mut bad = s.clone();
        bad.sidecars = Sidecars::Present;
        denied(&bad, &p, Mode::Fresh, Denial::Sidecar);
        let mut bad = s.clone();
        bad.sidecars = Sidecars::Unconfirmed;
        denied(&bad, &p, Mode::Fresh, Denial::Sidecar);
        let mode = Mode::Resume(Head {
            revision: 2,
            sha: [8; 32],
        });
        let (mut resumed, p) = fixture(mode);
        resumed.head.sha = [9; 32];
        denied(&resumed, &p, mode, Denial::Checkpoint);
        resumed.head.sha = [8; 32];
        resumed.events = 1;
        denied(&resumed, &p, mode, Denial::Journal);
    }
    #[test]
    fn lost_ack_changed_scope_and_rollback_are_distinct() {
        let (pre, p) = fixture(Mode::Resume(Head {
            revision: 2,
            sha: [8; 32],
        }));
        let mut post = pre.clone();
        post.head = Head {
            revision: 3,
            sha: [9; 32],
        };
        post.events = 3;
        assert_eq!(
            hypothetical_receipt(
                &pre,
                &post,
                &p,
                OWNER,
                TransactionEvidence::CommitAck {
                    head: post.head,
                    exact_outcomes_verified: true
                }
            ),
            Receipt::ConfirmedOnly
        );
        assert_eq!(
            hypothetical_receipt(&pre, &post, &p, OWNER, TransactionEvidence::Uncertain),
            Receipt::Unknown
        );
        assert_eq!(
            hypothetical_receipt(&pre, &post, &p, OWNER, TransactionEvidence::RollbackProven),
            Receipt::Unknown
        );
        assert_eq!(
            hypothetical_receipt(&pre, &pre, &p, OWNER, TransactionEvidence::RollbackProven),
            Receipt::Rejected
        );
        assert_eq!(
            hypothetical_receipt(&pre, &post, &p, OWNER, TransactionEvidence::NotAttempted),
            Receipt::NotAttempted
        );
        post.handles[4].id.id[15] ^= 1;
        assert_eq!(
            hypothetical_receipt(
                &pre,
                &post,
                &p,
                OWNER,
                TransactionEvidence::CommitAck {
                    head: post.head,
                    exact_outcomes_verified: true
                }
            ),
            Receipt::Unknown
        );
        post = pre.clone();
        post.lease = Lease::Busy;
        assert_eq!(
            hypothetical_receipt(
                &pre,
                &post,
                &p,
                OWNER,
                TransactionEvidence::CommitAck {
                    head: post.head,
                    exact_outcomes_verified: true
                }
            ),
            Receipt::Unknown
        );
    }
}
