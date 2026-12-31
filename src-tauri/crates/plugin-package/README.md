# Signed Plugin Package & Private Store v1 (`plugin-package`)

Phase 2 standalone crate implementing signed `.piwp` framing, detached Ed25519
verification, and a single-authority private Linux content-addressed store on
top of [`plugin-contract`](../plugin-contract/README.md).

## Scope and boundaries

- **Zero new third-party dependencies**: reuses the exact pinned `ring = "=0.17.14"`,
  `sha2 = "=0.10.9"`, `serde = "=1.0.230"`, `serde_json = "=1.0.157"`, and Linux
  `libc = "=0.2.192"` already audited in sibling standalone crates.
- **Not a runtime or downloader**: contains no WASM interpreter, no network
  client, no private signing keys, and no desktop/Tauri default linkage.
- **Fixed 80-byte-header `.piwp` frame** (no ZIP, decompression, symlinks, or
  caller-chosen paths):
  - `0..8`: `PIWP` + `\x00\x01\x00\x00`
  - `8..12`: big-endian `u32` canonical manifest length (`1..=65536`)
  - `12..16`: big-endian `u32` payload length (`1..=16777216`)
  - `16..80`: raw 64-byte detached Ed25519 signature over
    `pi-desktop-plugin-pack-v1\0 || manifest_bytes`
  - `80..`: exact canonical manifest bytes followed by exact payload bytes
- **External trust & anti-key-swap**: `TrustStore` and `TrustedSource` are
  in-process trusted values (never `Deserialize`), enforce non-empty plugin
  allowlists, reject weak Ed25519 points, and bind installed entries to
  `signer_key_sha256` so silent key replacement under the same `signer_id` is
  rejected.
- **Single-authority private Linux store** (`UnsupportedPlatform` on non-Linux):
  - Requires canonical ordinary non-root `0700` directory with trusted
    ancestors and exclusive `flock` on `catalog.lock` (binding `(dev, ino)`).
  - Content-addressed immutable objects `pack-<sha256>.piwp` (`0600`), capped
    at 128 identities (including tombstones), 256 retained objects, and
    128 MiB total bytes.
  - Installs and updates always land in `InstalledInactive` (or preserve
    `Disabled` across upgrades/rollbacks); never automatically activates.
  - Atomic `catalog.next` -> `fsync` -> `renameat` -> dir `fsync` -> exact
    `CatalogStamp` readback; uncertain write poisons the store handle.
  - Unpublished `catalog.next` on reopen enters explicit `pending_recovery`
    and blocks normal reads/writes until reviewed `discard_unpublished`
    (never auto-replayed).
  - Uninstall retains anti-rollback watermark as `RemovedTombstone`; explicit
    single-step `rollback` re-verifies the retained artifact under current
    trust without lowering `highest_version`.

## Verification

```sh
cargo fmt --manifest-path src-tauri/crates/plugin-package/Cargo.toml -- --check
cargo clippy --manifest-path src-tauri/crates/plugin-package/Cargo.toml --offline --locked --all-targets -- -D warnings
cargo test --manifest-path src-tauri/crates/plugin-package/Cargo.toml --offline --locked
```
