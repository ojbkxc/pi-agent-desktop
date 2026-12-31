# Independent development edition: release isolation

**Development-only, not a release channel.** The independent brand is PIXH
(Pi eXecution Harness); the development UI is PIXH (Development). The current stable app continues using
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

Independent public packaged builds are intentionally blocked. The product name PIXH
is chosen, but no signing key, active public update URL, public installer, release
tag or new public repository is activated by this development configuration.
The proposed separate publication identity is recorded in
`scripts/fixtures/pixh-release-public-plan.draft.json`: planned repository
`ojbkxc/PIXH`, binary/package `pixh`, app identifier `com.ojbkxc.pixh`,
and tag namespace `pixh-v`. This is offline draft data only, not an assertion
that the repository/feed exists. Version and both public signing keys remain
unset; no private keys or public release changes are made. The development
identifier, runtime directories, lock, port and compatible edition stay unchanged.
Stable signing/sync workflows are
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

The independent browser gate now runs three real Chromium runners in parallel.
The checked-in `scripts/independent-e2e-shards.json` explicitly partitions the
unchanged `npm run test:e2e` command chain; at the R21 baseline this is 50
scripts (4 production consumers and 23 + 23 fixtures). The production shard
alone builds the independent Next output once and uses `E2E_SERVER_MODE=start`
for chat-scroll-tail, title-feedback, PDF page-fragment and the full application
run (including the actual faux-model SSE/send/reload coverage). The other two
shards use real Chromium against the existing direct component fixtures
(esbuild/TypeScript and local HTTP/page content), not a static replacement.
Every shard installs locked dependencies with Node 22.19.0 and Chromium. All
existing script assertions, locales and temporary data isolation remain in place.
The runner rejects missing/duplicate/foreign/reordered commands, unsupported
chain syntax and newly introduced server/build markers in fixture scripts or
local executable E2E helpers. It records per-script duration and real exit status.
Each shard fails on its first failed command, as the original `&&` chain did;
the matrix keeps the other shards running (`fail-fast: false`). The original
`e2e` required-check name is retained as an aggregate, and fails unless the
whole matrix reports success: failure, skip, cancel or an unknown result is not
success. Independent CI no longer cancels an in-progress verification on a new
push; GitHub's concurrency group can still consolidate pending runs, so the
maintainer should wait for the current verified result before pushing another.
Stable release workflows and the complete serial npm entry are unchanged.

### Independent platform scheduling

The Windows native + Next job runs in `.github/workflows/independent-windows.yml`,
with its own per-ref concurrency group. Its artifact production, download, and
independent readback stay in the same job, run and attempt. It no longer waits
behind an earlier commit’s Linux candidate assembly. The Linux workflow keeps
its existing per-ref group and job dependencies; the macOS Intel gate uses
its own workflow and standard `macos-26-intel` runner (SDK26 and x64 remain
mandatory). All three workflows preserve active runs. GitHub may coalesce
pending commits, so pin the release candidate and verify that exact commit's
required jobs. Runner availability and an actual speedup are not guaranteed.

Core success is **not** full platform acceptance. For a development release
candidate, the Windows native + Next job and Linux evidence must be verified
on the exact candidate commit/tree, and the separate macOS workflow must
complete successfully on that same commit/tree. Each platform's own native and
standalone receipts must additionally bind its own exact workflow run/attempt
(the run IDs across distinct workflows are not expected to match). A queued,
cancelled, failed, missing or older-commit result is not evidence of success.
The source-only review records this required-workflow policy but never claims
CI observation or grants publication authorization. Native macOS WebView/app-
owned server, complete SDK and signed/notarized installation remain separate
unverified requirements; public packaging remains blocked.


Measured serial reference (R19 run 52585512419, job 162713236545): 17m47s total,
14m40s E2E command time for the then-existing 48 scripts. From the last-output
timestamps, the four production scripts consumed roughly 2m10s combined; the
new fixture partition balances approximate prior durations (about 6m30s of
tests per fixture shard, with estimates for the two subsequently added scripts).
Parallel completion is expected to be governed by the slowest shard plus
setup/queue/aggregate, not the sum. Actual improvement and complete browser
acceptance must be measured on the new CI run; more parallel runners may increase
total runner minutes. These are planning estimates, not a measured new speedup.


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

## Linux native development smoke

The branch CI also schedules a **real development-shell launch**, separate
from compile-only `native-dev`. On the GitHub Linux runner its
`native-smoke` job installs GTK/WebKitGTK and Xvfb/D-Bus dependencies, fetches
the exact locked Cargo graph, and compiles the actual independent overlay
without `custom-protocol`. The harness uses a private temporary home, Cargo
cache/target, native state and runtime paths; it does not load an arbitrary
existing binary or any user's configuration.

The resulting Tauri binary connects to a faux local HTTP runtime on the
independent port. The server intentionally answers with two mismatched
instance responses before the valid one. The test fails if the WebView
navigates before successful identity verification. The actual WebView then
invokes the native token and independent read-only projection validator,
valid and invalid, checks that autostart IPC is denied, acknowledges UI
readiness, and uses the authorized quit command. A matching ephemeral token,
exact IPC results, successful native exit and removal of the independent
Linux instance lock are all required; HTTP connectivity or page load alone
is not a pass. Runtime fixture content has no external URLs or real model
operations.

To rerun on a Linux machine with the required system dependencies and a
configured Rust toolchain:

```sh
xvfb-run --auto-servernum --server-args="-screen 0 1600x1000x24" dbus-run-session -- node scripts/independent-native-smoke.mjs
```

This command builds from the current checkout (dependency fetch is the
only expected network access, then build is offline), creates and cleans
its own temporary directories, and fails if the port cannot be exclusively
bound. It never calls Tauri packaging, signing or release tools. The fixture
unit tests are not native-launch evidence: only a successful `native-smoke`
job establishes the Linux development-shell result. It does not establish
Windows/macOS behavior, full application/Next lifecycle, packaging, update
or stable/independent installed coexistence. Those gates remain blocked.

Development presentation identity is also isolated: the independent native
window, startup dialog, tray ID/menu/tooltips and macOS custom menu IDs derive
their working labels from the dev overlay. The Linux development tray uses
its embedded icon pixmap instead of resolving the compatible app's installed
icon name. The compatible edition keeps its existing presentation. The web
build uses the public compile-time marker derived from the independent runtime
marker; either positive marker disables compatible update access, even if the
markers disagree. The independent PWA uses the dev overlay name/manifest
identity, and the UI, update route, native-updater bridge and repository
promotion all refuse the compatible release channel. This does not designate
a final product brand, update feed, icon, or public repository.

Native smoke success is emitted only after the clean app exit, lock release,
live helper process group quiescence, and removal of the harness's own temporary
tree. Mesa/WebKit may flush cache files after app exit, so recursive cleanup
uses bounded retries; permission failures, unreleased live processes and other
unrecoverable errors still fail the job. No general home/workspace cleanup is
permitted.

## Source-input and license evidence inventory

The independent branch now has a read-only `source-inputs` CI job running:

```sh
node scripts/independent-release-inventory.mjs
```

This creates no files and emits a deterministic JSON inventory of the exact
Git commit/tree, clean/dirty state, SHA-256 and byte counts for fixed repository
inputs (dependency locks, build/config files, component baseline and retained
license/notice files). Only a clean anchored checkout with complete, structurally
valid inputs and addressed dependency sources can report `sourceStatus:
"recorded"`. Dirty source, missing inputs, mismatched component versions,
or unresolved source locators cannot establish that status.

The inventory records npm lock entries, possible runtime entries, declared
license metadata and missing entries, registry integrity fields, pinned Git
references and bundled entries with addressed parent archives. It records the
three Cargo locks' checksum/pin evidence, not Cargo license declarations: those
are not in the locks. No source URLs, credentials, notice contents, or private
files are emitted; the source hashes do not prove installed dependencies or
binary reproducibility. The component versions describe the compatibility
baseline only, not an approved independent release. The inventory always
reports `licenseStatus: "unverified"` and `releaseStatus: "blocked"`.

Before distributing a real independent package, preserve the original
copyright/license/notice texts and review adapted code, fonts, vendored
assets, optional skills and each shipped dependency for the actual target
payload. Generate target-specific SBOM/license evidence and reproduce builds
from the exact clean source, pinned toolchain/dependency graph and documented
inputs; verify artifact hashes, provenance, signatures, and update manifests.
The source inventory is a first checkpoint, not legal approval or proof that
all obligations are satisfied.

## Isolated actor executable rehearsal

The independent Rust store CI matrix additionally runs the real
`owned-team-rehearsal` executable offline and locked against its synthetic
fixture and the exact versioned fixture through stdin. Both JSON reports must
be byte-identical; all eight named checks, all 28 events/revisions and four
worker projection records must agree. A malformed stdin fixture must exit
nonzero and return a typed error, not a successful report. This exercises
actor, temporary SQLite store, acknowledgement loss/restart/replay, duplicate
idempotency, late/stale commands, and cleanup through the command boundary.
No live session path or second writer is enabled by the rehearsal.

### Dependency licensing and distribution provenance evidence

`node scripts/independent-license-audit.mjs` records a machine-readable, platform-local
source audit (no packaging). The independent `license-evidence` read-only CI job fetches
locked public dependencies (`npm ci --ignore-scripts`, `cargo fetch --locked` for each
manifest), and retains the JSON as `independent-license-source-evidence`. It lists each
npm lock path (including nested versions and direct runtime/development/optional vs
transitive), each Cargo lock identity and root/direct/transitive relationship, declared
licenses, and SHA-256/size of observed conventional license and notice files. Cargo
sources only match exact crates.io name/version and normalized manifest, not a guessed
license from a checksum. These hashes are locators for the original license documents;
not replacement texts and not verification of the installed code's complete bytes.
Missing or ambiguous local material stays unverified, including platform-specific npm
optional dependencies not installed on the audit runner. No credentials, source URLs,
absolute paths or document content are emitted. The script never launches or signs the app.

