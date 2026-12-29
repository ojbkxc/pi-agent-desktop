#![cfg(unix)]

use std::{
    fs,
    os::unix::fs::{symlink, PermissionsExt},
    path::{Path, PathBuf},
    sync::{Arc, Barrier},
    thread,
    time::{SystemTime, UNIX_EPOCH},
};
use team_store::{
    owned_storage::{
        OwnedProfile, StorageError, TeamIdentity, PROFILE_BASENAME, STORAGE_NAMESPACE,
    },
    Genesis, TeamStore,
};

struct Fixture {
    base: PathBuf,
    root: PathBuf,
}
impl Fixture {
    fn new() -> Self {
        use std::sync::atomic::{AtomicU64, Ordering};
        static NEXT: AtomicU64 = AtomicU64::new(0);
        // Test only: physical canonical temp parent avoids macOS /var alias.
        let temp = fs::canonicalize(std::env::temp_dir()).unwrap();
        let base = temp.join(format!(
            "pi-owned-storage-{}-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&base).unwrap();
        let root = base.join(PROFILE_BASENAME);
        fs::create_dir(&root).unwrap();
        fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).unwrap();
        Self { base, root }
    }
    fn namespace(&self) -> PathBuf {
        self.root.join(STORAGE_NAMESPACE)
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.base);
    }
}

fn identity(team: &str, incarnation: &str) -> TeamIdentity {
    TeamIdentity {
        team_id: team.into(),
        incarnation_id: incarnation.into(),
    }
}

fn marker(path: &Path) -> PathBuf {
    path.join("owned-scope.json")
}

#[test]
fn fresh_profile_team_restart_and_read_only_open_do_not_touch_legacy() {
    let f = Fixture::new();
    let legacy = f.root.join("home/.pi/agent/teams");
    fs::create_dir_all(&legacy).unwrap();
    fs::write(legacy.join("sentinel"), b"legacy untouched").unwrap();
    assert!(matches!(
        OwnedProfile::create(&f.root, "profile-a", false),
        Err(StorageError::OptInRequired)
    ));
    assert!(matches!(
        OwnedProfile::open_read_only(&f.root, "profile-a", true),
        Err(StorageError::Missing)
    ));
    assert!(!f.namespace().exists());

    let profile = OwnedProfile::create(&f.root, "profile-a", true).unwrap();
    let ident = identity("Team_1", "incarnation-a");
    let team = profile.create_team(&ident).unwrap();
    let path = team.checked_write_directory().unwrap();
    assert_eq!(team.identity(), &ident);
    assert_eq!(path.parent(), Some(f.namespace().as_path()));
    assert!(path
        .file_name()
        .unwrap()
        .to_str()
        .unwrap()
        .starts_with("team-"));
    assert_ne!(path, legacy);
    // Trusted fixture adapter uses a fixed database filename and the existing
    // exclusive create rule. This does not activate a real writer.
    let db = path.join("fixture.sqlite3");
    let genesis = Genesis {
        team_id: ident.team_id.clone(),
        incarnation_id: ident.incarnation_id.clone(),
        capacity: 1,
    };
    drop(TeamStore::create(&db, genesis.clone()).unwrap());
    let before = fs::read(&db).unwrap();
    let profile_marker = fs::read(marker(&f.namespace())).unwrap();
    let team_marker = fs::read(marker(&path)).unwrap();
    let team_mtime = fs::metadata(marker(&path)).unwrap().modified().unwrap();
    assert!(matches!(
        profile.create_team(&ident),
        Err(StorageError::Collision)
    ));
    assert!(matches!(
        profile.create_team(&identity("Team_1", "incarnation-b")),
        Err(StorageError::Collision)
    ));
    drop(team);
    drop(profile);

    let reopened = OwnedProfile::open_read_only(&f.root, "profile-a", true).unwrap();
    assert!(matches!(
        reopened.create_team(&identity("new", "inc")),
        Err(StorageError::ReadOnly)
    ));
    assert!(matches!(
        reopened.open_team(&identity("Team_1", "incarnation-b")),
        Err(StorageError::IdentityMismatch)
    ));
    let team = reopened.open_team(&ident).unwrap();
    assert_eq!(team.checked_directory().unwrap(), path);
    assert_eq!(team.checked_write_directory(), Err(StorageError::ReadOnly));
    let snapshot = team_store::reader::inspect(&db, &genesis).unwrap();
    assert_eq!(snapshot.revision, Some(0));
    assert_eq!(fs::read(&db).unwrap(), before);
    assert_eq!(fs::read(marker(&f.namespace())).unwrap(), profile_marker);
    assert_eq!(fs::read(marker(&path)).unwrap(), team_marker);
    assert_eq!(
        fs::metadata(marker(&path)).unwrap().modified().unwrap(),
        team_mtime
    );
    assert_eq!(
        fs::read(legacy.join("sentinel")).unwrap(),
        b"legacy untouched"
    );

    let writable = OwnedProfile::open_for_create(&f.root, "profile-a", true).unwrap();
    assert_eq!(
        writable
            .open_team(&ident)
            .unwrap()
            .checked_write_directory(),
        Err(StorageError::ReadOnly)
    );
    let other = writable
        .create_team(&identity("team_1", "incarnation-a"))
        .unwrap();
    assert_ne!(
        other.checked_write_directory().unwrap(),
        path,
        "case-distinct team IDs cannot collide"
    );
}

