use std::sync::atomic::{AtomicU64, Ordering};

use plugin_contract::{PluginId, PluginManifestV1, SignerId};
use plugin_package::{
    assemble_verified, sha256_hex, verify_package, ApprovedInstallIntent, ApprovedRollbackIntent,
    ApprovedStateChangeIntent, InstallState, PackageError, PluginStore, SourceId, TrustStore,
    TrustedSource, VerifiedPackage, PACKAGE_HEADER_BYTES, PACKAGE_SIGNATURE_BYTES,
};
use ring::signature::{Ed25519KeyPair, KeyPair};

static TEST_DIR_SEQ: AtomicU64 = AtomicU64::new(0);

// Public deterministic test-only signing seeds; NEVER trusted in production.
const SEED_PRIMARY: [u8; 32] = [0x11; 32];
const SEED_ROTATED: [u8; 32] = [0x22; 32];

fn keypair(seed: &[u8; 32]) -> (Ed25519KeyPair, [u8; 32]) {
    let kp = Ed25519KeyPair::from_seed_unchecked(seed).expect("deterministic test seed");
    let mut pubkey = [0u8; 32];
    pubkey.copy_from_slice(kp.public_key().as_ref());
    (kp, pubkey)
}

fn sign_manifest(kp: &Ed25519KeyPair, manifest_json: &str) -> [u8; PACKAGE_SIGNATURE_BYTES] {
    let manifest = PluginManifestV1::decode_canonical(manifest_json.as_bytes()).expect("canonical");
    let sig = kp.sign(&manifest.signing_message());
    let mut out = [0u8; PACKAGE_SIGNATURE_BYTES];
    out.copy_from_slice(sig.as_ref());
    out
}

fn wasm_manifest(id: &str, version: &str, signer: &str, payload: &[u8]) -> String {
    let payload_sha = sha256_hex(payload);
    let source_sha = sha256_hex(b"synthetic-source-archive");
    format!(
        concat!(
            r#"{{"schema_version":1,"id":"{}","version":"{}","#,
            r#""kind":"core_wasm","abi":"core1_v1","#,
            r#""host_api":{{"major":1,"min_minor":0,"max_minor":1}},"#,
            r#""payload_bytes":{},"#,
            r#""payload_sha256":"{}","#,
            r#""signer_id":"{}","#,
            r#""entrypoints":["redact_context"],"#,
            r#""required_capabilities":["redact_context"],"#,
            r#""optional_capabilities":[],"#,
            r#""ceilings":{{"input_bytes":4096,"output_bytes":4096,"memory_pages":16,"fuel":100000,"wall_ms":500}},"#,
            r#""license":"MIT","#,
            r#""source_sha256":"{}"}}"#
        ),
        id,
        version,
        payload.len(),
        payload_sha.as_str(),
        signer,
        source_sha.as_str()
    )
}

fn data_pack_manifest(id: &str, version: &str, signer: &str, payload: &[u8]) -> String {
    let payload_sha = sha256_hex(payload);
    let source_sha = sha256_hex(b"synthetic-data-source");
    format!(
        concat!(
            r#"{{"schema_version":1,"id":"{}","version":"{}","#,
            r#""kind":"data_pack","abi":"data_v1","#,
            r#""host_api":{{"major":1,"min_minor":0,"max_minor":0}},"#,
            r#""payload_bytes":{},"#,
            r#""payload_sha256":"{}","#,
            r#""signer_id":"{}","#,
            r#""entrypoints":[],"required_capabilities":[],"optional_capabilities":[],"#,
            r#""ceilings":{{"input_bytes":0,"output_bytes":0,"memory_pages":0,"fuel":0,"wall_ms":0}},"#,
            r#""license":"MIT","#,
            r#""source_sha256":"{}"}}"#
        ),
        id,
        version,
        payload.len(),
        payload_sha.as_str(),
        signer,
        source_sha.as_str()
    )
}

fn build_verified(
    source_id: &SourceId,
    kp: &Ed25519KeyPair,
    manifest_json: &str,
    payload: &[u8],
    trust: &TrustStore,
) -> VerifiedPackage {
    let sig = sign_manifest(kp, manifest_json);
    assemble_verified(source_id, manifest_json.as_bytes(), payload, sig, trust)
        .expect("verified package")
}