The committed-source provenance map includes the original pi-web copyright, Kero palette,
streamdown/remend, Noto font, Catppuccin icons, Opensky adapted logic/platform drivers,
optional redteam skill, and testcase-playbook. It records existing text-file hashes and
staging destinations from `prepare-desktop.mjs`, not observed final installer content.
Important gaps: the root LICENSE and both Opensky NOTICE files are not explicitly staged;
team-engine history, all brand/native artwork rights and optional-skill upstream notices
need review. Node and bundled npm are not covered by the project npm lock; the SDK bundle,
Next trace, complete/deduped dynamic closures, native bindings/WASM and linked Rust/OS
libraries require platform-specific *actual* payload inventory. A future candidate should
retain verbatim applicable original texts and notices and verify the final installed
payload against them. No change to the compatible staging/release path is made here.

This source evidence and a structurally valid independent identity preflight both remain
`releaseStatus: blocked`. License declarations and the presence of text do not certify
license compatibility or fulfillment of distribution obligations. Final branding and
license/provenance review, verified platform payloads, separate signed updater/repository
and true installer/dual-install acceptance remain unset or unverified.

The next source-evidence layer, `node scripts/independent-attribution-stage.mjs`, stages
verbatim original local LICENSE/NOTICE documents by SHA-256 into a **new** isolated
candidate directory (`$RUNNER_TEMP/independent-attribution-candidate` in CI;
a fresh temporary parent locally). Every text is read back and hash-checked;
`manifest.json` maps source package identity, original relative document path and
hash to `texts/<sha256>.txt`. Identical originals are deduplicated without rewriting
the text; the candidate includes root and Opensky notices even though the compatible
packaging recipe does not explicitly stage those notices. The CI-only artifact is
named `independent-attribution-candidate`. It is not an installer or public release;
no stable resource or packaging rule is modified. The candidate directory must not
already exist. No user data or config paths, symlink escapes or arbitrary path input
are permitted. This overinclusive source candidate can contain development-only
license files; it does not infer they are inside a final build.

The attribution stage also records actual local Node runtime license presence and
its adjacent npm package tree, including transitive/scoped/nested dependencies
outside the project lock. It only probes conventional Node distribution layouts
and never executes npm or reads npm configuration. A missing Node LICENSE is
explicitly unverified, even with a functioning executable. The true bundled npm
root used by `prepare-desktop.mjs` is selected in an actual npm invocation, so this
candidate records possible source input rather than promising the runtime will
match an installer. Platform-specific Node binaries, complete runtime bytes and
licenses, bundled SDK `dist/bundle`, `jiti`/`quickjs-wasi` native assets, Bedrock/koffi
resolved closure, Next traced output, system native linker and final installer
inspection remain separate acceptance gates. Existing `stage-package.test.mjs`
exercises closure staging on synthetic package layouts; that and this source
candidate do not replace inspection of a real staged payload. Packaging stays blocked.

#### Reproducibility and downloaded-artifact readback

Candidate attribution staging now runs twice in separate temporary directories,
checks each original document's copied bytes and SHA-256, and compares the exact
manifest bytes before reporting `reproducibleCandidate: true` and its digest. This
reproducibility applies to the source attribution candidate on the same platform
and inputs, not to an installer. A separate read-only `attribution-readback` CI job
then downloads the exact candidate artifact from the same run and invokes
`node scripts/independent-attribution-verify.mjs`. It verifies a clean exact source
commit/tree, locked npm/Cargo identities, the staging recipe hashes and the original
committed notice hashes against the checkout, plus exact unique notice references,
size, SHA-256 and directory membership of every copied text. Extra, missing, duplicate,
redirected or tampered entries cause an explicit nonzero failure; the verifier
never uses an original source path from the artifact to read a file. Locally the
same verifier accepts one extracted candidate directory under the system temp directory.
It never changes the extracted artifact. The verifier's report is a byte/source
correspondence receipt, not a cryptographic signature or legal clearance.

A real independent final staged app payload remains unavailable because the actual
packaging gate is intentionally blocked. The source evidence covers `prepare-desktop`
recipe, locked package identities, and unchanged original texts; it cannot prove
that a Next trace or native linker includes or omits any particular package. Once
an authorized isolated build exists, its actual `resources/server`, the staged
runtime (`resources/node` or macOS helper executable + npm), and installer must be
inventoried against this candidate. The Node distribution license remains explicitly
`not-observed` where not present in the local Node install. No unsigned package,
compatible app/feed/signing reuse or new product identity is authorized by readback.

#### Actual locked runtime-input staging rehearsal

`node scripts/independent-runtime-stage.mjs` now exercises a **real partial** staging
recipe in two fresh OS temporary directories. It uses the same `switchSdkToBundle`,
`stageCompletePackage`, `stageResolvedClosure`, external Bedrock import discovery and
`scanPayload` helpers as `prepare-desktop.mjs`. The actual installed, lock-matched
Pi SDK `dist` trees and bundle rewrite, complete jiti and quickjs-wasi packages,
Bedrock dynamic dependency resolution (including nested conflicting versions),
koffi/native optional dependency closure, and the actual Node executable are
copied. Before the copy, only resolved identities in `package-lock.json`, ordinary
paths under admitted source roots, and exact precomputed file hashes are admitted;
config paths, linked files and unlocked dynamic modules cause failure. Each staged
path and byte count/hash must match the admitted original (the deterministic SDK
manifest rewrite is labeled separately). The existing payload scanner must also
pass. Two separate stages must yield identical inventories before reporting success.
The CI `runtime-input-evidence` gate uses fresh locked npm dependencies and uploads
the JSON receipt, **actual Node executable** and a separate **actual admitted
SDK and dynamic-runtime package byte artifact** copied from the same already
verified stage. Node has a 256 MiB bound. The SDK package artifact has a
40,000-file/512 MiB bound plus a bounded original SDK package manifest; it has
seven-day retention and no duplicate Node executable. No additional compilation
occurs. No stable build or resource directory is touched; the temporary rehearsal
trees are removed. The package artifact includes every admitted recipe file
(including hidden ordinary files) and rejects missing, extra, linked, forbidden
or tampered paths. The readback independently rehashes its exact file set,
verifies each actual package manifest against the committed lock, recovers the
original SDK package.json bytes, independently derives the allowed bundle
rewrite, verifies both original and transformed hashes, and reapplies the
existing prohibited-content scan to all transported bytes. The manifest's exact
source, producer run/attempt and inventory digest must bind to the separate
runtime receipt. This proves the recipe's actual staged package bytes, not a
complete platform runtime, runtime integration or full application.

The executable manifest binds the clean commit/tree, exact producer run/attempt,
Linux x64 ELF architecture, Node **22.19.0**, byte size and SHA-256 to the actual
runtime receipt's original/staged Node row. In the independent same-run readback,
the downloaded binary is hashed against a **separate setup-node@22.19.0 runner
installation executable** before it is ever allowed to execute. Receipt-only,
empty, altered, wrong-architecture/version or mutually forged manifest/binary
proofs cannot bypass that pinned-distribution comparison. Only after a matching
digest is the binary copied into a fresh private temporary directory, rehashed,
and given owner-only execution mode. A fixed built-in Node crypto/filesystem
probe checks actual platform, architecture, version, ABI, executable identity
and a deterministic local file hash challenge. The child has a minimal isolated
environment; it does not run app code, caller-provided inputs, user configuration
or a model/provider. It must exit successfully, remove its probe file, retain
the expected executable hash, and clean the temporary directory. The original
artifact is never chmod'd or executed. This proves the actual partial Node
executable can run, not the full independent runtime, native shell or installer.

This is not the app's traced standalone payload. It does not build Next, include all
traced dependencies, stage bundled npm, link native system libraries, install, sign
or publish the app. Node/npm source license evidence remains as above, including a
possible missing Node distribution LICENSE. A verified input receipt is not a
claim of complete distribution licensing or final installer reproducibility. A
true clean independent build using approved identity, audited complete payload,
platform-specific installer and verified signature/update feed remains gated.

#### Actual Next standalone trace evidence

`node scripts/independent-standalone-trace.mjs` requires a dedicated clean source
checkout with a physical `node_modules` directory inside its tracing root, no
existing `.next-desktop` directory or ignored local config. Our shared cloud
worktree compiled Next and TypeScript, generated all 21 static pages, but Next
explicitly excluded 27 files from the shared symlinked dependency tree outside
`outputFileTracingRoot`; the checker refused the incomplete trace. The rehearsal
now rejects this layout before wasting a build. A fresh CI `npm ci` is used
rather than expanding the tracing root to another checkout. It
launches the actual Next webpack standalone build (`PI_WEB_DESKTOP_BUILD=1` plus
independent edition marker) with an isolated temporary home, provider/signing
credentials excluded, background scheduling/relay/tunnel/telemetry disabled, and a
Node preload rejecting non-loopback socket connections (not an OS network sandbox).
It refuses low disk space and monitors the build's own process group for the disk
budget. It never runs `prepare-desktop.mjs` or Tauri and never writes the compatible
resource directory. Only its own new output and temporary home are cleaned up.