#[test]
fn wrong_root_profile_and_untrusted_ids_fail_before_filesystem_writes() {
    let f = Fixture::new();
    assert!(matches!(
        OwnedProfile::create(&f.base, "profile-a", true),
        Err(StorageError::InvalidProfile)
    ));
    assert!(matches!(
        OwnedProfile::create(&f.root, "../profile", true),
        Err(StorageError::InvalidProfile)
    ));
    assert!(!f.namespace().exists());
    let p = OwnedProfile::create(&f.root, "profile", true).unwrap();
    assert!(matches!(
        OwnedProfile::open_read_only(&f.root, "another-profile", true),
        Err(StorageError::IdentityMismatch)
    ));
    assert!(matches!(
        OwnedProfile::create(&f.root, "profile", true),
        Err(StorageError::Collision)
    ));
    for id in ["../outside", "a/b", "a\\b", ".", "..", "", " a", "中"] {
        assert!(matches!(
            p.create_team(&identity(id, "inc")),
            Err(StorageError::InvalidIdentity)
        ));
        assert!(matches!(
            p.create_team(&identity("good", id)),
            Err(StorageError::InvalidIdentity)
        ));
    }
    assert_eq!(fs::read_dir(f.namespace()).unwrap().count(), 1);
}

#[test]
fn incomplete_marker_and_existing_collision_are_never_adopted_or_repaired() {
    let f = Fixture::new();
    fs::create_dir(&f.namespace()).unwrap();
    fs::set_permissions(f.namespace(), fs::Permissions::from_mode(0o700)).unwrap();
    assert!(matches!(
        OwnedProfile::create(&f.root, "profile", true),
        Err(StorageError::Collision)
    ));
    assert!(matches!(
        OwnedProfile::open_read_only(&f.root, "profile", true),
        Err(StorageError::Incomplete)
    ));
    assert!(!marker(&f.namespace()).exists());
    // New separate fixture, simulate interrupted team admission by deleting
    // its marker after creation. No automatic repair/re-enrollment.
    let f = Fixture::new();
    let p = OwnedProfile::create(&f.root, "profile", true).unwrap();
    let ident = identity("a", "inc");
    let t = p.create_team(&ident).unwrap();
    let path = t.checked_directory().unwrap();
    fs::remove_file(marker(&path)).unwrap();
    assert!(matches!(p.open_team(&ident), Err(StorageError::Incomplete)));
    assert!(matches!(
        p.create_team(&ident),
        Err(StorageError::Collision)
    ));
    assert!(!marker(&path).exists());
}

#[test]
fn symlink_root_ancestor_namespace_team_and_marker_never_follow() {
    let f = Fixture::new();
    let outside = f.base.join("outside");
    fs::create_dir(&outside).unwrap();
    fs::write(outside.join("sentinel"), b"untouched").unwrap();
    // A valid profile basename with a symlink ancestor.
    let link = f.base.join("link");
    symlink(&f.root, &link).unwrap();
    let nested = link.join(PROFILE_BASENAME);
    assert!(matches!(
        OwnedProfile::create(&nested, "profile", true),
        Err(StorageError::UntrustedPath)
    ));
    fs::remove_dir(&f.root).unwrap();
    symlink(&outside, &f.root).unwrap();
    assert!(matches!(
        OwnedProfile::create(&f.root, "profile", true),
        Err(StorageError::UntrustedPath)
    ));
    fs::remove_file(&f.root).unwrap();
    fs::create_dir(&f.root).unwrap();
    fs::set_permissions(&f.root, fs::Permissions::from_mode(0o700)).unwrap();
    symlink(&outside, f.namespace()).unwrap();
    assert!(matches!(
        OwnedProfile::create(&f.root, "profile", true),
        Err(StorageError::Collision)
    ));
    assert!(matches!(
        OwnedProfile::open_read_only(&f.root, "profile", true),
        Err(StorageError::UntrustedPath)
    ));
    fs::remove_file(f.namespace()).unwrap();
    let profile = OwnedProfile::create(&f.root, "profile", true).unwrap();
    let ident = identity("a", "inc");
    let team = profile.create_team(&ident).unwrap();
    let path = team.checked_directory().unwrap();
    let parked = f.namespace().join("parked");
    fs::rename(&path, &parked).unwrap();
    symlink(&outside, &path).unwrap();
    assert!(matches!(
        profile.open_team(&ident),
        Err(StorageError::UntrustedPath)
    ));
    assert_eq!(team.checked_directory(), Err(StorageError::PathChanged));
    fs::remove_file(&path).unwrap();
    fs::rename(&parked, &path).unwrap();
    fs::remove_file(marker(&path)).unwrap();
    symlink(outside.join("sentinel"), marker(&path)).unwrap();
    assert!(matches!(
        profile.open_team(&ident),
        Err(StorageError::UntrustedPath)
    ));
    assert!(matches!(
        team.checked_directory(),
        Err(StorageError::UntrustedPath)
    ));
    assert_eq!(fs::read(outside.join("sentinel")).unwrap(), b"untouched");
    assert_eq!(fs::read_dir(outside).unwrap().count(), 1);
}