#[test]
fn verifies_signed_wasm_and_data_pack_and_rejects_tampering_or_wrong_trust() {
    let (kp, pubkey) = keypair(&SEED_PRIMARY);
    let source_id = SourceId::parse("pi_official").expect("source");
    let signer_id = SignerId::parse("pi_preview").expect("signer");
    let plugin_id = PluginId::parse("pi.context.redact").expect("plugin");
    let data_id = PluginId::parse("pi.skills.playbook").expect("data id");

    assert_eq!(
        TrustedSource::new(
            source_id.clone(),
            signer_id.clone(),
            [0u8; 32],
            [plugin_id.clone()],
        )
        .unwrap_err(),
        PackageError::InvalidPublicKey
    );
    assert_eq!(
        TrustedSource::new(source_id.clone(), signer_id.clone(), pubkey, []).unwrap_err(),
        PackageError::EmptyAllowlist
    );

    let trusted = TrustedSource::new(
        source_id.clone(),
        signer_id.clone(),
        pubkey,
        [plugin_id.clone(), data_id.clone()],
    )
    .expect("trusted");
    let trust = TrustStore::new([trusted]).expect("trust store");

    let payload = b"\0asm\x01\0\0\0synthetic-wasm-bytes";
    let manifest_json = wasm_manifest("pi.context.redact", "1.0.0", "pi_preview", payload);
    let verified = build_verified(&source_id, &kp, &manifest_json, payload, &trust);
    assert_eq!(verified.payload(), payload);
    assert_eq!(
        verified.frame_bytes().len(),
        PACKAGE_HEADER_BYTES + manifest_json.len() + payload.len()
    );

    // Data pack verifies cleanly too.
    let data_payload = b"# Skill Data Pack\n";
    let data_json = data_pack_manifest("pi.skills.playbook", "0.1.0", "pi_preview", data_payload);
    let verified_data = build_verified(&source_id, &kp, &data_json, data_payload, &trust);
    assert_eq!(verified_data.payload(), data_payload);

    // Trailing byte fails closed.
    let mut with_trailing = verified.frame_bytes().to_vec();
    with_trailing.push(0x00);
    assert_eq!(
        verify_package(&source_id, &with_trailing, &trust).unwrap_err(),
        PackageError::FrameLengthMismatch
    );

    // Corrupted magic fails closed.
    let mut bad_magic = verified.frame_bytes().to_vec();
    bad_magic[0] = b'X';
    assert_eq!(
        verify_package(&source_id, &bad_magic, &trust).unwrap_err(),
        PackageError::InvalidHeader
    );

    // Flipped signature bit fails closed.
    let mut bad_sig = verified.frame_bytes().to_vec();
    bad_sig[20] ^= 0x01;
    assert_eq!(
        verify_package(&source_id, &bad_sig, &trust).unwrap_err(),
        PackageError::InvalidSignature
    );

    // Tampered payload byte fails digest check.
    let mut bad_payload = verified.frame_bytes().to_vec();
    let last = bad_payload.len() - 1;
    bad_payload[last] ^= 0x01;
    assert_eq!(
        verify_package(&source_id, &bad_payload, &trust).unwrap_err(),
        PackageError::PayloadDigestMismatch
    );

    // Unlisted plugin rejected even with valid signature.
    let unlisted_json = wasm_manifest("pi.unlisted.tool", "1.0.0", "pi_preview", payload);
    let unlisted_sig = sign_manifest(&kp, &unlisted_json);
    assert_eq!(
        assemble_verified(
            &source_id,
            unlisted_json.as_bytes(),
            payload,
            unlisted_sig,
            &trust,
        )
        .unwrap_err(),
        PackageError::PluginNotAllowedBySource
    );

    // Unknown source rejected.
    let other_source = SourceId::parse("other_source").expect("other");
    assert_eq!(
        verify_package(&other_source, verified.frame_bytes(), &trust).unwrap_err(),
        PackageError::UntrustedSource
    );
}

#[cfg(target_os = "linux")]
mod linux_store_tests {
    use std::fs;
    use std::os::unix::fs::{symlink, PermissionsExt};
    use std::path::PathBuf;

    use super::*;

    struct TempPrivateDir(PathBuf);