The trace checker compares every actual regular standalone file against an admitted
source: a locked package name/version and identical original local bytes, tracked
project source, identical Next build output, or the explicit generated standalone
launcher. Unknown packages, untracked data, redirected paths, configuration and
changed bytes fail closed; the existing packaged payload scanner is reused. It then
launches the actual standalone entry from its output directory with isolated
synthetic identity and API token. Only after matching the child's identity receipt
will it request the update endpoint; the *compiled* independent marker must deny
the compatible updater even without the independent runtime marker. No model or
real provider request is made. Runtime failure is explicitly `blocked` and fails the
gate rather than reporting a passed startup test. The independent CI uses a fresh
checkout. Before the producer launches it, the **same** build's complete
actual standalone file set is copied into a new isolated artifact root.
The producer compares every byte/hash against the trace, records original
ordinary-file mode intent and source/path provenance, and scans the copied tree.
Only after the existing real standalone preflight succeeds does CI upload the
trace receipt and actual file artifact; no second build runs. The file artifact
is bounded to 40,000 files / 512 MiB total / 128 MiB per file, seven-day
retention. Hidden generated files in .next-desktop are transported only from
the exact scanned owned directory; config/credentials/symlinks/untracked files
are rejected. After a successful loopback preflight, that **same** Next build also
stages actual `.next-desktop/static/` plus the complete committed `public/`
tree in a new isolated artifact directory (not stable resources). No additional
Next build runs. The manifest binds exact generated BUILD_ID bytes, source
commit/tree, producer run/attempt, every file's SHA-256 and byte count, exact
future destination, and clean payload scan. The public source set must match the
committed ordinary Git blobs exactly; symlinks, untracked/hidden files, extra,
missing or changed files fail. Transport uses `next-static/` (not hidden
`.next-desktop/`), with a 10,000-file / 256 MiB total / 16 MiB-per-file limit
and a seven-day artifact retention. Independent readback downloads and hashes
the actual bytes, verifies the trace-bound manifest digest and BUILD_ID, and
rechecks the public blobs and scanner. Essential nonempty build JS chunks and
BUILD_ID assets are required; an empty directory or receipt alone cannot pass.
This is a **partial web asset payload**, not a complete app.

In same-run readback, the standalone artifact's actual regular-file set, SHA-256,
source/provenance, committed Git blobs and exact lock package identities are
checked against the producer's trace-bound manifest; shared locked originals are
also corroborated with the independent runtime input producer before any launch.
Receipt-only, empty, extra, absent, linked, changed or wrong-source payloads fail
closed. The downloaded files are not executed in place: a new disposable server
directory receives byte-verified copies with only recorded owner execute intent
restored (not a packaged permission audit). Already verified static/public bytes
are overlaid at their exact runtime paths only when any pre-existing file has
the same digest, never by overwriting a conflicting source. The independent
Node verifier supplies its **private, pinned-distribution-verified, already
offline-probed executable**; unverified artifact bytes or arbitrary executable
paths are not executable inputs.

This assembled *partial Next server* starts once in a fresh isolated home
using the fixed loopback-only identity and stable-feed-refusal checks. It also
serves one real generated nonempty JS chunk and the committed provider icon
through actual HTTP; bounded response bytes must match their verified asset SHA-256.
No model, real session, authentication credentials or external service is
requested. Redirects and non-loopback Node socket connections are refused; the
readback additionally refuses Unix socket connections (not an OS network sandbox).
The owned child/group, temporary server and isolated home are cleaned before
reporting success; the Node verifier rechecks its executable before removal.
This proves the trace, the verified Node executable and selected static/public
assets work together. It does **not** establish full SDK/dynamic/npm closure,
native libraries/helper, application launch, packaged modes, installer,
complete attribution or signature/update readiness.

#### Same-run candidate evidence contract (independent development only)

The `candidate-evidence-readback` gate is separate from compatible releases. It
requires the successful attribution readback, runtime-input staging and actual
standalone trace/loopback preflight and Linux native smoke jobs, downloads their
four receipts/attribution artifacts plus the actual standalone, static/public, Node executable, SDK runtime package bytes and native debug-probe binary artifacts
from the **same run** in a fresh checkout (no cross-run IDs, repositories or
feeds), and records an evidence receipt only if all agree on the clean exact
source commit/tree, Linux platform/architecture, Node source identity and run ID.
Producer attempt numbers are recorded and must not exceed the readback attempt;
this permits retaining successful same-run evidence on a failed-job retry without
mixing another run or source. Artifacts bind their source/run explicitly, and the
runtime receipt records the successful two-stage reproducibility check. The
readback verifies original attribution text bytes against the source/lock and
compares receipt SHA-256s, path membership, unique file/byte counts, package lock
identities, original-vs-staged hashes and the single allowed SDK manifest rewrite.
It requires the actual standalone own-child identity and compiled independent
updater refusal; a missing, partial, stale, incompatible, malformed or purported
release-authorized receipt fails closed. No raw receipt path is used to open a
source or user file. The new preassembly relationship receipt independently
compares the runtime producer's **original** locked-source file hashes against
the standalone producer's copies (including the allowed SDK manifest rewrite),
requires identical Node/npm distribution metadata, and checks traced project
source against ordinary committed Git blob IDs from the exact tree. It records
distinct-source destination collisions as unresolved assembly-order evidence,
rather than selecting an overwrite. The full actual-byte overlap summary also
distinguishes identical bytes eligible for deduplication, the specifically
verified SDK manifest rewrite requiring an overlay, and conflicting byte
destinations. The separate disposable execution overlay admits only identical
bytes or the separately verified exact SDK manifest rewrite; unresolved
destinations abort execution rather than choosing a winner.
It also records the actual attribution text
readback, Node and standalone entry digests, and the native debug probe binary
digest. Attribution texts, committed source blobs, isolated generated
static/public assets, the exact Node executable, complete admitted standalone
trace files, the SDK/dynamic recipe package files and the real native debug probe
binary are physically read back.

The readback now constructs one temporary fixed **development byte layout**:
resources/server for the verified standalone/static/public bytes,
resources/node/node for the separately pinned verified Node binary, and
development-only/native-probe/pi-agent-desktop for the exact earlier exercised
Tauri debug probe. The Tauri binary is deliberately made non-executable in this
layout (0600); it is evidence, not an independent product release executable.
Only the Node binary receives owner-only execution (0700). The complete layout
must match the union of the verified artifacts exactly, including overlapping
asset digests, native/Node mode restrictions, source provenance and actual file
SHA-256, with a 50,000-file / 1.5 GiB total bound. The server is then launched
using the copy at its actual resources/node/node relative layout, and serves
both independently verified assets through the same fixed identity/update/HTTP
probe, using a separate private **disposable execution copy** of the admitted
layout. Every clone file is copied or copy-on-write reflinked (never hardlinked
to the source), and the clone must pass the same exact prelaunch inventory.
Before execution the copy receives the verified SDK/dynamic package artifact.
The overlay is completely planned before any writes: identical destination bytes
deduplicate; only the single verified original SDK package.json may be replaced
by its separately reproduced bundle rewrite; new ordinary package files are
copied owner-readable/non-executable; all other byte or file/directory conflicts
fail closed, with a safe path digest rather than an overwrite. The exact union
of original and added file paths, bytes, modes and hashes is recomputed before
launch. A fixed actual Node subprocess imports the packaged SDK bundle, jiti,
QuickJS-WASI JavaScript entry (and checks the actual WASM header), Koffi native
binding, and the Bedrock module with four local dependency resolutions. It
does not instantiate provider clients, execute WASM, invoke models or submit
prompts; fixed checks and clean process-group exit are required. Both actual
server and combined native/Next probes use this verified overlay copy.
The immutable source and downloaded runtime artifacts remain separate from it.
The probe is an admitted developmental union, not the final production prune
or installation payload. Next and dependency cache output may legitimately
appear during real workbench startup;
it is never allowed to alter the immutable candidate. After clean process exit,
the original admitted layout must pass the exact same byte/mode/file-set proof,
and every admitted overlay file must match its prelaunch byte/mode proof (the
allowed manifest rewrite is separately bound). New clone output is inventoried
and prohibited-content scanned independently, bounded to ordinary,
non-executable private server files (no additions in public/static assets,
no output outside the server, no hidden unsafe paths or links). The resulting
digest and counts explicitly mark all created output as **not admitted to
payload**. Missing/changed files or prohibited outputs fail the gate; diagnostic
logs include only fixed categories, counts and path hashes. Both trees are
deleted before reporting success. No giant combined artifact, real model, full
packaged application startup or installer is produced.

Actual bytes for the admitted SDK and dynamic closure recipe are now read back
separately and exercised in the verified disposable development overlay.
The actual production runtime pruning, packaged launcher and complete platform
runtime are not yet accepted. The full npm/platform native dependency runtime and
release-grade native binary/library inventories remain **receipt-only or
unavailable**. The
`independent-preassembly-gap-evidence` artifact therefore has
`payloadVerified: false`, `installerVerified: false`, lists exact missing
integrated-assets/dynamic/npm/native/launcher/scan/notice/brand/signing/installer
gates, and cannot be mistaken for a complete assembled desktop application.
Conflicting shared original bytes, missing receipt proofs or mixed source/run
fail the job.

This is a consistency contract for development evidence from the same CI run, not
an independently signed attestation, complete payload re-download or SBOM:
original attribution documents, exact partial web asset bytes, the complete
admitted standalone files, verified Node executable and previously exercised
Linux native debug probe bytes and all admitted SDK/dynamic package recipe bytes
are present in separate artifacts. The remaining platform runtime and release-grade
native inventories remain incomplete, not final combined app payload bytes. The candidate still has `licenseStatus: unverified` and
`releaseStatus: blocked`, regardless of successful evidence. A final approved
independent name/identifier, separate repository/feed and keys, complete
platform-specific assembled payload/installer license audit, independent signed
updates and actual installation/updater acceptance are separate release gates.
No stable updater assets, compatible release run, signing credentials or stable
publication workflows are used here.

#### Linux native V1/V2 synthetic proof in the same-run contract

The native-smoke producer runs the actual independently configured debug Tauri
shell on Linux under Xvfb + D-Bus, with explicit smoke-only
`independent-query-probe` and `independent-v2-probe` features. Its WebView must
complete the mismatched-identity retry and own-lock check before navigation,
validate the original V1 projection/query/command and separate bounded V2
synthetic command receipts, reject unsupported invocation/paths/scopes and
autostart, and exit cleanly with the owned process group and temporary state
removed. The V2 receipt is a separate token-bound synthetic test boundary, not a
live team writer or installed product capability. The original V1 receipt cap is
unchanged. Native evidence does not establish macOS, Windows, signing, updater or
installer support.

