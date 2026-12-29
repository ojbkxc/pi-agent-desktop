# Independent development edition: release isolation

**Development-only, not a release channel.** The working name is
Pi Agent Independent (Development). The current stable app continues using
`com.abcwyc.pi-agent`, its existing installer and updater URL, port and data
locations. Run the independent desktop using `npm run desktop:dev:independent`.
The development wrapper supplies the independent config
`com.ojbkxc.pi-agent-independent-dev`, localhost port 30142, separate Next build
output, Rust target directory, native instance lock, and private runtime store
under `~/.pi-agent-independent-development/home`. It does not migrate data.
The independent native capability set excludes updater and autostart permissions;
the native updater is not registered even if a stable public key was inherited.
The runtime child uses its own HOME, agent/team and XDG/application data paths.
The build wrapper rejects extra config/build arguments.

Independent packaged builds are intentionally blocked. No signing key, public
update URL, installer, release tag, new public repository or final brand is
authorized by this development configuration. Stable signing/sync workflows are
restricted to main; their version and updater feed are unchanged.

## Required before independent packaging/public release

- Final product name and immutable app/package identifiers, binary name,
  platform-specific installer upgrade/uninstall identity and separate resource
  names; verify stable and independent installed side by side.
- Verify native app data/cache/logs, OS single-instance behavior, tray/autostart
  and webview storage on Windows/macOS/Linux with both editions running.
- Define and verify a packaged server runtime with explicitly isolated storage,
  independent token and port; audit inherited SDK/plugin/extension environment,
  user secrets and third-party subprocess configuration. Development mode is
  not a sandbox for arbitrary user-installed code.
- Choose independent repository/feed and signing key, independent version/tag
  namespace and platform-specific installation/update validation. Never serve
  independent releases through stable `latest.json`, and never consume stable
  releases from independent. No fallback to the stable feed.
- Remove build block only after explicit authorization and full platform CI,
  local coexistence/upgrade/rollback testing and updater cross-feed negative tests.

The first slice tests configuration/env routing, package refusal and stable
workflow guards; it does not assert native desktop coexistence or packaging has
been exercised.

## Continuous checks on independent-dev

The branch-specific `independent-checks.yml` runs locked npm installation,
TypeScript, ESLint, the full unit test suite, and Chromium E2E using the
independent Next output. The E2E harness uses temporary data and faux model
fixtures. A separate Linux native check installs Tauri's system dependencies,
reads the actual independent development overlay and runs
`cargo check --no-default-features --locked` with isolated runtime/target paths;
it also executes the explicit package-refusal gate. This checks compilation,
not app launch or side-by-side installation.

The `independent-domain.yml` matrix checks current stable Rust and MSRV 1.85.0,
formatting, dependency fetch from the locked graph, and both default and
`wire` feature tests offline. Both workflows handle pushes to and PRs targeting
`independent-dev`. Manual execution is guarded to that branch (GitHub may
require the workflow to exist on its default branch before showing a manual
dispatch). Neither has write permissions, signing secrets, an installer
upload, or a release action. A failure must be resolved before progressing
the relevant development gate; the separate independent packaging block
remains in force even if all CI jobs are green.

## Offline public-material release preflight

The preflight is informational. It never signs, publishes, creates a repository,
changes product names/configs, opens the packaging gate or reads signing
environment variables/private key files. The only input is explicit public JSON
on stdin, using the blank example
`scripts/fixtures/independent-release-public-plan.example.json`.

```sh
# Missing (exit 1), safe to run before product decisions:
node scripts/independent-release-preflight.mjs
# Fill a copy with explicitly approved public metadata; pipe that copy:
node scripts/independent-release-preflight.mjs --stdin < public-plan.json
```

`configurationStatus` is `missing`, `invalid`, or `ready`. Ready means the
supplied public fields are structurally valid and do not collide with the
checked-in stable/dev identities. It does **not** imply a repository exists,
the feed is reachable, or signing is possible. The result always includes
`releaseStatus: "blocked"`; exit 0 is configuration-only readiness and never
deployment authorization. Errors report field/status codes, not raw inputs.

The plan needs final product/app/package/binary names, a dedicated GitHub
repository and its canonical HTTPS release manifest URL, a bounded release
version, and a tag prefix outside stable's `v*` namespace. It also needs
independent and stable **public** Tauri updater keys (not private material).
If the stable public key is not checked into the repository, its known public
value must be supplied to rule out key reuse. The packet comparison ignores
untrusted comments and checks both key ID and public bytes. Ownership,
provenance and real feed/signature validation still require separate evidence.

All placeholder values are intentionally blank; no final name, repository,
version, key or feed is selected by this example. Cross-platform install,
packaged runtime, update/rollback and explicit authorization gates above remain
required. CI also tests the independent store crate (using the locked graph and
temporary database fixtures) on MSRV/stable Rust after fetching dependencies.