    impl TempPrivateDir {
        fn new(label: &str) -> Self {
            let seq = TEST_DIR_SEQ.fetch_add(1, Ordering::Relaxed);
            let dir = std::env::temp_dir().join(format!(
                "pi-plugin-pkg-{}-{}-{}",
                label,
                std::process::id(),
                seq
            ));
            fs::create_dir(&dir).expect("create private temp dir");
            fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).expect("chmod 0700");
            Self(fs::canonicalize(&dir).expect("canonicalize"))
        }
    }

    impl Drop for TempPrivateDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn install_upgrade_disable_rollback_tombstone_and_purge_lifecycle() {
        let dir = TempPrivateDir::new("lifecycle");
        let (kp, pubkey) = keypair(&SEED_PRIMARY);
        let source_id = SourceId::parse("pi_official").expect("source");
        let signer_id = SignerId::parse("pi_preview").expect("signer");
        let plugin_id = PluginId::parse("pi.context.redact").expect("plugin");
        let trust = TrustStore::new([TrustedSource::new(
            source_id.clone(),
            signer_id.clone(),
            pubkey,
            [plugin_id.clone()],
        )
        .expect("trusted")])
        .expect("trust");

        let mut store = PluginStore::open(&dir.0).expect("open fresh store");
        // Second concurrent open on same directory is refused via flock.
        assert_eq!(
            PluginStore::open(&dir.0).err(),
            Some(PackageError::StoreBusy)
        );

        let v1_payload = b"\0asm\x01\0\0\0v1";
        let v1 = build_verified(
            &source_id,
            &kp,
            &wasm_manifest("pi.context.redact", "1.0.0", "pi_preview", v1_payload),
            v1_payload,
            &trust,
        );
        let stamp0 = store.stamp().expect("stamp0");
        let r1 = store
            .install_or_update(
                &v1,
                &ApprovedInstallIntent {
                    before_stamp: stamp0,
                    expected_current_pack_sha256: None,
                    approved_new_pack_sha256: v1.pack_sha256().clone(),
                },
            )
            .expect("install v1");
        assert_eq!(r1.state, InstallState::InstalledInactive);
        assert_eq!(r1.after_stamp.revision, 1);

        let read_v1 = store
            .read_verified(&plugin_id, &trust)
            .expect("read verified v1");
        assert_eq!(read_v1.reverify(&store, &trust), Ok(()));

        // Disable plugin -> read_verified refuses exposing disabled payload.
        let r_dis = store
            .disable(&ApprovedStateChangeIntent {
                before_stamp: r1.after_stamp.clone(),
                plugin_id: plugin_id.clone(),
            })
            .expect("disable");
        assert_eq!(r_dis.state, InstallState::Disabled);
        assert_eq!(
            store.read_verified(&plugin_id, &trust).unwrap_err(),
            PackageError::NotInstalled
        );

        // Upgrade to v1.2.0 preserves Disabled state and records v1.0.0 rollback.
        let v2_payload = b"\0asm\x01\0\0\0v2";
        let v2 = build_verified(
            &source_id,
            &kp,
            &wasm_manifest("pi.context.redact", "1.2.0", "pi_preview", v2_payload),
            v2_payload,
            &trust,
        );
        let r2 = store
            .install_or_update(
                &v2,
                &ApprovedInstallIntent {
                    before_stamp: r_dis.after_stamp.clone(),
                    expected_current_pack_sha256: Some(v1.pack_sha256().clone()),
                    approved_new_pack_sha256: v2.pack_sha256().clone(),
                },
            )
            .expect("upgrade v2");
        assert_eq!(r2.state, InstallState::Disabled);
        // Old v1 read handle is now stale.
        assert_eq!(
            read_v1.reverify(&store, &trust),
            Err(PackageError::NotInstalled)
        );

        // Silent signer key replacement under same signer_id is rejected.
        let (kp_rot, pub_rot) = keypair(&SEED_ROTATED);
        let rot_trust = TrustStore::new([TrustedSource::new(
            source_id.clone(),
            signer_id,
            pub_rot,
            [plugin_id.clone()],
        )
        .expect("rot trusted")])
        .expect("rot trust");
        let v3_rot = build_verified(
            &source_id,
            &kp_rot,
            &wasm_manifest(
                "pi.context.redact",
                "1.3.0",
                "pi_preview",
                b"\0asm\x01\0\0\0v3",
            ),
            b"\0asm\x01\0\0\0v3",
            &rot_trust,
        );
        assert_eq!(
            store
                .install_or_update(
                    &v3_rot,
                    &ApprovedInstallIntent {
                        before_stamp: r2.after_stamp.clone(),
                        expected_current_pack_sha256: Some(v2.pack_sha256().clone()),
                        approved_new_pack_sha256: v3_rot.pack_sha256().clone(),
                    },
                )
                .unwrap_err(),
            PackageError::SignerKeyChanged
        );

        // Explicit single-step rollback restores v1.0.0, preserves Disabled,
        // and leaves highest_version = 1.2.0 intact.
        let r_rb = store
            .rollback(
                &ApprovedRollbackIntent {
                    before_stamp: r2.after_stamp.clone(),
                    plugin_id: plugin_id.clone(),
                    expected_current_pack_sha256: v2.pack_sha256().clone(),
                    expected_rollback_pack_sha256: v1.pack_sha256().clone(),
                },
                &trust,
            )
            .expect("rollback to v1");
        assert_eq!(r_rb.state, InstallState::Disabled);
        let entry = store.snapshot().unwrap().entry(&plugin_id).unwrap();
        assert_eq!(entry.current_version.as_ref().unwrap().as_str(), "1.0.0");
        assert_eq!(entry.highest_version.as_str(), "1.2.0");
        assert!(entry.rollback.is_none());

        // Downgrade below watermark (1.1.0 < 1.2.0) is rejected.
        let v1_1 = build_verified(
            &source_id,
            &kp,
            &wasm_manifest(
                "pi.context.redact",
                "1.1.0",
                "pi_preview",
                b"\0asm\x01\0\0\0v11",
            ),
            b"\0asm\x01\0\0\0v11",
            &trust,
        );
        assert_eq!(
            store
                .install_or_update(
                    &v1_1,
                    &ApprovedInstallIntent {
                        before_stamp: r_rb.after_stamp.clone(),
                        expected_current_pack_sha256: Some(v1.pack_sha256().clone()),
                        approved_new_pack_sha256: v1_1.pack_sha256().clone(),
                    },
                )
                .unwrap_err(),
            PackageError::RollbackOrDowngradeRejected
        );

        // Same watermark version with altered bytes is rejected.
        let v2_alt = build_verified(
            &source_id,
            &kp,
            &wasm_manifest(
                "pi.context.redact",
                "1.2.0",
                "pi_preview",
                b"\0asm\x01\0\0\0v2x",
            ),
            b"\0asm\x01\0\0\0v2x",
            &trust,
        );
        assert_eq!(
            store
                .install_or_update(
                    &v2_alt,
                    &ApprovedInstallIntent {
                        before_stamp: r_rb.after_stamp.clone(),
                        expected_current_pack_sha256: Some(v1.pack_sha256().clone()),
                        approved_new_pack_sha256: v2_alt.pack_sha256().clone(),
                    },
                )
                .unwrap_err(),
            PackageError::SameVersionDifferentBytes
        );

        // Reopen inactive -> read_verified succeeds on rolled-back v1.
        let r_reopen = store
            .reopen_inactive(&ApprovedStateChangeIntent {
                before_stamp: r_rb.after_stamp.clone(),
                plugin_id: plugin_id.clone(),
            })
            .expect("reopen");
        assert_eq!(r_reopen.state, InstallState::InstalledInactive);
        assert_eq!(
            store
                .read_verified(&plugin_id, &trust)
                .expect("read v1")
                .package()
                .payload(),
            v1_payload
        );

        // Remove leaves tombstone; purge removes both unreferenced v1 & v2 pack objects.
        let r_rem = store
            .remove(&ApprovedStateChangeIntent {
                before_stamp: r_reopen.after_stamp.clone(),
                plugin_id: plugin_id.clone(),
            })
            .expect("remove");
        assert_eq!(r_rem.state, InstallState::RemovedTombstone);
        assert_eq!(store.purge_unreferenced().expect("purge"), 2);

        // Exact highest-version bytes (v2) may be cleanly reinstalled over tombstone.
        let r_reinstall = store
            .install_or_update(
                &v2,
                &ApprovedInstallIntent {
                    before_stamp: r_rem.after_stamp,
                    expected_current_pack_sha256: None,
                    approved_new_pack_sha256: v2.pack_sha256().clone(),
                },
            )
            .expect("reinstall exact highest v2");
        assert_eq!(r_reinstall.state, InstallState::InstalledInactive);
    }

    #[test]
    fn unpublished_catalog_next_blocks_until_explicit_discard_without_auto_replay() {
        let dir = TempPrivateDir::new("recovery");
        let (kp, pubkey) = keypair(&SEED_PRIMARY);
        let source_id = SourceId::parse("pi_official").expect("source");
        let signer_id = SignerId::parse("pi_preview").expect("signer");
        let plugin_id = PluginId::parse("pi.context.redact").expect("plugin");
        let trust = TrustStore::new([TrustedSource::new(
            source_id.clone(),
            signer_id,
            pubkey,
            [plugin_id],
        )
        .expect("trusted")])
        .expect("trust");

        let committed_stamp = {
            let store = PluginStore::open(&dir.0).expect("init empty store");
            store.stamp().expect("stamp")
        };

        // Simulate abrupt process exit after writing `catalog.next` before rename.
        let v1 = build_verified(
            &source_id,
            &kp,
            &wasm_manifest(
                "pi.context.redact",
                "1.0.0",
                "pi_preview",
                b"\0asm\x01\0\0\0r",
            ),
            b"\0asm\x01\0\0\0r",
            &trust,
        );
        let staged_catalog = format!(
            concat!(
                r#"{{"schema_version":1,"revision":1,"entries":[{{"id":"pi.context.redact","#,
                r#""kind":"core_wasm","abi":"core1_v1","source_id":"pi_official","#,
                r#""signer_id":"pi_preview","signer_key_sha256":"{}","#,
                r#""state":"installed_inactive","current_version":"1.0.0","#,
                r#""current_pack_sha256":"{}","current_manifest_sha256":"{}","#,
                r#""current_payload_sha256":"{}","current_pack_bytes":{},"#,
                r#""highest_version":"1.0.0","highest_pack_sha256":"{}","rollback":null}}]}}"#
            ),
            v1.signer_key_sha256().as_str(),
            v1.pack_sha256().as_str(),
            v1.manifest_sha256().as_str(),
            v1.manifest().payload_sha256().as_str(),
            v1.frame_bytes().len(),
            v1.pack_sha256().as_str(),
        );
        let next_path = dir.0.join("catalog.next");
        fs::write(&next_path, staged_catalog.as_bytes()).expect("write staged");
        fs::set_permissions(&next_path, fs::Permissions::from_mode(0o600)).expect("chmod 0600");

        let mut reopened = PluginStore::open(&dir.0).expect("reopen detects pending");
        let pending = reopened
            .pending_recovery()
            .expect("pending recovery")
            .clone();
        assert_eq!(pending.current_stamp, committed_stamp);
        assert_eq!(pending.candidate_stamp.revision, 1);
        assert_eq!(
            reopened.snapshot().unwrap_err(),
            PackageError::PendingRecoveryRequired
        );

        let restored = reopened
            .discard_unpublished(&pending)
            .expect("discard unpublished");
        assert_eq!(restored, committed_stamp);
        assert!(reopened.snapshot().unwrap().entries().is_empty());
        assert!(!next_path.exists());
    }

    #[test]
    fn refuses_unsafe_permissions_symlinks_and_missing_catalog_in_populated_dir() {
        // Group-readable dir rejected.
        let wide_dir = TempPrivateDir::new("wide");
        fs::set_permissions(&wide_dir.0, fs::Permissions::from_mode(0o755)).expect("chmod 0755");
        assert_eq!(
            PluginStore::open(&wide_dir.0).err(),
            Some(PackageError::UnsafeDirectory)
        );

        // Missing catalog in non-empty directory rejected (never silently reinitialized).
        let populated = TempPrivateDir::new("populated");
        fs::write(populated.0.join("orphan.dat"), b"keep").expect("write orphan");
        assert_eq!(
            PluginStore::open(&populated.0).err(),
            Some(PackageError::MissingCatalogInNonEmptyRoot)
        );

        // Symlinked catalog.json rejected via O_NOFOLLOW.
        let sym_dir = TempPrivateDir::new("symlink");
        let target = sym_dir.0.join("real.json");
        fs::write(&target, b"{}").expect("write target");
        symlink(&target, sym_dir.0.join("catalog.json")).expect("symlink");
        assert_eq!(
            PluginStore::open(&sym_dir.0).err(),
            Some(PackageError::UnsafeDirectory)
        );
    }

    #[test]
    fn refuses_on_disk_pack_tampering_source_switch_kind_switch_and_stale_cas() {
        let dir = TempPrivateDir::new("tamper-and-cas");
        let (kp, pubkey) = keypair(&SEED_PRIMARY);
        let source_a = SourceId::parse("source_alpha").expect("source a");
        let source_b = SourceId::parse("source_beta").expect("source b");
        let signer_id = SignerId::parse("pi_preview").expect("signer");
        let plugin_id = PluginId::parse("pi.context.redact").expect("plugin");
        let trust = TrustStore::new([
            TrustedSource::new(
                source_a.clone(),
                signer_id.clone(),
                pubkey,
                [plugin_id.clone()],
            )
            .expect("a"),
            TrustedSource::new(source_b.clone(), signer_id, pubkey, [plugin_id.clone()])
                .expect("b"),
        ])
        .expect("trust");

        assert!(!format!("{source_a:?}").contains("alpha"));
        assert!(!format!("{trust:?}").contains("alpha"));

        let mut store = PluginStore::open(&dir.0).expect("open");
        let stamp0 = store.stamp().expect("stamp0");
        let v1 = build_verified(
            &source_a,
            &kp,
            &wasm_manifest(
                "pi.context.redact",
                "1.0.0",
                "pi_preview",
                b"\0asm\x01\0\0\0a",
            ),
            b"\0asm\x01\0\0\0a",
            &trust,
        );
        let r1 = store
            .install_or_update(
                &v1,
                &ApprovedInstallIntent {
                    before_stamp: stamp0.clone(),
                    expected_current_pack_sha256: None,
                    approved_new_pack_sha256: v1.pack_sha256().clone(),
                },
            )
            .expect("install v1");

        // Stale CAS stamp rejected before any write.
        let v2_same = build_verified(
            &source_a,
            &kp,
            &wasm_manifest(
                "pi.context.redact",
                "2.0.0",
                "pi_preview",
                b"\0asm\x01\0\0\0b",
            ),
            b"\0asm\x01\0\0\0b",
            &trust,
        );
        assert_eq!(
            store
                .install_or_update(
                    &v2_same,
                    &ApprovedInstallIntent {
                        before_stamp: stamp0,
                        expected_current_pack_sha256: Some(v1.pack_sha256().clone()),
                        approved_new_pack_sha256: v2_same.pack_sha256().clone(),
                    },
                )
                .unwrap_err(),
            PackageError::StaleCatalogStamp
        );

        // Source switch under same plugin ID rejected.
        let v2_other_source = build_verified(
            &source_b,
            &kp,
            &wasm_manifest(
                "pi.context.redact",
                "2.0.0",
                "pi_preview",
                b"\0asm\x01\0\0\0b",
            ),
            b"\0asm\x01\0\0\0b",
            &trust,
        );
        assert_eq!(
            store
                .install_or_update(
                    &v2_other_source,
                    &ApprovedInstallIntent {
                        before_stamp: r1.after_stamp.clone(),
                        expected_current_pack_sha256: Some(v1.pack_sha256().clone()),
                        approved_new_pack_sha256: v2_other_source.pack_sha256().clone(),
                    },
                )
                .unwrap_err(),
            PackageError::SourceChanged
        );

        // Kind/ABI change (core_wasm -> data_pack) under same plugin ID rejected.
        let v2_data = build_verified(
            &source_a,
            &kp,
            &data_pack_manifest("pi.context.redact", "2.0.0", "pi_preview", b"data"),
            b"data",
            &trust,
        );
        assert_eq!(
            store
                .install_or_update(
                    &v2_data,
                    &ApprovedInstallIntent {
                        before_stamp: r1.after_stamp,
                        expected_current_pack_sha256: Some(v1.pack_sha256().clone()),
                        approved_new_pack_sha256: v2_data.pack_sha256().clone(),
                    },
                )
                .unwrap_err(),
            PackageError::KindOrAbiChanged
        );

        // Tampering with stored content-addressed object fails closed on read_verified.
        let pack_path = dir
            .0
            .join(format!("pack-{}.piwp", v1.pack_sha256().as_str()));
        let mut bytes = fs::read(&pack_path).expect("read pack");
        let last = bytes.len() - 1;
        bytes[last] ^= 0xff;
        fs::write(&pack_path, &bytes).expect("tamper pack");
        assert_eq!(
            store.read_verified(&plugin_id, &trust).unwrap_err(),
            PackageError::ObjectMissingOrTampered
        );
    }
}