#[test]
fn marker_hardlink_and_path_replacement_invalidate_capabilities() {
    let f = Fixture::new();
    let profile = OwnedProfile::create(&f.root, "profile", true).unwrap();
    let ident = identity("a", "inc");
    let team = profile.create_team(&ident).unwrap();
    let path = team.checked_directory().unwrap();
    let hardlink = f.base.join("hardlink");
    fs::hard_link(marker(&path), &hardlink).unwrap();
    assert_eq!(team.checked_directory(), Err(StorageError::UntrustedPath));
    fs::remove_file(hardlink).unwrap();

    // Exact marker bytes replaced in a new file must invalidate the pinned
    // handle, even though a later explicit reopen can read the identity.
    let replacement = path.join("replacement");
    let content = fs::read(marker(&path)).unwrap();
    fs::write(&replacement, content).unwrap();
    fs::set_permissions(&replacement, fs::Permissions::from_mode(0o600)).unwrap();
    fs::rename(replacement, marker(&path)).unwrap();
    assert_eq!(team.checked_directory(), Err(StorageError::PathChanged));
    assert!(profile.open_team(&ident).is_ok());

    // Replace entire namespace; old profile capability must not create a
    // new team inside the replacement regardless of its contents.
    let namespace = f.namespace();
    let parked = f.root.join("parked-namespace");
    fs::rename(&namespace, &parked).unwrap();
    fs::create_dir(&namespace).unwrap();
    fs::set_permissions(&namespace, fs::Permissions::from_mode(0o700)).unwrap();
    assert!(matches!(
        profile.create_team(&identity("other", "inc")),
        Err(StorageError::PathChanged)
    ));
    assert_eq!(fs::read_dir(namespace).unwrap().count(), 0);
}

#[test]
fn concurrent_same_team_create_has_one_winner_and_no_overwrite() {
    let f = Fixture::new();
    let profile = Arc::new(OwnedProfile::create(&f.root, "profile", true).unwrap());
    let gate = Arc::new(Barrier::new(8));
    let mut workers = Vec::new();
    for i in 0..8 {
        let p = profile.clone();
        let b = gate.clone();
        workers.push(thread::spawn(move || {
            b.wait();
            p.create_team(&identity("same", &format!("inc-{i}")))
                .map(|t| t.identity().clone())
        }));
    }
    let outcomes: Vec<_> = workers.into_iter().map(|t| t.join().unwrap()).collect();
    let winners: Vec<_> = outcomes.iter().filter_map(|r| r.as_ref().ok()).collect();
    assert_eq!(winners.len(), 1);
    assert_eq!(
        outcomes
            .iter()
            .filter(|r| matches!(r, Err(StorageError::Collision)))
            .count(),
        7
    );
    assert!(profile.open_team(winners[0]).is_ok());
    assert_eq!(fs::read_dir(f.namespace()).unwrap().count(), 2);
}

#[test]
fn oversized_malformed_special_and_nonprivate_markers_fail_closed() {
    use std::{ffi::CString, os::unix::ffi::OsStrExt};
    let f = Fixture::new();
    fs::set_permissions(&f.root, fs::Permissions::from_mode(0o777)).unwrap();
    assert!(matches!(
        OwnedProfile::create(&f.root, "profile", true),
        Err(StorageError::UntrustedPath)
    ));
    fs::set_permissions(&f.root, fs::Permissions::from_mode(0o700)).unwrap();
    let profile = OwnedProfile::create(&f.root, "profile", true).unwrap();
    let id = identity("test", "inc");
    let team = profile.create_team(&id).unwrap();
    let path = team.checked_directory().unwrap();
    let marker = marker(&path);
    fs::set_permissions(&marker, fs::Permissions::from_mode(0o644)).unwrap();
    assert!(matches!(
        profile.open_team(&id),
        Err(StorageError::UntrustedPath)
    ));
    fs::set_permissions(&marker, fs::Permissions::from_mode(0o600)).unwrap();
    fs::write(&marker, vec![b'x'; 4097]).unwrap();
    assert!(matches!(
        profile.open_team(&id),
        Err(StorageError::CorruptMarker)
    ));
    fs::write(&marker,b"{\"kind\":\"team\",\"schemaVersion\":1,\"profileId\":\"profile\",\"teamId\":\"test\",\"incarnationId\":\"inc\",\"teamId\":\"test\"}").unwrap();
    assert!(matches!(
        profile.open_team(&id),
        Err(StorageError::CorruptMarker)
    ));
    fs::remove_file(&marker).unwrap();
    let fifo = CString::new(marker.as_os_str().as_bytes()).unwrap();
    // SAFETY: temporary fixture path and private mode; no existing entry.
    assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
    assert!(matches!(
        profile.open_team(&id),
        Err(StorageError::UntrustedPath)
    ));
}