Only after **all** real smoke assertions and cleanup succeed does the harness
publish `independent-native-smoke-evidence.json` in isolated CI runner temp. It
contains the SHA-256 of the actual debug binary computed before cleanup, the clean
source commit/tree, same-run/attempt metadata and fixed committed harness, overlay,
Cargo manifests/locks and original V1/V2 fixture file digest records. It contains
no embedded executable, launch token, synthetic database, raw IPC payload, or private path.
The native-smoke job uploads this JSON plus a separate actual native debug binary
artifact only on success and requires both. The binary is captured after both
real positive and opt-out WebViews run, before the owned temp directory is
removed; it must match its prelaunch hash, have the exact Linux x64 ELF format,
and be copied byte-for-byte from the smoke-owned path. The manifest binds
commit/tree, run/attempt, dev identifier, probe features, byte size and SHA-256
(512 MiB maximum, seven-day retention) to the final receipt. The independent
readback rehashes the actual bytes and includes them as non-executable probe
evidence in the partial development layout above. The assembled binary remains
non-executable. The byte-identical disposable execution copy supplies a separately
copied, rehashed private executable which is launched only
in Linux CI under an isolated Xvfb/D-Bus session, using the same already verified
Node and standalone/static/public bytes. This extra combined gate requires a fresh
private HOME, exact fixed loopback port and child instance identity, compiled
independent-dev identifier, query feature and distinct synthetic opt-in. It
observes real production Next assets, the native desktop marker, sidebar,
composer and one preseeded synthetic transcript; it checks the actual local
session list and independent update denial, then uses the native quit command.
The native observer emits only a bounded fixed set of scope-gated diagnostic
checkpoints (bridge, native marker, real assets, visible synthetic row,
selection, composer, two history entries and read-only/update guards). They
do not authorize or substitute for the strict success receipt and are denied
without the explicit synthetic opt-in. If UI acceptance fails, only then does
the harness query the known synthetic list/detail/update endpoints to emit
sanitized HTTP status and fixed fixture-match booleans; it never reports
response bodies, token, arbitrary error messages or local paths. No extra
requests warm the successful application's normal startup before acceptance.
No prompts are submitted, no real account or credential is loaded, and the
isolated server uses the existing strict loopback socket guard. The receipt
requires owned native lock release, clean process-group exit, server port release,
temporary-state deletion and unchanged assembled bytes. Both earlier native
smoke WebViews assert this extra observer is refused without opt-in. This tests
a real **debug native shell connected to an externally started standalone
server**, not the packaged server launcher, candidate production binary, signed
installer, platform license clearance or user-data migration. The combined
gate remains CI-dependent until that run has actually succeeded.
The candidate evidence readback depends on the native-smoke job,
downloads these exact same-run independent artifacts, and rejects a missing/foreign
source or run, non-Linux platform, different architecture, inactive/absent V2
proof, mismatched fixed input hashes, or any claim of a packaged/signed payload.
Successful source receipts still mean development evidence only; the final brand,
release identity, independent signing/feed and actual multi-platform installers
remain blocked and unverified. The compatible release workflow remains separate.

#### Actual independent native no-probe development binary

After the original Linux probe binary has been captured as immutable evidence,
the native smoke job reuses its locked and already fetched Cargo dependencies
to compile a second actual development shell **without default or probe
features**. The separate `tauri.independent.nonprobe.conf.json` preserves the
temporary independent identity, no updater, no bundle and only window controls,
independent desktop dialog and read-only team validation capabilities. Cargo
metadata verifies the resolved graph has no experimental team-store; the real
compiler artifact must identify the exact root binary with an empty feature list
and no team-store compilation artifact. The earlier debug probe binary is never
used as the second binary. Linux x64 ELF evidence checks the standard interpreter,
direct needed library names including GTK and WebKit, and rejects embedded
RPATH/RUNPATH. `readelf` only inspects bytes; it does not execute the artifact or
establish transitive library distribution/licensing.

The independently compiled binary then launches a real WebView on a fresh
isolated local fixture with all probe opt-in markers deliberately requested.
Each of the ten probe/packaged-receipt commands must be rejected by the actual native ACL,
not return a synthetic success or merely fail a request parse. The ordinary
desktop token and quit command remain usable, and the authenticated fixed
receipt is accepted only while the app owns its independent instance lock.
Clean exit, lock relinquishment and process/temporary-state cleanup are required.
The actual bytes are retained separately only on success, rehashed in the
same-run candidate readback, and bound to the exact source tree, config digest,
Cargo graph digest, direct linkage and native receipt. This no-probe binary is
**not** yet used by the combined Next workbench/packaged server launcher, has no
approved product identity/feed/signing, and is not a release-grade installer
or evidence of Windows/macOS support. No real accounts, credentials, providers,
model calls or signing material are admitted.

#### Verified development directory and relocated no-probe shell

The same candidate readback now rehearses a **private distribution-shaped
development directory**, not a Tauri package or installer. Instead of copying
another large server tree it temporarily transfers the exact admitted disposable
overlay `resources/` directory into an owned sibling directory (same inode),
then copies only the separately compiled/read-back no-probe native binary to
`bin/pi-agent-independent-dev`. The original debug probe binary stays outside
the directory; there is no updater, signed installer or public product identity.
The private manifest records the exact clean tree, run, original overlay digest,
actual no-probe artifact digest, every relative admitted file, byte size,
SHA-256 and mode. The exact file set and full resource content scan must pass;
the native ELF's separate direct-linkage/source/ACL proof is retained. There
is no claim of a complete transitive native library or installer secret scan.

The relocated actual no-probe shell is run from that development directory
against its fixed isolated local WebView ACL fixture and must deny all debug
commands, verify its own lock and cleanly exit. The package resource bytes,
manifest and no-probe artifact are rehashed after the run; the original
verified resource directory is transferred back into its private execution
clone without copy, the temporary package is removed, and the actual
SDK/module/Next/debug-WebView combined gates continue on exactly those resource
bytes. Missing/extra/changed files, redirected paths, unknown package custody,
a mutated artifact or failed relocated native proof aborts acceptance. Only the
development directory receipt and digests are retained; no development package
is installed, distributed or published.

The independent native dev entry still explicitly blocks the stable
`custom-protocol` packaged launcher. A real independently branded installation
therefore still requires the owner-approved product/app/package/binary identifiers
and repository/update feed, separately approved independent signing keys/public
verification identity, an independent native packaged-server resource launcher
and profile/collision isolation, full platform payload pruning plus npm/SDK/
native library inventory, complete distributable notices/license review, actual
platform-specific packaging/signing (and notarization where required), and
coexistence/install/upgrade/rollback/updater acceptance. This Linux x64
development boundary does not approve those changes or unblock packaging.

#### App-owned packaged launcher rehearsal (Linux x64 only)

The stable `custom-protocol` launcher is deliberately **not** reused: it has
ordinary compatible-profile port selection, system Node fallback and login-shell
environment forwarding. The existing independent custom-protocol build/run
refusal and public `package` refusal remain intact. A separate opt-in feature,
`independent-packaged-launch-rehearsal`, instead enables the app-owned
`independent-launcher` Rust crate. It must compile with zero probe features,
no default/custom-protocol feature, the exact
`tauri.independent.packaged-rehearsal.conf.json` (bundle/updater disabled),
Linux x64 and the explicit rehearsal build marker. The native app still
requires its isolated independent identity, no stable update capability.

At runtime it accepts only its own exact temporary development layout:
`/tmp/pi-independent-packaged-launch-<nonce>/development-package/bin/pi-agent-independent-dev`,
with an adjacent private `.pi-agent-independent-development` profile. The
separate explicit runtime marker plus trusted manifest digest are mandatory.
The manifest has scope `independent-packaged-launch-rehearsal`, blocked release
flags, exact identifier and bounded inventory of every relative file, size,
mode and SHA-256. The launcher verifies the complete actual set, ordinary owner
files, no symlinks/hardlinks, and the fixed ELF Node, server.js and committed
loopback network guard before spawning. It never reads or forwards unrelated
provider or stable credentials. The child uses only the verified Node and fixed
resource paths, a cleared environment, private profile and fixed loopback
30142; occupied ports, wrong HTTP identity, premature exit and startup timeout
fail closed rather than selecting a stable port or another executable.
The native app manages this actual app-owned child, with Linux process group,
parent-death signal, bounded synchronous termination and reaping. Unexpected
server exit does not restart into another edition.

The scoped host test runs a real explicitly supplied digest-pinned Node binary
against a synthetic local server, verifies isolated environment, authenticated
instance readiness, path/digest/link/file-set rejection, occupied port, wrong
identity, early exit and actual reap/port release. It does not execute real
models or build a Tauri installer. CI should run it using the existing pinned
Node 22.19.0 runner and locked Rust toolchain:

```sh
cargo fetch --manifest-path src-tauri/crates/independent-launcher/Cargo.toml --locked
export PI_INDEPENDENT_LAUNCHER_TEST_NODE="$(node -p 'process.execPath')"
export PI_INDEPENDENT_LAUNCHER_TEST_NODE_SHA256="$(sha256sum "$PI_INDEPENDENT_LAUNCHER_TEST_NODE" | cut -d' ' -f1)"
cargo test --manifest-path src-tauri/crates/independent-launcher/Cargo.toml --offline --locked -- --nocapture
cargo fmt --manifest-path src-tauri/crates/independent-launcher/Cargo.toml -- --check
```

The subsequent native development rehearsal build (not a bundle) must use
the same isolated Cargo toolchain/dependency cache and explicit config:

```sh
PI_AGENT_INDEPENDENT_DEV=1 PI_INDEPENDENT_PACKAGED_LAUNCH_REHEARSAL_BUILD=1 \
TAURI_CONFIG="$(node -p 'JSON.stringify(require("./src-tauri/tauri.independent.packaged-rehearsal.conf.json"))')" \
cargo build --manifest-path src-tauri/Cargo.toml --no-default-features --features independent-packaged-launch-rehearsal --offline --locked
```

