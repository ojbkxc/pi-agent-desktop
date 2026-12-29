# Independent edition compatibility gates

This is the capability migration inventory for [ADR 0008](adr/0008-owned-workbench-rust-boundary.md).
The compatible edition is the behavioral baseline until the independent edition passes the same
contracts. This matrix is **not** a declaration of complete parity with either reference application.
The independent Rust implementation, real-device checks and release gates remain separate.

## Read-only references and provenance

Examined at the exact commits below. The public repositories have MIT root licenses; any future
reuse needs file-level licensing/provenance review and retained notices. The matrix is an original
comparison, not imported code. Hint informed the product interaction principles already recorded
in ADR 0008; no private implementation was inspected or copied for this slice.

- Pi [RPC run lifecycle](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/packages/coding-agent/docs/rpc.md#run-lifecycle): command acceptance, low-level agent turn end, and stable settlement are different events. See also [sessions](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/packages/coding-agent/docs/sessions.md), [extension contract](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/packages/coding-agent/docs/extensions.md), and [model configuration](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/packages/coding-agent/docs/models-configuration.md). The pinned deployed SDK is its own compatibility target, not automatically identical to this Git revision.
- Orca [worker evidence projection](https://github.com/stablyai/orca/blob/816325ec9236003c93ab441cb6477c73f08cd2b0/src/shared/orchestration-session-workers.ts): dispatch status, reported work, contact with the execution host, task result and question/decision evidence are separate. [Worktree lifecycle](https://github.com/stablyai/orca/blob/816325ec9236003c93ab441cb6477c73f08cd2b0/docs/site/content/docs/model/worktrees.mdx) illustrates scoped workspaces and dirty branch protection; [remote servers](https://github.com/stablyai/orca/blob/816325ec9236003c93ab441cb6477c73f08cd2b0/docs/site/content/docs/remote-servers.mdx) locates credentials and execution on the host. Its [dispatch race tests](https://github.com/stablyai/orca/blob/816325ec9236003c93ab441cb6477c73f08cd2b0/src/main/runtime/orchestration/db/dispatch-context/db-task-dispatch-races.test.ts) and [mailbox crash tests](https://github.com/stablyai/orca/blob/816325ec9236003c93ab441cb6477c73f08cd2b0/src/main/runtime/orchestration/mailbox/terminal-pointer/orchestration-mailbox-crash-recovery.test.ts) suggest fault-injection scenarios, not direct implementation requirements.

## Capability parity matrix

The machine-readable companion [matrix](independent-compatibility-matrix.json) binds each row to named,
existing regression cases and an explicit next gate. **Retained TS** means existing behavior is covered
by selected local fixtures; **partial** means some evidence exists but a required independent
or cross-host contract remains unproven. Neither means a full implementation, real-device test,
or Rust compatibility proof.

| ID | Current desktop baseline | Independent target and unresolved gate |
| --- | --- | --- |
| session-settlement | Retained TS: session reader, runtime and event stream; history/compaction + final running-frame tests. | Stable prompt disposition and settled event with persistent/replayable session identity. Preserve composer, cancel/steer, branch history and streaming across reload; execute faux-model E2E on both tracks. |
| extension-model-permission | Retained TS: SDK pins, model/runtime bridge and existing permission policies. Model continuity regression, not full extension conformance. | Keep Pi model/provider, extension and permission behavior behind a worker port until replacement is proven. Test deny paths, extension UI/timeouts, model routing and scoped credentials; no implicit alternative providers or expanded privileges. |
| worker-evidence | Partial: team host, lifecycle and evidence-based receipts distinguish several worker outcomes. | Give attempts stable IDs; keep delivery, runtime, activity, host reachability and acceptance distinct. The absence of a host report never proves exit or frees a quota slot. Verify stale-generation and host-disconnect scenarios. |
| workspace-isolation | Retained TS: subagent worktree isolation guards and dirty-work cleanup tests. | Project/worktree identity is carried in every execution attempt. Test concurrent creation and cancellation, symlink/path escapes, protected dirty/unmerged work, and cross-host workspace affinity. |
| queue-results-acceptance | Partial: FIFO/limits, ticket atomic claim and revisions, plan approval and evidence-based acceptance. | Canonical command/receipt/event schema with bounded queues, independent acceptance, deduplicated explicit requests, cancellation and no silent retry. Run identical deterministic cases against TS and Rust. |
| local-remote-authority | Partial: encrypted relay pairing, cancellation/revocation and local-only controls; not proof of remote worker authority parity. | One authoritative execution host per attempt. Expose host environment ID, reconnect, lease/generation, actual liveness and verified permission state. No local credential assumption on remote hosts; test partition and reconciliation. |
| durable-recovery | Partial: prepared/pending/receipt journal, strict unattended records, explicit recovery guards. | Transactional native persistence, replay and migration/rollback. Fail closed on corruption, never re-send unknown outcomes. Validate concurrent decisions, process kill, disk-full, power-loss expectations and backup restore as separate scenarios. |
| bounded-performance | Partial: history byte budget and relay request caps are functional safeguards, not a benchmark. | Capture identical workload, hardware, release flags, storage and event rates; compare latency percentiles, throughput, memory, backpressure and recovery. No claim of speedup without raw reproducible results. |

## Running the gates

The standard `npm test` discovers `scripts/independent-compatibility.test.mjs`. This guard checks
that each declared baseline regression still exists as an active named test, all capabilities retain
a next gate, the Pi/Orca source revisions remain pinned, and the external `pi-team` dependency/import
does not re-enter the owned engine. It deliberately does **not** mark any independent migration
complete. It does not read the reference repositories or make external requests in CI.

To run the named baseline test files (with the lockfile installed), from this repository:

```bash
node --experimental-strip-types --test --test-concurrency=2 scripts/independent-compatibility.test.mjs
node --experimental-strip-types --test --test-concurrency=2 $(node -e 'const m=require("./docs/independent-compatibility-matrix.json"); console.log([...new Set(m.capabilities.flatMap(x=>x.evidence.map(e=>e.file)))].join(" "))')
```

These are focused baseline suites, not exhaustive integration. Keep actual faux-model/browser
and installer/update-channel testing as separate release steps. A future Rust fixture runner
should consume versioned command/event scenarios with explicit expected state and rejection
reason, record the same fixture hash on both tracks, and never write both engines' production
stores at once. A behavioral gate can move from partial to verified only after its independent
implementation and corresponding tests exist and the exact revision is verified.

## SDK dependency boundary

The independent workbench is being separated from the upstream presentation and
orchestration, not yet from the Pi session/model/extension engine. Keep this
distinction measurable: the reviewed
[direct SDK import inventory](independent-sdk-boundary.json) covers tracked
production TypeScript under app, components, hooks, lib and the server entry
points. The initial R20 inventory contains 148 literal package/subpath edges
across 124 files (84 files with runtime edges; 40 type-only). This is a scoped
source measurement, **not** a count of transitive dependencies or evidence of
native runtime replacement. R21 moved three type-only renderer/API/config
imports into app-owned resource DTOs (145 edges, no runtime edge removal).
The actual SDK config validator, aliases and transport/credential resolution
remain in the runtime adapter and are independently parity-tested.

New workspace UI should use local view models, props and typed commands rather
than importing Pi directly. Narrow the current SDK access through existing
session and team-host application ports, then move projection/replay and
writer-owned lifecycle operations behind the Rust boundary. Keep the current
Pi worker adapter until model/extension/session settlement and authorization
parity are proven; migration must never create two active writers.

`node scripts/independent-sdk-boundary.mjs` prints the current inventory.
The test compares exact reviewed edges (both additions and removals).
Deliberately refresh the inventory and explain any dependency-boundary
change in its review; do not add imports merely to keep the old shape.
It detects literal imports, exports, import types, dynamic imports and common
require forms in the stated scope, including escaped literals. It does not
resolve arbitrary computed module names, bundler aliases or complete transitive
graphs; those remain separate packaging and runtime checks.
