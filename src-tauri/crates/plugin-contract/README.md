# Isolated Plugin Contract v1 (`plugin-contract`)

Pure, host-independent contract crate for future isolated Core WASM plugins and
static signed data packs in `pi-agent-desktop`.

## Scope and boundaries

- **Not a runtime or package store**: performs zero filesystem I/O, zero
  subprocess spawning, zero signature verification, zero network requests, and
  zero WASM execution. Not linked into `src-tauri/Cargo.toml` default builds.
- **Zero new external dependencies**: reuses the exact pinned `serde = "=1.0.230"`
  and `serde_json = "=1.0.157"` lock closure already verified by sibling
  standalone crates (`language-service`, `session-history`).
- **Hard separation of `data_pack` vs `core_wasm`**:
  - `data_pack` (`abi = "data_v1"`): payload `1..=16 MiB`, empty entrypoints and
    capabilities, all-zero ceilings. Rejected by [`negotiate`] so static packs
    never launch an interpreter.
  - `core_wasm` (`abi = "core1_v1"`): payload `1..=2 MiB`, strict `memory` +
    `pi_transform(i32, i32, i32, i32) -> i32` ABI, bounded `input_bytes` /
    `output_bytes` (`<= 64 KiB`), `memory_pages` (`3..=256`, 16 MiB incl. two
    host I/O pages), `fuel` (`<= 100_000_000`), and `wall_ms` (`<= 5_000`).
- **Canonical manifest bytes**: `PluginManifestV1::decode_canonical` requires
  compact UTF-8 JSON with exact field order, no insignificant whitespace, no
  trailing newline, unique ascending wire-name lists, numeric semver
  (`major.minor.patch`), and redacted `Debug` on validated text newtypes.
  `signing_message()` prefixes `pi-desktop-plugin-pack-v1\0` to the retained
  original canonical bytes for detached Ed25519 verification in Phase 2.
- **Non-wire trust objects**: `HostOffer`, `UserGrant`, and `NegotiatedOffer`
  deliberately do not implement `Deserialize`. Every I/O encoder/decoder
  rechecks `NegotiatedOffer::allows(manifest, entrypoint)` against exact
  canonical manifest bytes and effective `input_bytes` / `output_bytes` ceilings.
- **Initial typed capabilities**:
  1. `redact_context` — bounded text redaction + sorted unique rule counts
  2. `format_tool_output` — bounded plain-text structured card sections
  3. `propose_review_findings` — bounded relative-path read-only findings (never
     auto-applies workspace mutations)

## Verification

```sh
cargo fmt --manifest-path src-tauri/crates/plugin-contract/Cargo.toml -- --check
cargo clippy --manifest-path src-tauri/crates/plugin-contract/Cargo.toml --offline --locked --all-targets -- -D warnings
cargo test --manifest-path src-tauri/crates/plugin-contract/Cargo.toml --offline --locked
```