Actual native compilation and true Next workbench package rehearsal remain a
separate CI acceptance: use this distinct binary, the exact verified resource
bytes and committed loopback guard in the fixed owned temporary directory,
construct and independently verify the launch manifest, then verify real app-owned
server startup, native WebView and clean exit. A locally passing host fixture is
not evidence that the Tauri shell or final installer has run. Public installer,
brand, feed, signing, platform distribution and install/upgrade/rollback gates
remain blocked.

#### Source publication review and platform-specific negative acceptance

`node scripts/independent-release-review.mjs` is a source-only, machine-readable
preflight. It records the exact committed notice/source hashes and the publication
review gates; it remains explicitly `openSourcePublicationStatus: blocked`,
`licenseStatus: unverified`, and `releaseStatus: blocked` even if owner-supplied
public identity configuration is structurally valid. It does not resolve licenses
or determine ownership, modify brand/source credits, access keys, open a new
repository or authorize publication. The required source review includes retaining
original upstream copyright/history, confirming adapted and vendored provenance
(including Opensky, Kero, Markdown/font/icon sources, the owned team engine and
optional skill assets), reviewing third-party direct/transitive license obligations,
and checking actual platform-distributed npm/Node/SDK/WASM/native payload terms.
An explicit authorized source-publication/credential review remains required before
making any repository public; no unrelated personal history or data is accessed by
this preflight. Brand/name/repository/independent signing decisions remain pending
owner approval. Source notice hashes are evidence, not legal approval.

Platform gates are separate from the verified Linux x64 candidate receipts:

- Linux x64: current smoke-only native V2 may be tested by exact-candidate CI;
  final assembled runtime, licensing, install/coexistence and signed update remain
  unverified. Linux ARM64 requires a real ARM64 native runtime acceptance, not an
  x64 result or cross-compile substituted for launch.
- macOS ARM64 and x64: the source has a Unix V2 branch, **not** verified native
  macOS operation. Require matching physical/platform runner architectures,
  actual WebView/runtime probes, helper and bundle/notice identity, signed and
  notarized install/coexistence and independent updater tests.
- Windows x64: native V2 is **unsupported**, with no path-based fallback. The new
  independent `windows-v2-refusal` Rust CI job runs on an actual Windows runner,
  fetches locked store dependencies and invokes the exact non-Unix unit test
  `native_probe::v2_probe_tests::unsupported_platform_has_no_v2_store_fallback`.
  A zero-test Cargo invocation or failure cannot produce a positive receipt; the
  script requires exactly one actual successful test and a clean exact source
  anchor. It uploads JSON only with `nativeV2Supported: false`,
  `desktopVerified: false`, `pathFallback: false`. The separate Ubuntu
  `windows-v2-refusal-readback` job downloads only this domain workflow's
  actual producer-attempt artifact, checks its SHA-256 against the Windows job
  output, verifies exact source commit/tree, Windows x64 scope, one executed and
  passed test (zero failing/ignored/measured), and every fixed source input
  against the clean checkout (exact bytes or deterministic Windows CRLF).
  Rerun readback can use an earlier successful producer attempt only when
  explicitly bound to that attempt's digest in the same domain run. The
  verified JSON is a distinct **negative** development proof. To compare with
  the separate Linux candidate-evidence workflow, match exact commit/tree and
  verify the Windows producer/readback run metadata; the Linux run ID is not
  expected to equal the domain run ID. It cannot upgrade Linux proof or stand
  in for a Windows desktop/installer result. A passing Windows Rust negative
  test does not prove a Tauri desktop launch, Windows installer, or support for
  the independent V2 capability. A future Windows desktop must deny unsupported
  V2 without degraded safety; real secure non-Unix storage and platform tests
  are prerequisites if support is later authorized. Legacy/compatible Windows
  functionality and release remain separate, untouched by this gate.
  A separate opt-in `windows-owned-fixture` job exercises only a generated
  local-NTFS directory with file identity, hardlink, leaf reparse, fresh creation,
  cross-process lease, crash release and cleanup. Its exact ignored integration
  test must actually execute and emit the completion marker; privilege, NTFS or
  opt-in failures remain red. This test-only receipt never enables V2 or verifies
  production storage, desktop launch, installation or release.

Exact-candidate development receipts do not authorize distribution on any platform;
no compatible platform build, runner or signing evidence is used to mark review
complete. The source-review report's success means only its committed review inputs
were present. It does not certify an open-source or installer release.

#### Host-verified native capability preflight (Linux smoke only)

The independent Tauri command `preflight_independent_team_v2_probe` accepts only
`{requestId}` (1–64 ASCII alphanumerics, `_` or `-`). A valid allowed request returns
an exact correlated `status: verified` envelope with the host capability: schema 1,
kind `native-independent-v2-rehearsal-capability`, edition `independent-dev`, exact
root `http://127.0.0.1:30142/`, probe feature and opt-in flags, isolated-runner proof,
and two stable process-lifetime independent random opaque 64-hex labels. These are
not the server launch instance/token, credentials or an execution grant. No native
path or other user/host secret is returned. Denied valid IDs echo only `status:
unsupported` and that request ID; malformed IDs get `invalid_request_id` without
raw echo. The host preflight rechecks the **same** V2 probe gate: independent build
and app identifier, disabled custom protocol, main WebView, exact origin/root with
no path/query/fragment/userinfo changes, verified runtime/launch identity and
isolated temp root, query and V2 feature and both explicit runtime opt-ins. This
preflight is deliberately Linux-only; no production or other platform capability
is implied. The actual V2 command independently rechecks its own host gate and
retains the existing fixed synthetic request contract; the capability labels
cannot authorize another command or turn this into a live writer.

The real native smoke must now verify a separate token-bound capability receipt
before the original *unchanged* V1/V2 receipts: correlation, stable opaque labels,
invalid request rejection, denial after real WebView same-origin path/query/hash
scope changes, and restored-root identity. A second actual process of the very
same built binary is launched with a fresh synthetic launch identity and no V2
runtime opt-in: both capability preflight and actual V2 command must return
unsupported even at the valid root. Both launches must have clean native process
group exit and released instance locks; all synthetic state is removed before
emitting the native CI receipt. The fourth same-run candidate artifact now requires
this verified capability boundary in addition to V1/V2 native evidence. These
are development-only tests, not an installer or live team scheduler. The
compatible desktop ACL/config, ordinary launcher and signed publisher are unchanged.

The first real Windows refusal gate ran on Windows but returned a nonzero generic
wrapper failure; the previous log did not establish the inner cause or prove V2
refusal. Subsequent runs record only bounded structured compiler error codes and
source basenames/line numbers, test counters and phase (no raw compiler output,
private absolute paths or credentials). The exact one-test requirement remains
unchanged. Windows V2 remains unsupported and cannot be marked tested until the
actual negative test succeeds.

### Dedicated packaged launcher, actual Linux development workbench rehearsal

The dedicated native build job now stages the actual compiler-reported
`independent-packaged-launch-rehearsal` binary (no default features, no
team-store, no custom protocol) plus a source/run/config/feature/linkage/hash
manifest with `node scripts/independent-packaged-native.mjs stage`. The
candidate job independently reads the artifact bytes, refuses either earlier
probe/nonprobe digest, and assembles a separate private directory from the
already admitted SDK/standalone/static/Node file rows and committed loopback
guard. The launcher itself rechecks the exact manifest and owns the bundled
Node child. The verified real production Next WebView selects the fixed
synthetic session and observes its actual sidebar, composer, two history
entries and independently denied stable update API. The original R31
document-title receipt did not arrive in actual CI: the real workbench title
MutationObserver restores the desired session title whenever the DOM head
changes, which can coalesce the WebKit native title event. The production
title behavior remains unchanged. A separate feature/config-bound
receipt-only capability admits only the exact fixed synthetic read-only
payload on the selected loopback URL with owned instance lock; one
receipt is issued, then normal quit executes. Fixed bounded diagnostics
are available only in the same scoped window and never substitute for
a successful receipt. Normal, stable and nonprobe configurations do not
grant this capability, and actual nonprobe denial covers both commands.
The new actual packaged WebView gate must pass CI before claiming it works.

The caller never starts a substitute server: it verifies the Native-owned
child's direct parent, distinct process group, executable and cwd, exact
instance response, clean native exit, child reap, lock release and free port.
Every admitted package byte remains unchanged and any generated runtime
output is separately bounded and scanned, discarded rather than incorporated.
The existing external no-probe relocation, SDK import, and debug workbench
gates still run. The temporary launch directory must be removed. Actual
native compilation, artifact transport and WebView evidence are required in
CI; passing isolated local manifest/contract tests is not native launch proof.
This remains a Linux x64 development rehearsal, not a signed installed
application, cross-platform launcher, approved independent brand, or open
release/update channel. The public package gate stays blocked.

### Protected private directory materialization and removal

The independent launcher crate now owns a concrete **private Linux
development materializer**, not a system installer. The source must be an
ordinary owned mode-0700 directory
`/tmp/pi-independent-packaged-install-source-<nonce>/development-package`
with the existing exact development manifest/digest. The only destination is
`/tmp/pi-independent-packaged-launch-<nonce>/development-package`, the
already-supported launcher layout. No caller-selected system paths, stable
profile, identity or feed are involved.

The materializer rejects occupied targets, invalid/different manifests,
unadmitted files, symlink/hardlink redirection, non-portable destination
names (including Win32 device names, ADS syntax and case-colliding ancestors)
and unsafe profile paths. It stages the actual ordinary file bytes and
preserved modes with exclusive/no-follow writes, rehashes both source and
stage, and promotes with Linux `renameat2(RENAME_NOREPLACE)`. Only after
validating source bytes does it create missing private independent profile
directories; it never overwrites existing profile data. A fixed ordinary
lease inode shared by launcher admission/owned child and exclusive
materialize/remove prevents modifying a running package. The lock is never
deleted/replaced to simulate release. Removal refuses any changed byte or
additional runtime file and any native instance lock. It atomically moves
only the exact package into its own quarantine, reverifies its contents and
removes it, retaining the profile. A failed restoration preserves retired
bytes rather than silently discarding them.

