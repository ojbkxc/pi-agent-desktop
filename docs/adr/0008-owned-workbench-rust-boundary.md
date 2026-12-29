# Own the desktop workbench and move orchestration behind a Rust boundary

Status: proposed target architecture; incremental migration. This does not claim the
existing application is already independent of the Pi SDK or that its runtime is Rust.
Baseline for this decision: 053ca0e (the team engine is now in this repository).

## Product: conversation first, full team collaboration on demand

The desktop product should feel like a conversational GPT-style workspace, not like a
forked IDE with many separate dashboards. Use our own name, icons and native theme;
do not reproduce ChatGPT branding. Existing functionality is a migration requirement,
not optional decoration.

- Left: compact expandable sidebar for new chat, search, projects and conversations,
  with a predictable entry to teams and settings. Preserve tabs, history, workspaces,
  keyboard navigation, pin/archive, and node-owned reconnect behavior.
- Center: conversation is the primary surface, with a comfortable reading width and
  persistent composer for model selection, tools, attachments and stop/steer. The
  current team's goal, progress, blockers and next decision are inline; clicking
  opens the complete team workbench without losing conversation, draft or running turn.
- Team workspace: keep members, assignments, dependency graph, communication, plan
  review, independent task acceptance, live/replay, attention queue, mailbox evidence,
  pause/resume, revival and quota controls. Make hierarchy clear: summary and pending
  decisions first, task/canvas and activity second; advanced settings in the existing
  management section, not a second competing team dashboard.
- Right: contextual inspector for selected task/member, artifacts/files, tool events and
  details; collapse or turn into an accessible full-width drawer on narrow screens.
  Do not put mutation controls in historical or unverified views. One action maps to
  one real backend operation. Distinguish sent, running, blocked, result reported,
  and independently accepted; retain uncertain receipts for reconciliation.
- Use shared theme tokens, consistent menu/select components, accessible keyboard/focus,
  light/dark and three locales. Test 1280/390-width layouts and keyboard flows. No empty
  invisible success states, fabricated information, or placeholder functional controls.

## Native architecture and compatibility

1. Preserve the Tauri shell and React/TypeScript view. A UI rewrite in Rust is not a
   performance requirement. The renderer should consume a small typed workbench model
   and commands rather than read runtime files directly.
2. Own the team protocol and projection in this repository: identities and revisions,
   stable task/assignment/attempt identifiers, durable dispatch intent, receipt,
   acceptance, cancellation and quota. Keep the built-in team engine working while
   extracting interfaces rather than duplicating state or starting two schedulers.
3. Introduce a pure Rust domain crate first (no UI or network): versioned commands and
   events, state transitions, optimistic revision checking, deterministic replay and
   invariants. Run contract and fault-injection fixtures against the existing engine.
   Then add a Rust-backed persistence implementation (transactional store, migrations,
   single writer/owner, crash recovery, indexes and bounded event streams) and an adapter.
   Choose storage and IPC from measured workload and platform needs; protect backups and
   support an explicit rollback until migration has been verified. Do not silently
   convert the user's live sessions or overwrite old records.
4. Keep Pi's model/session/tool/extension compatibility behind a narrow worker port
   until an owned runtime has proven equivalent behavior. A native engine may manage
   the lifecycle and events while the existing Pi SDK executes sessions. Do not dismiss
   upstream extensions, tool approvals, model permissions, worktree isolation, remote
   relay or cancellation. No unbounded queue, automatic paid retry, or model fallback.
5. Gradually move measured I/O, scheduling and persistence bottlenecks into Rust;
   leave UI composition in React and only replace SDK/runtime code when compatibility
   is proven. Decide which upstream syncs to continue deliberately; document license,
   notices, origin and compatibility of every retained dependency before independent
   open-source publication. No private reference code is imported into the public repo.

## Two maintained release tracks

Maintain an upstream-compatible edition and an independent edition in parallel.
Keep the compatibility track on the existing desktop lineage and continue deliberate
upstream updates; migrate the independent track on its own branch and later own
repository when its product identity and distribution are settled. The two tracks
share security fixes and behavioral contract fixtures, not uncontrolled source merges.

Each track has separate version tags, release workflow artifacts and update channel.
An independent installation must never consume a compatible-edition update (and vice
versa); use distinct application/data identities or explicit user-approved migration,
with independent signing/metadata verification. Until these are tested, do not publish
an independent binary into the existing stable updater feed. CI should test exact
source revision and declared track, then verify target artifacts and updater selection
before calling either release successful.

Reference repositories are read-only: Pi (earendil-works/pi,
`d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb`) for runtime/session and extension contract;
Orca (stablyai/orca, `816325ec9236003c93ab441cb6477c73f08cd2b0`) for independent orchestration, workspaces and
worker evidence; the existing Hint product for interaction quality. Pi `packages/coding-agent/docs/rpc.md` (Run lifecycle) and Orca `src/shared/orchestration-session-workers.ts` provide concrete comparison points: dispatch settlement, agent-reported activity, host liveness and accepted task results are separate facts. Record source
revisions and licensing in the implementation reviews. No reference repository is an
edit target.

## Six parallel workstreams and release gates

- Workbench layout/theme/navigation and responsive interactions.
- Team workspace/task graph, communication, attention and acceptance UX.
- Typed desktop application/API contracts, events and compatibility adapter.
- Rust domain, scheduling/persistence migration, no second active writer.
- Security, provider/extension/worktree/relay compatibility and crash recovery.
- Tests, packaging, release/version/provenance and independent-fork documentation.

First finish the built-in engine integration and release a verified compatible baseline.
Then migrate in small independently reviewable changes; keep main mergeable. Each slice
needs domain/route tests and actual browser interactions where applicable. Before a new
version: pull latest main, review conflicting changes, successful full tests/typecheck,
real faux-model workflow and desktop/mobile E2E; verify Windows/Linux/macOS targets
that the official workflow supports, installer/update assets and version/commit checks.
A published GitHub release is distinct from production installation or real-device proof.