The actual pinned Node fixture now installs the source package, runs the
app-owned Node launcher from the materialized bytes, refuses removal during
the active launch lease, checks clean child reap, refuses removal with an
extra file, removes the exact package and reinstalls while preserving the
synthetic profile. The existing launcher CI command must require the additional
exact marker:

```
independent-development-install-v1: exact portable source and atomic no-replace materialization, shared launch lease, byte-scoped removal, preserved profile and reinstall verified
```

The portable naming checks are not proof of complete Windows/macOS semantics
(Unicode normalization, ACLs/reparse points, native locks/atomic filesystem
operations and installation/coexistence remain platform-specific). Runtime
cache placement must be finalized before uninstalling a real production
installation; unknown outputs remain blocked in this rehearsal. This code
does not produce or run a signed installer, add a public product identity,
enable automatic updates, modify stable packaging, or access real user state.

### Materializer integrated with the actual assembled workbench candidate

The real same-run packaged launcher artifact now also supplies its own
feature-only `--independent-development-install-rehearsal install|remove`
entry point, before Tauri window/server startup. It must execute from the
exact verified private **source** package location with the explicit
`PI_INDEPENDENT_DEVELOPMENT_INSTALL_REHEARSAL=1` marker, independent
development identity and trusted manifest hash. The destination is the
same-nonce private launcher root derived by Rust from the current executable;
there are **no arbitrary source/destination paths or extra options**. Stable
and other non-feature binaries refuse this explicit operation instead of
starting their normal desktop. Ordinary startup is unchanged. The native
materializer returns only a fixed bounded receipt, not paths, provider
configuration or raw error output.

The Linux candidate copies only the same-run admitted Node/Next/SDK/static
bytes, exact verified native launcher and committed loopback guard into
its separate private source. It verifies source bytes and executable/manifest
again before calling the actual native CLI with no inherited credentials or
home. The explicit opt-out, an additional destination argument, and an
occupied target are genuine refusals. It materializes the target, verifies
every admitted byte/mode (including non-aliasing of executables), seeds one
fixed synthetic transcript in the separate independent profile, exactly
removes and reinstalls the package while verifying that transcript remains
byte-identical, and starts the **reinstalled** native shell with its own
verified Node/Next child. The ordinary independent workbench, receipt-only
IPC and clean lifecycle remain required.

After launch, the existing byte audit still rejects changed admitted files
and scans bounded generated runtime output. If no additional output exists,
actual exact native removal must succeed and the profile remain unchanged.
If runtime output exists, actual native removal must refuse the unadmitted
file set and a second audit must confirm the refusal changed nothing. The
harness does not delete output to manufacture a successful uninstall. Only
its two explicitly owned temporary CI roots are subsequently discarded;
this scratch cleanup is not an installer/uninstaller. The preassembly
receipt binds the private materialization to the exact source/native/manifest
and independently checked committed guard bytes, file/byte counts, profile
proof and observed output/removal disposition. It remains a Linux x64
private **development** rehearsal, neither a production system installation
nor a signed/public distribution. Final platform-specific runtime mutable
storage, native install paths/permissions, brand, signed installer,
coexistence and update/rollback gates remain blocked.

The dedicated compiler invocation alone optimizes the unchanged SHA-256
dependency in its debug profile, avoiding repeated debug-only hashing costs;
stable build and release configurations are untouched. Actual dedicated
native compilation, same-run materialization and WebView end-to-end CI
evidence are still required; the standalone Rust tests exercise the private
filesystem materializer, fixed CLI request admission and actual pinned Node
process, not the complete Tauri invocation.

#### Exact private Linux replacement and rollback rehearsal

The existing private materializer has an additional Rust-only byte-replacement
operation, unavailable through its native CLI, updater or normal application.
It requires the same owned synthetic source/target roots and exclusive launch
lease, no native instance lock, an exact installed manifest digest and a
different exact admitted source digest. It copies and verifies the new package
into an owned sibling stage, synchronizes the copied files/directories, and
uses Linux `renameat2(RENAME_EXCHANGE)` to exchange two complete directory
names atomically. The installed name is never absent; an unsupported exchange
refuses instead of falling back to remove-then-install.

After exchange, both directory identities and manifests plus the original
source are independently verified before the old tree is retired. On a
post-exchange verification failure, the two pinned directory identities are
exchanged back if still intact; otherwise both names are retained for explicit
recovery. A failure to retire the exact old tree is reported separately, never
reported as a clean upgrade. No unknown runtime output is removed. The
separate synthetic profile is not rewritten.

The mandatory existing Rust launcher fixture now uses two different real
package trees containing the same actual pinned Node runtime and differing
synthetic server bytes. It exercises old-to-new replacement, exact original
source rollback, stale/foreign digest and file refusals, both live parent and
child-held lease refusals, admission by the current digest only, and unchanged
profile identity/content. This proves private Linux directory replacement, not
production crash recovery, signed version ordering, an operating-system
installer or updater. Windows/macOS upgrades, signed release identity,
coexistence and updater acceptance remain unverified.

#### Materializer preservation versus expected selected-session runtime metadata

R33's actual same-run native materializer successfully installed, refused
occupancy, exactly removed, retained the synthetic transcript and reinstalled
before the workbench launched. The remaining post-launch byte check failed:
the real selected-session page automatically maintains its idle event stream,
whose server handler starts the runtime. The pinned SDK's
`createAgentSession` restores a missing `thinking_level_change` setting for
an existing session (the fixed synthetic transcript has no such record).
An isolated actual SDK regression test now reproduces **exactly one** such
append, with a fresh home, no model prompt and a non-loopback socket guard.

The installer's preservation proof remains byte-exact. Before native launch,
both the transcript and a separate immutable synthetic profile sentinel must
survive the actual remove/reinstall unchanged. At native shutdown, the
sentinel must still be exact, and the transcript may be unchanged or may
contain only the SDK's single bounded `off` thinking-level metadata record
appended to the original byte prefix, with exact parent, generated-ID shape,
timestamp, fields, newline and original mode. A message/model/usage append,
changed original byte, extra record or permission change fails. After the
actual final materializer removal/refusal, the **post-launch** transcript
bytes/mode and sentinel are again compared exactly. Source/package byte
audit and unknown-runtime-output refusal remain unchanged. This distinguishes
an observed SDK state initialization from any unauthorized installer write;
the new full native candidate must still pass CI.

### PIXH public packaging projection (brand selected, public build still denied)

The approved public draft is **PIXH**, app identifier
`com.ojbkxc.pixh`, package/binary `pixh`, planned repository
`ojbkxc/PIXH`, and tag prefix `pixh-v`. The currently exercised
development app identifier and scratch profile remain unchanged. The current
compatible publisher remains unchanged. Neither the final version, public
key provenance nor an actual separate repository/feed is verified yet.

A reserved-identity check shared by `build.rs` and native startup now refuses
any public PIXH identifier, product name or main binary override (including
case variants and Tauri's alternate field aliases), even if the remaining
config points at the compatible edition. It checks the actual base, known
platform config files and supplied Tauri overlay before invoking the builder;
the native context is independently refused before either existing launch
path. Thus a name-only overlay cannot accidentally produce a stable-runtime
PIXH app. The existing development/custom-protocol hard refusal remains.

Run the read-only public packaging preflight after locked npm installation:

```sh
node scripts/pixh-packaging-preflight.mjs
# Optional explicit public-material input only (no secrets):
node scripts/pixh-packaging-preflight.mjs --stdin < public-plan.json
```

This projects **inactive** configuration in memory and validates it against
the actual lock-pinned Tauri CLI schema (and locked Ajv validator), using
the current compatible platform config, launcher, stager, installer hook,
helper plist and existing target matrix as checked source anchors. It covers
Windows x64 NSIS, Linux x64 DEB, macOS ARM64 and macOS Intel app/DMG. The
product and main binary identities project the exact future installed names.
Distinct source resource staging maps to the intended app-owned server,
Node/npm and component manifest destinations; the projected macOS
background helper shares the new PIXH parent ID (the current compatible
helper deliberately shares its own parent ID for TCC).

The preflight never writes a Tauri config, stages files, runs a build,
signs, creates a repository or publishes. Its schema-only `0.0.0`
placeholder is expressly rejected as a chosen public release version.
Every projection has bundling and updater artifacts disabled, no signing
identity, no actual update endpoint/key, no stable installer hook or
build commands, no selected brand icon or frontend assets, and one
explicit inline **zero-authority** capability. This is intentional: the
actual Tauri schema states that an empty capability list otherwise grants
all capability files. The projection rejects schema-valid modifications
as well as schema errors by recomputing the complete inactive config.
Public identity/feed inputs must match the approved PIXH draft exactly;
structural public-key validation does not read signing private keys or prove
ownership. The output is status codes, target/layout facts and config/schema
hashes, not usable config files or supplied keys, and release remains blocked
even if public input becomes complete. Missing version/public keys returns
a nonzero exit while still reporting validated inactive schema projections.

The dedicated future signing namespace is explicitly distinct
(`PIXH_RELEASE_UPDATER_PUBLIC_KEY`, `PIXH_RELEASE_SIGNING_PRIVATE_KEY`,
`PIXH_RELEASE_SIGNING_PRIVATE_KEY_PASSWORD`); it is not configured or used.
Actual production launcher/storage/port/locks without stable fallback,
the independent platform resource stager and mutable cache placement,
brand assets, source/notice and native closure audit, real installers,
coexistence/upgrade/rollback and independently signed feed publication
remain mandatory gates. Only an explicit authorized public release
implementation can remove the public identity refusal.

### Actual private PIXH resource-staging rehearsal

The target-resource map is now a pure shared source
(`scripts/pixh-resource-layout.mjs`). The locked Tauri JSON-schema
preflight validates that same map for each inactive platform projection.
The existing independent candidate readback also binds the map's SHA-256,
without installing Node dependencies a second time or mistaking a
schema check for actual resource bytes.

Before the app-owned development materializer/workbench rehearsal,
the same-run accepted physical SDK/Next/static/Node overlay and separately
verified pinned Node/npm distribution
is copied into a newly owned mode-0700 scratch
`linux-x64/resources/pixh-candidate/{server,node,notices}` layout.
The separate verified original attribution manifest/text byte artifact
is copied into the projected notices destinations. Every ordinary file
has its original byte length/digest, recorded source mode and
non-executable stage mode 0600 verified; source/stage files must be
separate inodes, directories private and owned, no redirect or alias,
no unexpected paths. The stage's exact inventory and mapped destination
set are independently read back, including the actual pinned Linux Node
bytes. Runtime resources are scanned; the original attribution bytes
and immutable assembled inputs are reverified before removing the
exact owned scratch directory. The preassembly receipt records the
actual rows/digest, counts, source/run/layout relationships, ownership
and cleanup results. Its relationship gate checks known trace/SDK/Node
and attribution rows against the actual admitted input facts. While that
owned stage is alive, the physical mapped runtime files, exact npm tree
and verified original attribution manifest/text files are consumed
by the existing dedicated Rust private materializer; the independent
development app-owned Node/Next launch and real WebView receipt now use
those exact bytes rather than copying the original overlay in parallel.
The stage remains non-executable; only the separate materializer source
runtime copies receive their admitted original modes. Notices stay 0600. The live stage handle is
required (a cloned/expired receipt is insufficient), and the complete
stage is rehashed at the materialization boundaries and after launch.
The preassembly verifier independently reconstructs the exact native
materializer manifest from staged runtime and attribution rows, the separately verified
development native binary and committed network guard. It checks the
actual manifest digest/length and stage inventory binding. The native launcher independently parses the original attribution manifest
and requires its exact SHA-named text closure, bounded bytes and mode 0600;
no extra/unreferenced text or public component metadata is admitted. Together
with the existing real private install/reinstall and post-launch audit, this
proves retained original attribution bytes, not legal completeness. Public identity remains
inactive; no second native launch or independent public package is created.

PIXH's public version remains unset. The exact committed compatible
component-versions bytes are retained only as separate rehearsal source
evidence, deliberately **not** a public
`resources/pixh-candidate/component-versions.json`. The actual
committed compatible helper Info.plist is parsed using Python's
standard-library plist parser in isolated mode, transformed into an
actual separate plist-only file under
`macos-metadata-only/resources/pixh-candidate/PIXH Server.app/Contents/Info.plist`,
and parsed again from staged bytes. Its identifier is the PIXH parent ID,
its executable field is `node`, it is background-only, and its
schema-rehearsal version is the reserved placeholder 0.0.0. The macOS
helper has **no executable or npm tree**; no Linux binary has been
relabeled as a macOS or Windows binary. The preassembly verifier
independently regenerates the helper metadata from the exact committed
template and verifies its digest.

This is physical Linux x64 staging of previously proven **development**
resource bytes, not a public PIXH compiled runtime or installer.
No product-native binary, release-grade cross-platform npm policy, public component version,
brand assets, Windows/macOS payload, complete legal/native closure,
signature, updater or active bundle is claimed. The public identity
guard remains mandatory. The candidate uses Python3 only for this
bounded plist metadata transformation/verify step; no package
installation, actual macOS tools, or network activity are needed.

### Actual pinned npm runtime artifact and offline CLI proof

The compatible launcher expects bundled npm beside the Node executable;
the independent runtime input rehearsal previously audited npm metadata
without transporting its files. The exact setup-node 22.19.0 runtime
producer now stages the physical `lib/node_modules/npm` distribution
under `resources/node/node_modules/npm` as a separate CI artifact.
No source checkout/user npm configuration, symlink, hardlink, redirected
path or nonordinary file is admitted. Only an existing **empty** official
distribution-root `.npmrc` may be omitted; a non-empty one fails closed.
The actual per-file SHA-256/length inventory is bound to exact source/run,
Node/npm version, and original audited package/notice byte identities.
The output tree is non-executable, and the existing payload scanner
must accept it. This is not an npm install or a public dependency fetch.

The same-run candidate runner independently repeats the trusted pinned
distribution inventory and package/notice audit, compares all artifact
bytes and manifest relationships, and issues a live verification handle.
The physical PIXH resource stage admits precisely these npm rows, with
their own artifact manifest/inventory hashes, and the existing actual
Rust private materializer installs/removes/reinstalls them beside its
verified Node binary. No additional npm tree is copied or probed by the
candidate; the actual installed copy is exercised once before real native
WebView launch. Rust admission requires exact npm package/CLI paths,
non-executable mode 0600, bounded ordinary files and npm package identity;
it refuses missing CLI, executable-mode or wrong package identity even
when an altered outer manifest is rehashed. Only the exact installed
verified Node executable may invoke the two installed CLI entrypoints with
`--version`, empty isolated HOME/config, offline/no-scripts flags,
network-denying test preload and bounded process execution; no arbitrary
npm command or installation is allowed. Actual npm and npx version output
must match the distribution package manifest. Installed, transported and
trusted source byte inventories must remain unchanged, and the separately
owned probe configuration scratch is removed before success. The preassembly gate checks the exact
artifact binding and same-source attribution metadata; missing, mutated,
mixed-run or falsely installed receipts are rejected.

The preassembly verifier reconstructs the exact native materializer
manifest including all npm filenames, lengths and hashes at 0600, and
binds the installed version proof to its exact manifest digest, npm
artifact and Node digest. This development gate proves real private native
materialization and fixed offline CLI execution only after its actual CI
passes. It is not package installation through npm, complete public license
compliance, or release-grade cross-platform executable/permission policy. The
experimental owned SDK artifact retains its own external pinned
dependencies and is not admitted by this distribution proof. Public
PIXH version, dedicated signing/feed/repository, final native and
other-platform artifacts and signed coexistence/update verification
remain separate release gates.

### Actual private Debian archive extraction and native materialization

The same-run Linux candidate now uses the real distribution-provided
`dpkg-deb` backend to build an actual private amd64 Debian-format archive
from the already admitted native development binary, Node/npm, Next/SDK,
network guard, and original attribution resource bytes. This is not
Tauri's public bundled product nor a system package installation. The
archive metadata has distinct package name `pixh-development-rehearsal`,
private reserved version `0.0.0~private.rehearsal`, and exact data-member
root `/opt/pixh-development-rehearsal/development-package`. No system
path is created. No maintainer scripts, service, update feed, public app
identity or public version are activated.

The verified materializer source directory is moved into a newly owned
private archive-build root, not copied again. The bounded actual archive
member list must exactly match its admitted file/ancestor set, byte
lengths, root/root ownership and modes before any extraction. Special
files, links, aliases, unexpected paths or modes fail closed. The actual
control archive must extract to exactly the committed-in-code control
bytes with no script hooks. Data extraction uses only
`dpkg-deb --extract` in a private temporary directory, not
`dpkg -i`. The entire extracted payload and manifest are rehashed and
must match independently verified source bytes and exact permissions.
The extracted source is promoted into the existing isolated Rust
materializer's fixed source directory; a refused extraction or promotion
restores the exact original source inode before cleanup.

The one existing real Rust private install, occupancy refusal, exact
remove, profile retention, reinstall, installed npm version proof and
native/Next WebView launch therefore consume the exact extracted archive
bytes. The private archive itself has a real SHA-256/length; the candidate
receipt binds its member and control inventory to the actual materializer
manifest, installed bytes and existing launch/cleanup evidence. The
temporary archive is removed, not published or uploaded as a product
installer. This development-only result still requires actual matching CI
execution; it does not establish system package registration, a
release-grade Tauri executable, public signature, updater, or
cross-platform installation/coexistence. The independently approved public
brand/version/signing/repository/feed and final legal/native/platform
release gates remain blocked.

### Actual private Tauri-generated Debian development bundle

The existing private Debian extraction is now also the exact input to the
real pinned Tauri CLI 2.12.1 **bundle-only** operation. It uses a newly
owned scratch project, never the stable repository config/build output.
The CI-only tool install is a minimal exact projection of the committed
npm lock: the CLI and its Linux x64 glibc module as direct pinned
dependencies, with original registry integrity metadata retained and
other optional platform modules omitted. The install uses
`npm ci --ignore-scripts --omit=optional --no-audit --no-fund`, distinct
private empty user/global config files, no credentials, and independently
read-back tool identity and file inventory. The local test uses the
existing locked tool install, not an extra dependency download.

The scratch Cargo project has a source that unconditionally fails
compilation; the already verified exact native development binary is
supplied at its compiler output path. Tauri is invoked only as
`bundle --debug --bundles deb --no-sign --no-binary-patching --ci`
with offline Cargo metadata and the isolated development identifier.
The package is named `pixh-development-bundle-rehearsal` with the reserved
private schema version 0.0.0, not an approved public version. No updater
artifact or feed exists. Actual Tauri adds a fixed neutral development
icon and desktop entry; neither is registered on the host. The
Tauri-generated control archive contains exactly control and md5sums,
no scripts, and fixed development metadata/dependency declarations.

The actual Debian archive member list is verified before extraction,
including Tauri's observed mode normalization (ordinary 0644, executable
0755, directories 0755). The private extraction is independently checked
against its full member set, legacy generated md5sums, exact SHA-256 of
every admitted native/Node/npm/SDK/Next/notice byte, desktop and icon.
Tauri's archive paths are reprojected into the existing private native
materializer source and exact original admitted modes are restored.
Any refusal restores the original source; the real private install,
reinstall, installed CLI proof and one existing native/Next WebView launch
then consume that exact Tauri-extracted source. The independent preassembly
verifier reconstructs the tool lock projection, config, generated control,
member inventory, desktop/icon bytes and original materializer manifest.
Actual temporary archive bytes/digest are recorded and removed. The
regular Linux system installer and public Tauri custom-protocol build
remain forbidden; no registration, signature, public version/identity,
repository, feed or public release is produced. Actual full-size CI still
must pass. This development-only archive cannot be claimed as a
release-grade standalone OS installer.

### Actual Windows x64 private portable preassembly gate

The Windows lane must not infer native launch support from the Linux
launcher or from the native V2 refusal/NTFS fixtures. Its separate actual
Windows CI job compiles the checked-in independent **nonprobe development
app** for x86_64-pc-windows-msvc from the exact locked Cargo graph, without
default/custom-protocol, Linux-only app-owned launcher or team-store
features. The compiler's actual root executable artifact, x64 PE32+
header, debug console subsystem, byte digest and independent config/ACL
are verified. An Authenticode certificate table observation is not
signature verification. The native Windows installer remains blocked.

An actual private Windows ZIP is built and extracted on the Windows host
from the compiled PE, exact setup-node 22.19.0 Windows node.exe and its
actual official npm file tree, original fixed source/runtime notices, and
the development config. The distribution npm root configuration file is
explicitly excluded without reading it if present (other credential/config
paths fail closed); npm package/notice identities are checked against actual
source bytes. The Windows path contract refuses devices, alternate
streams, traversal, case-colliding names/ancestors and redirected/aliased
files. The actual .NET ZipArchive member set is matched against a fixed
inventory before private extraction. NTFS fixed local volume and
reparse-point checks, ordinary single-link file identities and SHA-256
readback must pass; the private archive is removed, not installed or
published.

From the actual extracted directory, the separately pinned Windows Node
executes only fixed offline platform/architecture/version and npm/npx
version queries with a fresh synthetic home, distinct empty npm config
files, no provider environment or package install, and a test-only
network-denying preload. The actual compiled Windows app is invoked only
with four fixed early refusal cases (missing independent marker, wrong
independent root, forbidden packaged launcher opt-in, unavailable native
materializer). These must exit with the precise pre-setup refusal status
and message. No WebView, Windows KnownFolder profile plumbing or Tauri
native runtime state is entered by these cases; the synthetic private
profile sentinel/tree must remain unchanged. Full native package and
source inventories must remain exact afterward.

This is real Windows native binary/Node/npm portable preassembly evidence
only after the matching Windows runner executes it. The app-owned
packaged launcher feature currently compiles only on Linux x64. Actual
Windows WebView startup cannot safely be inferred from isolated HOME/
APPDATA environment overrides: Tauri KnownFolder paths, WebView2 profile,
window-state plugin, crash/cache/preferences/log paths need a proven
independent native storage boundary. Windows-produced Next standalone
and SDK/dynamic runtime bytes, a Windows app-owned launcher and
release-grade installer/updater/signing/coexistence verification are
distinct unfinished gates. No existing stable profile, public identity,
repository, feed or signing material is used.

### Actual macOS Intel-target private app preassembly gate

The compatible Intel release uses the macOS 26 SDK on the macos-26 host,
with x64 Node and the x86_64-apple-darwin Rust target. The separate
independent macOS gate follows that real architecture: it requires
setup-node 22.19.0 reporting darwin/x64, the actual macOS SDK 26, and
records Rosetta translation status without claiming physical Intel
hardware. A runner that is unavailable, cancelled, wrong architecture
or wrong SDK does not produce success. No ARM release/backfill is
triggered.

On that host the exact locked Cargo graph compiles the independent
nonprobe development native executable for x86_64-apple-darwin, without
custom-protocol, Linux-only app-owned launcher or team-store features.
The root compiler artifact and thin x64 Mach-O executable header,
loaded SDK/minimum OS version and code-signature directory metadata
are checked. The native Mach-O must record SDK26. Presence of a code
signature directory (including possible linker-generated ad hoc
metadata) is not cryptographic signature validation or notarization.

A genuine private development `.app` directory is staged from the native
binary, actual x64 Node/npm distribution, exact original notices and
development config. Its parent Info.plist uses the isolated development
identity and reserved version 0.0.0. Its separate background helper
`.app` contains the actual x64 Node binary, npm tree and independently
parsed helper plist using the **same independent development
identifier**, not the reserved public PIXH identifier or stable parent.
The original compatible helper template digest is bound as source
evidence. Only the distribution-root npm configuration is explicitly
omitted without reading its bytes if present; unrelated config,
links and unsafe paths fail closed.

The actual system tar backend creates a private app.tar.gz. A separate
bounded tar parser checks every exact expected member, length,
owner/group, private mode and regular-file/directory type before
manually extracting with exclusive paths. It verifies each extracted
SHA-256 and mode; no tar traversal, symlink, hardlink or special files
are admitted. Both actual extracted plists are parsed again by the
standard library and linted by the macOS plist tool. The archive and
source inventories are bound to the exact same-run native and Node
bytes. Archive bytes are removed, not published.

The extracted x64 Node process actually executes fixed offline
architecture/version and npm/npx version queries in a fresh private
home, with distinct empty npm config and network-denying preload.
The extracted native executable is exercised only through precise
pre-Tauri-setup startup refusals (wrong marker/root, forbidden
packaged launcher and unavailable native materializer). Its synthetic
profile sentinel and byte inventories must be unchanged. No real
WebView, native application data or stable profile is accessed; no
system installation, codesigning, notarization, public identity,
version, updater or release occurs.

This is real macOS Intel-target private native/helper/Node/npm byte
preassembly only after the actual runner executes the gate. Full
macOS-produced Next/SDK runtime payload, proven native app/WebView
profile isolation, app-owned server launcher and release-grade
installer/signature/update/coexistence remain separate requirements.
The local Linux tests exercise Mach-O/runner/archive contracts and
a real generic POSIX tar extraction fixture, not macOS compilation
or operation.

### Actual byte-readback Next session startup

The private Linux candidate readback now requires two actual existing
`/api/agent/new` `ensure_session` calls on the verified own packaged Next
child, then live `get_state` and `get_tools` through the actual route and
wrapper. The temporary profile contains only a fixed synthetic provider with
a private loopback request trap and no real credential. An ordinary static
HTTP fixture cannot satisfy this gate. It proves the default scoped reasoning
pin and explicit nonreasoning clamp, no active tools, no prompt, no persisted
transcript, no configuration mutation, and zero trap socket connections or
requests including after teardown. The exact receipt is required in preassembly
evidence. This is the **compatible packaged SDK** application path, not a claim
the privately owned, unbundled SDK is executing the packaged application.
The new real candidate CI must actually pass; public release, production provider
execution, updater, and installer gates stay blocked.

### Dormant source-owned SDK staging prerequisites

The independent runtime producer now retains the complete pinned coding-agent
dist (1,170 ordinary files, 20,474,945 bytes) alongside the unchanged
compatible bundle entry. The prior pruning excluded 1,012 files needed for
a coherent unbundled graph. Real local installed package bytes pin the
complete and raw non-bundle canonical path/size/digest inventories and eleven
core/session/service entry files. Same-run package producer and byte readback
bind and recompute these proofs; the actual standalone candidate refuses
missing or mismatched evidence before assembly or launch. Existing stable
package pruning and the independent compatible bundle default remain unchanged.
The dormant raw source is **not** proof of executable dependency closure,
source-owned packaged application startup, provider execution, or public
release. Future isolated clone activation must verify an actual coherent
module graph and restore baseline bytes without modifying any reusable package.

### Disposable actual source-owned application rehearsal

The Linux candidate now requires an additional real Next process on the exact
issued disposable overlay. Only three pinned bytes are changed: original
coding-agent package manifest (unbundled entry), source-owned AgentSession,
and source-owned Agent. The immutable admitted source and reusable packages
are not rewritten. A child-only synchronous Node resolution hook constrains
observed successful resolutions/loads to ordinary canonical files in the exact
admitted clone, rejects bundle/foreign resolution, and returns bounded
process-bound evidence on a separate pipe. The actual existing session startup
and state route must observe the source-owned queue capabilities on both
Session and Agent for two synthetic idle sessions, with zero provider trap
connections, no prompts, no persisted transcripts or changed private config.
The process must be reaped, exact generated output separately audited, and
the three original bytes and baseline inventory restored before the compatible
workbench runs. Any missing dependency, missing receipt, transformed-byte
drift or unexpected external resolution fails closed. This is a private
candidate rehearsal, not a production runtime switch or proof of every
possible future dynamic extension; no release, provider execution, signing,
or updater authorization is granted.

### Locked dormant source dependency closure

The source-owned rehearsal now also requires same-run nearest-package
resolution from the committed lock, preserving nested versions rather than
flattening packages. The independent producer supplements only missing exact
original package rows, validates installed manifests' dependency/optional/peer
edges against the lock, and copies without overwrite from admitted sources.
Package manifest, original byte inventory and missing optional edges are
independently recomputed by the artifact consumer and true candidate.
The measured local Linux pinned graph has 211 package roots, 19,492 original
files and 136,161,869 bytes, with five absent optional edges and zero missing
required dependencies. The staged union also includes the existing unrelated
runtime packages. This is not a promise that every future dynamic extension
can load; actual observed private application execution and all existing byte
bounds still apply. Stable pruning and compatible bundle default remain intact.
Producer and package transfer check target filesystem space before copying.

### Actual private source-owned application prompt and receipt gate

After the separate source-owned zero-provider startup/state proof and
verified process teardown, the same exact transformed disposable clone
starts a second process in a fresh isolated profile. A fixed local synthetic
OpenAI-compatible stream is armed only after the actual application SSE
connection confirms the exact idle session. The existing prompt route sends
only a fixed fixture message. One loopback request is permitted, without
tools or any external model or credential; other requests are rejected.
The application must verify exact two-part answer content, actual assistant
stop/usage, agent end plus settled and wrapper prompt_done, idle readback,
and exact persisted user/assistant transcript inside the isolated profile.
The receipt contains only sanitized digests/counters, not raw transcript,
provider key, session ID or file path. Reaped-child checks, exact observed
owned module closure, generated-byte audit and baseline restoration remain
mandatory. Local tests prove the actual SDK wire transport and the receipt
validator; actual compiled Next candidate execution is a separate CI gate.
This does not authorize production execution or publication.
