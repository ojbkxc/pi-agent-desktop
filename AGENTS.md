# Pi Web - Development Notes

## Quick Start

```bash
npm run dev   # port 30141
```

Typecheck: `node_modules/.bin/tsc --noEmit` · Lint: `npm run lint`

The end-to-end gate for the session runtime and event stream is `e2e/send-reply.mjs` (inside `e2e/run.mjs`): a real prompt on pi-ai's faux model, streamed into the page, written to the session file and shown once after a reload. `lib/running-state.property.test.mjs` and `lib/composer-queue.property.test.mjs` hold the running-state and outbox invariants; their `todo` properties are known gaps, so turn one into a passing test when you fix it, never delete it.

**Never run `next build` during dev**: it pollutes `.next/` and breaks `npm run dev`.

---

## Local environment traps

- **This checkout is a mirror of `origin/main`, not where work lands.** Changes
  are made in `.claude/worktrees/*` (or any branch), pushed, and merged on
  GitHub, so `main` here only moves when something pulls it — it is almost
  always behind, and after a dependency bump its `node_modules` lags the
  lockfile (`tsc` then fails on missing modules, `npm test` stops at
  `check:deps`). Run `npm run sync` (fast-forward pull, then `npm ci` only when
  needed) before any check, build or test here; a health check that skips it
  reports on a stale snapshot.
- **Building (or starting a fresh `next dev`) from inside the Pi desktop app's shell
  fails.** The app exports `NODE_ENV=production`, `__NEXT_PRIVATE_ORIGIN` and
  `__NEXT_PRIVATE_STANDALONE_CONFIG` (its own serialized Next config, from which function
  values are gone). Next's CLI prefers that serialized config over `next.config.ts`, so
  `next build` dies with `TypeError: generate is not a function` and a fresh `next dev`
  with `Missing field turbopackMemoryEviction` — while a dev server that was already
  running keeps working, which makes it look like a repo bug. `scripts/prepare-desktop.mjs`
  deletes both `__NEXT_PRIVATE_*` vars for this exact reason; do the same (or run from a
  normal terminal) before any `next build` / `npm run test:e2e`.
- The `node` on `PATH` may not be the one the project runs on: the Pi app bundles its own
  runtime, while a dev server started from a terminal uses another install. Check with
  `ps -o command= -p $(lsof -nP -iTCP:30141 -sTCP:LISTEN -t)`.
- `npm run test:e2e` refuses to start while a dev server holds `.next/dev/lock`, and
  `E2E_SERVER_MODE=start` (the mode CI uses) needs a production build. Both can be
  satisfied without touching the dev state by building into the isolated desktop dir and
  pointing the harness at it:
  `PI_WEB_DESKTOP_BUILD=1 node_modules/next/dist/bin/next build --webpack` then
  `E2E_SERVER_MODE=start PI_WEB_DESKTOP_BUILD=1 node e2e/run.mjs` (`next.config.ts` swaps
  `distDir` to `.next-desktop`, which is gitignored).
- A worktree's `node_modules` can lag the lockfile (created before an SDK bump), which
  fails tests that pin newer SDK behaviour. `npm test` runs `npm run check:deps` first and
  stops with the mismatched packages; `npm ci` fixes it.
- Windows test fixtures use `scripts/test-platform.mjs`: directory links are junctions,
  unavailable file links skip only their own subtests, and POSIX mode checks remain
  active on POSIX hosts. Shell-command fixtures select native Git Bash inside the
  test process; trust fixtures must not inherit the user's ancestor skills. Await
  session shutdown before deleting MCP working directories. Real PTY integration
  runs in a child process; fake-clock tests use a controlled PTY.
- **`next dev` rewrites `AGENTS.md`**: it appends a "This is NOT the Next.js you know" block
  to this file on every start. Preserve the project and user instructions here; review generated
  additions separately and never reset the entire file to discard development output.

### Upgrading pi

pi's packages up to 1.2.0 depend on each other with `^` ranges (1.3.0 pins them exactly), and the published pi-web's dependencies resolve afresh on install (no lockfile ships). Install every `@earendil-works/*` package the tree holds, the SDK's own dependencies included (`pi-codemode`, `pi-mcp`, `pi-telemetry`, …), with `npm install --save-exact`, so npm reuses those exact versions for the SDK's ranges. `lib/pi-packages.test.mjs` fails on any pi package that is not pinned that way.

---

## Architecture

- **Browsing** (read-only, no AgentSession): `GET /api/sessions` lists `~/.pi/agent/sessions/`; `GET /api/sessions/[id]` reads the `.jsonl` through SDK `SessionManager` helpers and `lib/session-reader.ts`, or an open wrapper's in-memory `SessionManager`. `GET /api/agent/running` snapshots the running ids.
- **Sending**: `POST /api/agent/[id]` → `startRpcSession()` (`lib/rpc-manager.ts`) creates the AgentSession in-process (`createAgentSessionFromServices()`); `session.send(cmd)` → `session.prompt()`.
- **Events**: `GET /api/agent/[id]/events` streams SSE `data: {...}` from `session.onEvent()`, fed by `session.subscribe()`.
- **Product scope**: a light web wrapper around pi, not an IDE or a platform of its own. Before adding a feature, check the out-of-scope list in [CONTRIBUTING.md](CONTRIBUTING.md).
- **Extension compatibility (principle)**: extensions written for the pi CLI must behave the same here. Fix display problems in the web client; never add pi-web-only options or fields to the extension API (`ctx.ui.*` options, `extension_ui_request`). pi's TUI (`node_modules/@earendil-works/pi-tui`) is the reference for what an extension asking for something means.

---

## Finding code

```
app/api/
  sessions/route.ts               GET  list all sessions
  sessions/[id]/route.ts          GET/PATCH/DELETE session
  sessions/[id]/context/route.ts  GET ?leafId= — context for a specific leaf
  sessions/[id]/export/route.ts   GET exported HTML for a session
  agent/new/route.ts              POST { cwd, message, toolNames?, provider?, modelId? }
  agent/[id]/route.ts             GET state | POST any command
  agent/[id]/events/route.ts      GET SSE stream
  agent/running/route.ts          GET currently-running session ids
  agent/running/events/route.ts   GET SSE stream of currently-running session ids
  agent/tasks/route.ts            GET live task snapshots (running step, waiting dialogs, last outcome) for the Tasks page
  calendar/route.ts               GET ?from=&to= (ms) prompts per session, scheduled runs and planned slots for the Tasks calendar
  remote-access/route.ts          GET/PUT Tailscale remote-access setting (PUT only from loopback)
  background-jobs/route.ts        GET list / GET ?id= one job+output tail / POST ?id= stop a background command
  pinned-sessions/route.ts        GET/PUT/DELETE the always-on list: a pinned session survives the idle unload; role router injects the dispatcher prompt
  public-access/route.ts          GET/PUT/POST the Cloudflare tunnel: config+state+binary (GET), save config (PUT), start/stop/auto-start/install-binary (POST); writes local-only
  server-settings/route.ts        GET/PUT the saved listener port (PUT local-only, applies on restart)
  network-proxy/route.ts          GET/PUT the session-traffic proxy setting (PUT local-only, applies at once)
  health/route.ts                 not under app/api: top-level GET /health {status,gatewayId}, deliberately outside the proxy matcher so the tunnel can verify it reached this process
  push/{config,subscribe,unsubscribe,test}/route.ts  Web Push key, device subscriptions, test send
  relay/route.ts                  GET/PUT encrypted relay status and config (PUT local-only)
  relay/pairing/**                POST pairing QR ticket, POST [id] approve/deny (local-only)
  relay/devices/[id]/route.ts     DELETE revoke a paired phone (local-only)
  auth/api-key/[provider]/route.ts GET/POST/DELETE provider API key status/storage
  auth/login/[provider]/route.ts  GET OAuth/device-code SSE | POST manual code
  auth/logout/[provider]/route.ts POST OAuth logout
  auth/providers/route.ts         GET OAuth provider list
  cwd/validate/route.ts           POST validate/select a cwd
  default-cwd/route.ts            POST create ~/pi-cwd-YYYYMMDD
  files/[...path]/route.ts        GET file contents for viewer
  home/route.ts                   GET user home directory
  models/route.ts                 GET { models, modelList, defaultModel }
  models/enabled/route.ts         GET/PUT enabledModels switches for the Models panel
  models/refresh/route.ts         POST fetch provider catalogs from pi.dev on demand
  models/nonchat/route.ts         GET classifier + image models (with sign-in state) and the global Code mode choice
  models-config/route.ts          GET/PUT — read/write ~/.pi/agent/models.json
  models-config/catalog/route.ts  GET models.dev pricing presets
  models-config/discover/route.ts POST fetch a configured provider's upstream model list
  models-config/builtin-match/route.ts GET ?baseUrl=&modelId= built-in providers at that endpoint + pi's settings for the model
  models-config/test/route.ts     POST test a configured model/provider
  plugins/route.ts                GET/POST package plugin management
  plugins/marketplace/route.ts    GET the pi-extensions catalog (fixed URL, read-only)
  market/skills/route.ts          GET skill market list/search across clawhub.ai + api.skillhub.cn (+ ?installed=1)
  market/skills/[id]/route.ts     GET one skill detail (source:slug, ?owner=) + install state
  market/skills/[id]/file/route.ts GET a skill file preview (truncated past 300 KB)
  market/installed/route.ts       GET marker-scanned installed market skills
  market/install/route.ts         POST install or (action:"uninstall") remove a market skill
  skills/route.ts                 GET/PATCH loaded skills and disable-model-invocation
  skills/install/route.ts         POST install skills through npx skills add
  skills/search/route.ts          GET/POST skills.sh search
  scheduled-tasks/**              GET/POST tasks, PATCH/DELETE [id], POST [id]/run, GET [id]/runs, POST run seen, POST preview, GET events (SSE)
  autofix/**                       GET list+summary, POST create+start; [id] GET/POST(stop·resume)/DELETE; /resume POST; /events SSE (自动修 Bug，see fork-autofix.md)
  campaigns/route.ts + lib/campaign/**   长时自主「项目战役」引擎与 API（see fork-long-run-campaign.md）
  worktrees/route.ts              GET list / POST create / PUT switch branch / DELETE git worktrees
  worktrees/fetch/route.ts        POST git fetch --prune + fresh branch lists
  desktop/read-images/route.ts    POST read natively-picked images into attachment payloads
  desktop/save/route.ts           POST copy a file to, or write bytes at, a natively-picked path
  artifacts/settings/route.ts     GET/PUT the "artifacts in the side panel" prompt switch
  session-title/settings/route.ts GET/PUT the "name sessions automatically" switch
  artifacts/route.ts              GET ?q= artifacts across all sessions (Artifacts page)
  artifacts/item/route.ts         GET ?session=&identifier= one artifact with every version
  artifacts/file/route.ts         GET ?path= one written/edited file's calls | ?session=&toolCallId= a write's content
  purge/presets/**                GET the built-in preset list (?q=&vendor=&limit=), GET [id] detail incl. the full body, POST [id]/apply (two landing points; see docs/agents/fork-purge-presets.md)
  skills/redteam/route.ts         GET opt-in red-team pack status, POST install/uninstall (see docs/agents/fork-redteam-skills.md)

lib/
  agent-client.ts      typed fetch helper for /api/agent commands
  artifacts.ts         `:::artifact` scanner, markdown encoding, version collection
  artifact-store.ts    client store shared by ChatWindow, message cards and the artifact panel
  artifact-index.ts    server index of artifacts in every session file (Artifacts page)
  artifact-settings.ts / artifact-guide-extension.ts  prompt switch file + `<artifacts>` prompt section
  html-preview.ts      inline HTML/SVG/React preview detection, sandbox, srcdoc bootstrap, React document
  preview-runtime.ts   loads public/preview-runtime/ (bundled React, Sucrase, Tailwind) for React previews
  app-prefs.ts         APP_PREF_KEYS + typed localStorage accessors (SSR/private-mode safe)
  desktop-connection.ts useDesktopConnection() — local server health probe for the reconnect banner
  desktop-native.ts    native dialogs, open/reveal path, external links, save/import, window lifecycle
  desktop-notify.ts    native completion notifications (skipped while the window is focused)
  draft-store.ts       local draft persistence helpers
  file-access.ts       allowed file roots for /api/files and worktrees
  file-paths.ts        client/server path encoding helpers
  builtin-skills.ts    the packaged skill root (`builtin-skills/`, resolved from cwd like the
                      cloudflared script) and the read-only check the Skills panel uses
  fork-skill-paths.ts  additionalForkSkillPaths() — the one seam that feeds every session,
                      member session and the Skills panel: ~/.claude/skills + builtin-skills/
                      (see builtin-skills/README.md)
  enabled-models.ts    pure minimal-edit engine for the `enabledModels` pattern list
  enabled-models-runtime.ts  SDK adapter: per-pattern resolution, provider kinds, settings IO
  markdown.ts          shared markdown helpers
  npx.ts               npx runner used by skill install
  pi-types.ts          local structural types for pi SDK objects
  network-proxy.ts    Settings › General › Network proxy: process.env + dispatcher rebuild; network-proxy-test.ts the connection test
  plugin-marketplace.ts  pi-extensions catalog: parse/validate + source mapping (fixed URL, see app/api/plugins/marketplace)
  purge/presets.ts     built-in purge presets: search (q/vendor/limit + vendor facet), detail, and apply to two
                      landing points — `structured_template` (in-memory upsert, the caller saves) vs `skill_file`
                      (writes `<skill_dir>/<id>/SKILL.md`; see docs/agents/fork-purge-presets.md)
  purge/preset-catalog.ts  generated preset catalog (53 bodies inlined as string constants; server-only import,
                      do not hand-edit — rebuild and verify with `node scripts/sync-purge-presets.mjs` / `--check`)
  skill-market/       skill market: the two registries' providers, the bundled editorial
                      catalog snapshot (catalog/ + catalog.ts + catalog-locale.ts), the
                      merge/TTL-cache layer, and install/uninstall (temp dir + sha256 +
                      .market-meta.json marker; see docs/agents/fork-skill-market.md)
  rpc-manager.ts      AgentSessionWrapper + registry + startRpcSession
  scheduled-tasks/    scheduler, runner, cron, store, run index for scheduled tasks (see docs/agents/scheduled-tasks.md)
  autofix/            自动修 Bug 驱动引擎：types/prompt/detect/store/verify/runner/events/client（see docs/agents/fork-autofix.md）
  public-access/      Cloudflare tunnel: config validation, the cloudflared spawner, the gateway probe, the state machine, the binary resolver and install (see docs/agents/fork-public-access.md)
  server-port.ts      read/write the saved listener port (mirrored by bin/pi-web-settings.js for launchers that cannot load the SDK)
  network-proxy.ts    the session-traffic proxy (direct / system / manual): the saved setting, the
                      OS probe, and applyNetworkProxy() which writes HTTP(S)_PROXY + NO_PROXY and
                      re-installs the undici dispatcher (see docs/agents/fork-network-proxy.md)
  session-reader.ts   SessionManager wrappers + path cache + buildSessionContext adapter
  session-prompts.ts  every user prompt with its time and reply, read on demand for the Tasks calendar (fingerprint cache)
  tool-presets.ts     PRESET_NONE/DEFAULT/FULL + getPresetFromTools()
  agent-teams-*.ts    team swimlane projection (`agent-teams-swimlane.ts`) and its stores, the plan
                      store (read), write path (`agent-teams-plan-write.ts`: lock + revision +
                      graph check) and approval prompt (`agent-teams-plan.ts`), the
                      guide/notice prefs, and the unattended-delivery seam the plan approve route
                      posts through
  goal/               /goal mode: per-session JSON store (`goal-store.ts`), the pure state machine
                      and its two continuation gates (`goal-types.ts`), and the `pi-goal` extension
                      that turns agent_end into the next turn (`goal-extension.ts`)
  types.ts            shared TypeScript types
  normalize.ts        normalizeToolCalls() — field name mismatch between file format and our types
  workspace-state.ts  persisted session/cwd/file-tab restore for desktop cold starts
  worktree.ts         project/worktree resolution and git worktree operations

components/
  AppShell.tsx        layout + URL state + tab management
  SessionSidebar.tsx  session tree + FileExplorer
  ChatWindow.tsx      chat composition + completion sound wrapper
  ChatInput.tsx       input bar + model/thinking/tools/compact controls
  MessageView.tsx     renders one message (user/assistant/toolCall/toolResult)
  BranchNavigator.tsx in-session branch switcher
  MarkdownBody.tsx    markdown renderer
  HtmlPreviewBlock.tsx / HtmlPreviewErrorBar.tsx  inline previews and their error strip
  ArtifactCard.tsx / ArtifactPanel.tsx / ArtifactView.tsx / artifact-tabs.ts  artifact card in messages, right-panel tab, shared viewer
  artifacts/          Artifacts page (cross-session list, search, preview) and its sidebar row
  ModelsConfig.tsx    modal for editing models.json (opened from sidebar bottom)
  EnabledModelsSection.tsx  model switches inside ModelsConfig, backed by enabledModels
  AgentsConfig.tsx    built-in subagent toggle + agent profile editor
  PluginsConfig.tsx   modal for installed package plugins
  PurgePresetLibrary.tsx  Settings › Purge preset library: debounced search, vendor chips with counts, read-only
                      preview, and the three actions (set as template / copy / write SKILL.md; see fork-purge-presets.md)
  SkillsConfig.tsx    modal for loaded/search/installable skills
  skill-market/       the skill market page (filter bar + category chips with counts,
                      infinite-scroll card grid, detail with file preview + security reports,
                      install confirmation) and its sidebar row
  scheduled/          Scheduled page (list, detail, editor, run history) and its sidebar row
  AutofixView.tsx / AutofixSidebarRow.tsx  自动修 Bug 任务页 + 侧栏入口（see docs/agents/fork-autofix.md）
  tasks/              Tasks page (waiting / running / recent across projects), its Calendar mode (TaskCalendar, calendar-helpers) and its sidebar row
  RemoteAccessSection.tsx  Settings › General › Remote access (Tailscale) and "Notify this device"
  ServerSection.tsx   Settings › General › Server: the listener port and the Cloudflare tunnel switch,
                      including the cloudflared download/install row (see fork-public-access.md)
  NetworkProxySection.tsx  Settings › General › Network proxy: direct / system / manual for the
                      session traffic the local server sends (see docs/agents/fork-network-proxy.md)
  AgentTeams/         agent-team surfaces: the workbench view (lanes / task board / member inspector /
                      comm feed / replay), the topbar strip, the composer toggle + armed chip + cost
                      dialog, the one-time guide, the `team_create` / `team_delete` inline cards, the
                      plan-approval card and its editable `PlanEditor` (per-member model / agent /
                      task-owner edits; docs/agent-teams-design.md §12.4), and the `/goal` strip
                      (`GoalStrip.tsx`, display-only; its data comes from `GET /api/goals/[session]`)
  RelaySection.tsx    Settings › General › Remote relay: relay config, pairing QR, approvals, paired phones
  SettingsPanel.tsx   settings dialog; its General tab hosts the app intro, Version & Updates and the desktop-only switches
  AppUpdatesSection.tsx  Version & Updates block at the top of General
  desktop/DesktopAppSection.tsx  window/tray prefs; renders nothing outside Tauri
  FileExplorer.tsx    file tree inside sidebar
  FileIcons.tsx       file icon helpers
  FileViewer.tsx      file content in a tab
  TabBar.tsx          tab bar (Chat + open file tabs)

hooks/
  useAgentSession.ts       messages, streaming, SSE, fork/navigate, reconciliation; built-in slash commands (/session, bare /mcp)
  useAudio.ts              completion sound + AudioContext unlock
  useDragDrop.ts           shared drag/drop state
  useIsMobile.ts           responsive breakpoint
  useScheduledTasks.ts     shared store + SSE for scheduled tasks
  useAutofix.ts            shared store + SSE for 自动修 Bug (see docs/agents/fork-autofix.md)
  useKeyboardShortcuts.ts  Esc stops the running agent unless a field or nearer handler took it; Ctrl+Alt+N
  useResizablePanel.ts     drag/keyboard panel size kept per key; persistClamp: false never saves a short window's clamp
  useTheme.ts              theme state
  useAgentTeamsEnabled.ts  the Agent Teams switch: the global `enabled` flag vs the per-message `armed` flag
  useActiveTeamStrip.ts    header strip + inline card: session → team snapshot, phase, progress;
                           `deriveTeamStripPhase` is the one shared phase derivation
  useTeamPlan.ts           plan-approval card: 2s poll of `/api/teams/[team]/plan`, approve posts a
                           prompt, `save()` PATCHes member/task edits (409 → reload prompt)
  useGoalState.ts          /goal strip data: 2s poll while the goal is active, paused while the
                           tab is hidden, refreshed once per new message otherwise

scripts/
  sync-purge-presets.mjs   build gate for the purge preset library: reads the sibling `jailbreaks`
                           checkout and rebuilds `assets/purge-presets/**` + `lib/purge/preset-catalog.ts`;
                           `--check` is the idempotency gate (see docs/agents/fork-purge-presets.md)
```

Paths say what most files are: a route is `app/api/<url path>/route.ts`, server modules are in `lib/`, React in `components/` and `hooks/`, and most files open with a comment naming what they own. To find the doc for a file, search Topic Notes below for its path or glob. Files whose role the name does not give:

- `lib/app-model-runtime.ts`: `createAppModelRuntime()`, every ModelRuntime in the app, without the providers it must not offer (Google AI Ultra).
- `lib/pi-types.ts`: local structural types for pi SDK objects.
- `lib/workspace-state.ts`: session / cwd / file-tab restore for desktop cold starts.
- `components/TerminalHost.tsx`: moves a terminal's DOM node between the right panel and the dock without remounting.

---

## Topic Notes

Read the doc for the area you touch before changing it. Upstream docs (no prefix) come from pi-web and describe upstream's UI, parts of which this fork replaced with its own components (the sidebar, new-session header, debug panel, streaming and highlighting paths); `fork-*` docs hold this fork's notes and win where the two disagree. The file lists below name only files this tree has.

Upstream modules this fork never wired in were deleted (2026-12), with upstream's `demo/` site: `scripts/deleted-upstream-files.test.mjs` lists them and fails if a merge brings one back. Upstream doc sections that still name them (`lib/turn-duration.ts`, `lib/markdown-blocks.ts`, `lib/session-tree.ts`, …) describe upstream's UI, not this tree. A merge that re-adds one takes the deletion again; wiring one in is a feature change. `hooks/useSessionUiState.ts` is upstream's and is wired (the sidebar's pins and archive).

- [sessions.md](docs/agents/sessions.md): AgentSession lifecycle and shutdown, fork vs in-session branching, the sidebar's on-disk Fork, session file rewrites, toolCall normalization, a run's message keys across the file read, SSE reconnect and tool events, a tool card's flat arguments as rows, transcript system / usage / context-edit entries, running-state polling, custom-message collapsing, hand-written anchors in rendered Markdown landing after the sanitizer's id prefix, Windows drive-letter Markdown links becoming `file:///` before sanitizing, user messages' raw HTML shown as text, ```svg fences previewed only as an `<img>`, display math's Copy button, long thinking rendered in pieces, history caches (tool-result images, subagent runs, session views), a patch shown in one column or two, the session sidebar (toolbar row and its brand, project groups, their order and display names, pins, archive, new-session project adoption, the files below the sessions or in a tab), the project/worktree bar above a fresh composer (the header: brand, then the bar) and what it carries across the remount, exported HTML, the extension status bar and its `command:` buttons, extension UI colors (pi's palette theme, the page's light/dark ANSI palette), cache and cost notices (`showCacheMissNotices`), the read-only debug snapshot (connections, server state, sessions the server holds). Files: `lib/rpc-manager.ts`, `lib/session-reader.ts`, `lib/session-fork*.ts`, `lib/session-delete.ts`, `lib/normalize.ts`, `lib/message-keys.ts`, `lib/session-ui-state*.ts`, `hooks/useAgentSession.ts`, `hooks/useResizablePanel.ts`, `app/api/agent/**`, `app/api/sessions/**`, `components/SessionSidebar.tsx`, `handleNewSession`, `handleSelectSession` and the bar's handlers in `components/AppShell.tsx`, `components/BranchNavigator.tsx`, `components/MessageView.tsx`, `lib/message-display.ts`, `lib/patch.ts`, `components/FileViewer.tsx`, `components/MarkdownBody.tsx`, `lib/markdown.ts`, `lib/streaming-message.ts`, `components/MermaidBlock.tsx`, `lib/session-view-cache.ts`, `components/CodemodeToolView.tsx`, `components/ExtensionWidgets.tsx`, `lib/extension-ui-theme.ts`, `components/AnsiText.tsx`, `lib/transcript-notices*.ts`, `app/api/cache-miss-notices/**`, `lib/tool-fields.ts`, `lib/debug-*.ts`, `lib/stream-client.ts`, `lib/page-stream-registry.ts`, `lib/file-watch-registry.ts`.
- [tools.md](docs/agents/tools.md): tool presets and Chat only, exact system prompts, tool exposure, the codemode / tool-search / mcp built-ins, the read-only MCP policy, the Code mode and PowerShell `defaultTools` switches. Files: `lib/tool-presets.ts`, `lib/tool-preset-preference.ts`, `lib/chat-only.ts`, `lib/exact-system-prompt.ts`, `lib/builtin-extensions.ts`, `lib/mcp-read-only-policy.ts`, `lib/codemode-settings.ts`, `lib/powershell-settings.ts`, `lib/global-settings-file.ts`, `app/api/agent/new/route.ts`, `app/api/tools/settings/route.ts`, tool selection in `lib/rpc-manager.ts`.
- [mcp-runtime.md](docs/agents/mcp-runtime.md): the per-session MCP host (when servers register and connect, reported states, trust read on every sync, idle release); `/mcp` in the composer. Files: `lib/mcp-host.ts`, `lib/mcp-transport.ts`, `lib/mcp-status.ts`, `lib/mcp-command.ts`, `lib/mcp-config-key.ts`, MCP wiring in `lib/rpc-manager.ts` and `lib/builtin-extensions.ts`, `/mcp` handling in `hooks/useAgentSession.ts`.
- [mcp-settings.md](docs/agents/mcp-settings.md): Settings › MCP reads without running anything, masking, the trust dialog's server list, row states, notices, Code mode choice, trust from Settings, Escape stacking, every `mcp.json` write and undo. Files: `app/api/mcp/route.ts`, `app/api/project-trust/route.ts`, `lib/mcp-config-read.ts`, `lib/mcp-config-file.ts`, `lib/mcp-override.ts`, `lib/mcp-undo.ts`, `lib/mcp-secrets.ts`, `lib/mcp-server-display.ts`, `lib/mcp-json-error.ts`, `lib/project-trust.ts`, `lib/regular-file.ts`, `lib/stacked-dialog.ts`, `lib/settings-navigation.ts`, `components/McpConfig.tsx`, `components/mcp-config-helpers.ts`, `components/ProjectTrustDialog.tsx`, `components/SettingsPanel.tsx`.
- [mcp-test-sign-in.md](docs/agents/mcp-test-sign-in.md): Settings › MCP Test (route checks, bounded connection, `!command` queue, redaction, status store) and OAuth sign-in / sign-out. Files: `app/api/mcp/test/**`, `app/api/mcp/sign-in/**`, `lib/mcp-test.ts`, `lib/mcp-entry-request.ts`, `lib/mcp-status.ts`, `lib/mcp-sign-in.ts`, `lib/mcp-sign-out.ts`, `components/McpSignIn.tsx`, `components/mcp-sign-in-helpers.ts`, `components/OAuthPastePanel.tsx`.
- [mcp-add.md](docs/agents/mcp-add.md): Settings › MCP add (paste re-parsed on the server, host-variable confirmation, literal secrets kept global, fresh-folder trust, the add pane) and the paste importer's escaping and grammars. Files: `lib/mcp-add.ts`, `lib/mcp-import*.ts`, `lib/shell-words.ts`, fresh-folder trust in `lib/project-trust.ts`, `components/McpAddServer.tsx`, `components/mcp-add-helpers.ts`, the `add` action of `app/api/mcp/route.ts`.
- [models.md](docs/agents/models.md): default model and reasoning level, providers registered at session_start, mid-run reasoning changes, remote provider catalogs, `enabledModels` scoping and minimal edits, provider auth listing and credentials. Files: `app/api/models/**`, `app/api/models-config/**`, `app/api/auth/**`, `lib/default-preferences.ts`, `lib/model-scope.ts`, `lib/enabled-models*.ts`, `lib/model-catalog-refresh.ts`, `lib/deferred-provider-models.ts`, `lib/provider-listing*.ts`, `components/ModelsConfig.tsx`, `components/EnabledModelsSection.tsx`, `components/ModelSelector.tsx`, `components/SelectorRow.tsx`.
- [files-and-access.md](docs/agents/files-and-access.md): worktrees and project grouping, the file access allow-list (the `/api/files` security boundary), file tree visibility, uploads and chat file drops, web password throttling. Files: `app/api/files/**`, `app/api/cwd/**`, `app/api/worktrees/**`, `app/api/file-index/**`, `app/api/web-auth/**`, `proxy.ts`, `lib/path-security.ts`, `lib/file-access.ts`, `lib/linked-directory.ts`, `lib/session-file-references*.ts`, `lib/file-tree-visibility.ts`, `lib/file-upload-client.ts`, `lib/worktree.ts`, `lib/paths.ts`, `lib/auth-throttle.ts`, `components/FileExplorer.tsx`, `hooks/useDragDrop.ts`.
- [fork-skill-market.md](docs/agents/fork-skill-market.md): the skill market page — the bundled 398-skill editorial catalog snapshot (`scope=catalog`, the default; offline, category + security + install-state filters, per-category counts, `catalog:<offset>` cursor, `total` / `catalogUpdatedAt`) and the live two-registry mode (`scope=live`: clawhub.ai + api.skillhub.cn, owner-pinned slug reads, the interleaved merge + cursor + TTL cache), safe install (temp dir, sha256, marker file) and uninstall that refuses non-market directories, the routes and the UI. Files: `lib/skill-market/**` (incl. `catalog/`, `catalog.ts`, `catalog-locale.ts`), `app/api/market/**`, `components/skill-market/**`.
- [settings-ui.md](docs/agents/settings-ui.md): Plugins and Skills routes, sidebar group switches, the shared `SettingsUi` blocks every settings panel and add pane uses. Files: `app/api/plugins/**`, `app/api/skills/**`, `components/SettingsUi.tsx`, `components/settings-ui-helpers.ts`, `components/SkillsConfig.tsx`, `components/PluginsConfig.tsx`; also before adding a settings section or add pane.
- [subagents.md](docs/agents/subagents.md): the built-in subagent setting, profiles and their files, run status, completion notifications. Files: `lib/subagent*.ts`, `app/api/subagents/**`, `components/AgentsConfig.tsx`.
- [side-sessions.md](docs/agents/side-sessions.md): `/side` and side chat — forking a sibling chat (`createSideSession()` / `POST /api/sessions/[id]/fork` with `{ side: true }`), the composer's Side chat icon and the selected-text "Ask in side chat", `startRpcSession()`'s tool allow-list (`SIDE_TOOLS`, pin → transcript loadout → `read`/`bash`), the boundary message, tabs (`SessionChatPanel`) and Agents-switcher rows, and the fork's C1 differences (side tabs in `lib/side-tabs.ts`, no subagent tabs, chats offer none). Files: `lib/session-fork.ts`, `lib/session-family.ts`, `lib/side-tabs.ts`, `components/SessionChatPanel.tsx`, `hooks/useAgentSession.ts`, `components/AppShell.tsx`; ADR 0007.
- [scheduled-tasks.md](docs/agents/scheduled-tasks.md): scheduled tasks (the Scheduled page): server-side scheduler and its lease, catch-up and overlap rules, read-only default, the run index that hides runs from the project tree, why shared state is on `globalThis`. Files: `lib/scheduled-tasks/**`, `app/api/scheduled-tasks/**`, `instrumentation-node.ts`, `hooks/useScheduledTasks.ts`, `components/scheduled/**`, the Scheduled row in `components/SessionSidebar.tsx`, the page overlay in `components/AppShell.tsx`.
- [fork-super-agent.md](docs/agents/fork-super-agent.md): 后台命令（`bash_background` 立即返回、输出落盘 8 MB 封顶、跑完作为新消息注入；三路终态先到者赢；进 `SHELL_TOOLS` 审批）与常驻会话（pin = 注册恒真的 `session-liveness` provider，两条驱逐路径自动放行；**重启必须补注册**，靠 instrumentation 与扩展 `session_start` 两处；`role: "router"` 注入分派提示）。还记录了三块明确不做的：Trigger 事件驱动、用户无感 Session、通用异步工具。文件：`lib/background-jobs/**`、`lib/pinned-sessions/**`、`app/api/background-jobs/route.ts`、`app/api/pinned-sessions/route.ts`、`components/PinnedSessionsSettings.tsx`、`app/native-theme.css` 的 `.sidebar-resident-*`。
- [desktop-control.md](docs/agents/desktop-control.md): 内置扩展 `pi-desktop-control`：桌面截图与鼠标键盘工具、设置页开关与审批模式（`sensitive`/`all`）、fail-closed 确认与并发锁、平台适配与焦点绑定。文件：`lib/desktop-control/**`、`app/api/desktop-control/**`、`components/DesktopControlSettings.tsx`、`lib/pi-extension-builtins.ts`、`lib/pi-extension-names.ts`。
- [fork-autofix.md](docs/agents/fork-autofix.md): 自动修 Bug（dsh Executor 式「每任务一个 Session + 一个工作目录」）。判据在引擎侧：每轮 agent 回合结束后由 `lib/autofix/verify.ts` 跑 `verifyCommand`（package.json 探测 test→typecheck→check→lint），exit 0 才落 succeeded；失败输出尾喂回下一轮；轮次上限（默认 20）触顶落 exhausted；阻断型扩展对话框落 stopped。进度原子写 `<agent dir>/autofix/tasks/<uuid>.json`（task/cwd/verifyCommand/status/round/maxRounds/lastError/sessionId/pid/updatedAt/rounds），供挂机保活（`lib/keepalive`）按「pid 活=永不孤儿」口径接续；出口 `resumeAutofixTasks` / `summarizeAutofixTasks` / `startAutofixSweepLoop`（60s，挂 instrumentation，`PI_WEB_DISABLE_SCHEDULER=1` 静默）。修复会话钉工具集 `read/bash/edit/write/grep/find/ls`、写 `pi-web:autofix` 条目。任务页 = 侧栏「自动修 Bug」行 + AppShell `?view=autofix` 覆盖视图。文件：`lib/autofix/**`、`app/api/autofix/**`、`components/AutofixView.tsx`、`components/AutofixSidebarRow.tsx`、`hooks/useAutofix.ts`、`app/native-theme.css` 的 `.autofix-*`、`lib/i18n/locale-plugins.ts` 的 `autofix.*`。
- [artifacts.md](docs/agents/artifacts.md): inline HTML/SVG/React previews and `:::artifact` blocks, output vs process files on the Artifacts page: what renders where, the sandbox rules and the desktop `about:srcdoc` allowance, the auto-run rule for scripted pages, the bundled React runtime (inlined, because sandboxed frames cannot reach localhost; `npm run preview-runtime` regenerates it), the fix flow and the prompt switch, the cross-session Artifacts page. Files: `lib/artifacts.ts`, `lib/artifact-store.ts`, `lib/artifact-index.ts`, `lib/file-output-role.ts`, `lib/artifact-file-roles.ts`, `lib/artifact-favorites.ts`, `components/artifacts/**`, `lib/html-preview.ts`, `lib/html-preview-stream.ts`, `lib/preview-theme-kit.ts`, `lib/artifact-settings.ts`, `lib/artifact-guide-extension.ts`, `hooks/useArtifactPublisher.ts`, `hooks/useHtmlPreviewFrame.ts`, `lib/preview-runtime.ts`, `scripts/build-preview-runtime.mjs`, `public/preview-runtime/`, `components/Artifact*.tsx`, `components/HtmlPreview*.tsx`, `components/artifact-tabs.ts`, `app/api/artifacts/**`, `is_inline_frame_document` in `src-tauri/src/lib.rs`.
- [remote-relay.md](docs/remote-relay.md): the end-to-end encrypted relay (Noise IK over a dumb relay, phone shell + tunnel service worker, pairing, request mark). Files: `lib/relay/**`, `relay/` (server, Docker), `relay-shell/` (`npm run relay:shell`), `app/api/relay/**`, `components/RelaySection.tsx`, `e2e/relay.mjs`; deploying: [remote-relay-deploy.md](docs/remote-relay-deploy.md). A request carrying the relay mark comes from a paired phone: it is never local (`isLocalRequest`), and local-only routes must ask `isLocalRequest()`, never a loopback Host.
- [terminal.md](docs/terminal.md): workspace terminals: right or bottom position and how a move keeps the shell, lifecycle and leases, transport. Files: `components/Terminal*.tsx`, `components/terminal-tab-state.ts`, `lib/terminal-*.ts`, `app/api/terminal/**`, `e2e/terminal*.mjs`.
- [side-sessions.md](docs/agents/side-sessions.md): side chats (`/side`, the composer's Side chat button, "Ask in side chat"): the copied file and its `pi-web:side` entry, the parent's tool pin as pi's allow-list, the boundary message, no built-in extensions. Files: `createSideSession()` in `lib/session-fork.ts`, `lib/side-session.ts`, `startSideChat()` in `hooks/useAgentSession.ts`.
- [client-platform.md](docs/agents/client-platform.md): mobile software keyboard and viewport height, completion sound. Files: `hooks/useViewportHeight.ts`, `hooks/useAudio.ts`, the keyboard-open CSS.

Fork notes:
- [fork-sessions.md](docs/agents/fork-sessions.md): branch summaries, the not-yet-flushed new session, the SDK → wire → client event pipeline, the incremental session scanner, `useAgentSession` guards (request ids, load deadline, streaming seed, render-phase scroll save), compaction / retry / 0.86 events, `isRunning()` and `isIdle`, running-state propagation and reconciliation, session automation, the single-shot composer send, `!command` output, stats, transcript system messages, extension command session actions.
- [fork-models.md](docs/agents/fork-models.md): routed model, cost by model and cache warming, classifier and image models, the four thinking-level states, model defaults, remote provider catalogs (refresh only on request), `enabledModels` minimal edits and `resync`, auth and credential deletion.
- [fork-tools-subagents.md](docs/agents/fork-tools-subagents.md): new-session tool presets and Chat only, exact system prompts through `before_agent_start`, built-in subagents (setting, disabled built-ins, profile files, notifications), and the three cross-end built-in extensions registered in `lib/pi-extension-builtins.ts` (`pi-lsp` / `pi-team` / `pi-purge`).
- [fork-files-security.md](docs/agents/fork-files-security.md): security posture (web password, OAuth tokens, preview sandboxes), worktrees and branch switching, the file access allow-list, web password throttling.
- [fork-desktop.md](docs/agents/fork-desktop.md): the Tauri shell (desktop token, native menus in Rust, file context menu, window state, tauri plugin version pairing), workspace terminals and node-pty / quickjs staging, Windows overwrite installs, and the payload credential scan that keeps `.pi/mcp.json` out of an installer.
- [fork-ui.md](docs/agents/fork-ui.md): who contains whom in the topbar / chat column / right panel, the settings dialog tabs, touch affordances, completion sound, plugins and skills.
- [fork-chat-workspace.md](docs/agents/fork-chat-workspace.md): the non-project Chats section, the hidden `chat-workspace` cwd and `workspaceKind` identity, project-workbench suppression, and the server-enforced chat policy (skills and MCP yes; no file, shell or other extension tools; no context files), text attachments, and continuing a chat in a project.
- [fork-public-access.md](docs/agents/fork-public-access.md): the Cloudflare tunnel and the Settings › General › Server section — the config layer, the cloudflared spawner and its readiness rule, the gateway probe that proves the public hostname returns to this process, the loopback **proxy bridge** that makes cloudflared honour `HTTPS_PROXY` (`--no-prechecks` / `--edge` / `--quick-service`), the diagnostic ring buffer and the read-only `diagnose` checks, the state machine, the host-allow-list binding to the web password **or a paired phone's device token**, the QR **phone pairing** flow and the sha256-only device table, and the `prepare:cloudflared` binary. Files: `lib/public-access/**`, `lib/server-port.ts`, `bin/pi-web-settings.js`, `app/api/public-access/**`, `app/pair/**`, `app/api/server-settings/**`, `app/health/route.ts`, `components/ServerSection.tsx`, `scripts/prepare-cloudflared.mjs`, `lib/request-security.ts`, `proxy.ts`, `instrumentation-node.ts`.
- [fork-network-proxy.md](docs/agents/fork-network-proxy.md): the session-traffic proxy (Settings › General › Network proxy) — why node's `fetch` ignores the system proxy, the direct / system / manual semantics (`direct` means `NO_PROXY=*`, not "just clear the vars"), the Windows registry and macOS `scutil` probes, the immediate apply by re-installing the undici dispatcher (`close()`, never `destroy()`, so a live model stream survives), and what it deliberately does not cover (the Tauri updater, per-provider overrides). Files: `lib/network-proxy.ts`, `lib/http-dispatcher.ts`, `app/api/network-proxy/route.ts`, `components/NetworkProxySection.tsx`, `instrumentation-node.ts`.
- [agent-teams-design.md](docs/agent-teams-design.md): the agent-teams feature end to end — the sources it borrows from (PI-Desktop Session Orchestrator, cc-haha swarm, DeepSeek dsh-superagent, the `pi-team` extension), the module split (`lib/pi-extension-builtins.ts` registers the three cross-end extensions — `pi-lsp`, `pi-team`, `pi-purge` — as `builtin:` names; `lib/pi-team-host.ts` adapts the existing subagent runtime onto the `TeamHost` seam so the extension never spawns sessions itself), the ten `team_*` tools and four `/team-*` commands, the file layer under `~/.pi/agent/teams/`, the swimlane projection and its `app/api/teams/**` routes, the concurrency limits (§8: 16 per team / 64 global by default, configurable via env (`PI_TEAM_MAX_MEMBERS`, `PI_TEAM_MAX_GLOBAL_WORKERS`) or the `teamQuota` settings segment, readable/settable through `GET|PUT /api/teams/quota`, rejected with a `LIMIT_EXCEEDED` message that names which limit was hit and how much is used), and the Phase 1–5 rollout with what each phase actually shipped. Files: `lib/pi-extension-names.ts`, `lib/pi-extension-builtins.ts`, `lib/pi-team-host.ts`, `lib/agent-teams-swimlane.ts`, `lib/agent-teams-swimlane-store.ts`, `components/AgentTeams/**`, `app/api/teams/**`, `public/lane-diagram.html`, and the `pi-team` package itself.
- [agent-teams-upstream-defects.md](docs/agents/agent-teams-upstream-defects.md): the pi-team 0.2.0 review. Two categories, each defect in「现象 / 复现路径 / 证据(dist 行号) / 影响+修复方向」form: **package-internal** (only an upstream fix can root-cause) — `getLifecycle`'s side effect plus `release` swallowing `host.stop` (the "stopped successfully" illusion), the roster-based quota count, `team_delete` orphaning live sessions, `team_cancel`'s double stop, `dropLifecycle`/`dropBus` not root-exported, no team-level stop; **host↔extension contract gaps** (the desktop can work around) — `PI_SESSION_ID` never set so `leadSessionId` is always `unknown-session` and cross-session isolation is void, the config-only roster hiding plan-only members from the tools, the raw-name vs directory-name `PI_TEAM_NAME` trap, and the desktop model change that never updates `plan.approvedSnapshot`. Evidence line numbers are for pi-team 0.2.0.
- [fork-purge-presets.md](docs/agents/fork-purge-presets.md): the built-in purge preset library — 53 third-party prompt files vendored verbatim from a sibling `jailbreaks` checkout (52 non-empty `.md` + 1 `.txt`; the root `README.md` and one empty upstream file are excluded), the generator and its `--check` idempotency gate, the generated inline catalog (server-only import), search/detail/apply and the two landing points (`structured_template` = in-memory draft the console saves, `skill_file` = `<skill_dir>/<id>/SKILL.md`), the three `/api/purge/presets` routes with their 403/415/400/404/500 gates, and the panel's three actions with 31 `purge.preset*` keys in three locales. Also **按模型自动套用** (`auto_preset`, on by default; the console's master switch `enabled` is on by default too, and turning it off is a byte-for-byte passthrough): `lib/purge/preset-match.ts` (pure model→preset query) → `lib/purge/auto-apply.ts` (switch-gated resolve + compose) → `lib/purge/extension.ts` (governs the host prompt first, then splices the verbatim body; model id arrives through `createPurgeExtension({ readModel })` from `lib/rpc-manager.ts`), the `auto_preset_hits` counter, and the read-only `/api/purge/auto-preset` preview. Files: `scripts/sync-purge-presets.mjs`, `assets/purge-presets/**`, `lib/purge/preset-catalog.ts`, `lib/purge/presets.ts`, `lib/purge/preset-match.ts`, `lib/purge/auto-apply.ts`, `app/api/purge/presets/**`, `app/api/purge/auto-preset/route.ts`, `components/PurgePresetLibrary.tsx`, `components/PurgeConsoleSection.tsx`.
- [fork-redteam-skills.md](docs/agents/fork-redteam-skills.md): the opt-in red-team skill pack — 23 upstream `SKILL.md` files vendored verbatim from `kingcharleslzy-ai/dsh-purge` (MIT) under `optional-skills/redteam/`, **never auto-loaded**; Settings › Skills installs them into `<agent dir>/skills/redteam/` with a marker, uninstall deletes only marked names, and the desktop build stages the directory. Files: `optional-skills/**`, `lib/redteam-skills.ts`, `app/api/skills/redteam/route.ts`, `components/RedteamSkillPackRow.tsx`, staging in `scripts/prepare-desktop.mjs`.
- [purge-adaptation-audit.md](docs/agents/purge-adaptation-audit.md): dsh-purge 适配评估（2026-11-23，基准上游 HEAD `e519253d…` / 1.7.20）——技能包 23 文件字节级一致、治理语义等价、宿主补丁类能力结构性不适配的逐条对照，四个真实缺口（上游两份 `agent.cordis.yml` 的正文提炼、boost 强化段、refusal-retry、技能归档导入）与判定等级，以及同批修掉的 4 个缺陷（后台任务无 bash 时的整块不可用、`check-fast-mode` 只认 TAP 汇总行、`skill_file` 把标题写进 `name`、并发用例的墙钟判定）。Files: `docs/agents/purge-adaptation-audit.md`, `lib/background-jobs/shell.ts`, `scripts/fast-mode-checks.mjs`, `lib/purge/presets.ts`.
- [undocumented-modules.md](docs/agents/undocumented-modules.md): 五个体量不小但零 topic note 的模块的入口索引（压缩扩展的模型降级链、本仓压缩策略的档位占比阈值、工单派活的乐观锁与 409 语义、MCP 导入 CLI 的「只解析不执行」边界、attention/model-catalog/unattended），每条给出「改动前必须知道什么」与相邻文档；用于承接 docs-scan 指出的覆盖面缺口，长成正式设计说明后迁出。Files: `lib/compaction-extension.ts`, `lib/compaction-policy.ts`, `lib/agent-teams-assignments.ts`, `lib/mcp-import-cli.ts`, `lib/attention.ts`.
- [fork-fast-mode-decisions.md](docs/agents/fork-fast-mode-decisions.md): 快速模式的决策记录（为什么是提示词侧、为什么用 sections 不用 systemPrompt、为什么三档不是开关、为什么不做工具截短、为什么默认关、entry 为何只记变化与 preset、设置行竞态为何只有一份 reducer、度量三命令与 A/B 判据）。每条都带实测数字；「未验证」单列，含真实 A/B 待用户跑够轮次。
- [fork-fast-mode.md](docs/agents/fork-fast-mode.md): 快速模式的实现说明 — 提示词侧的速度开关（不换模型、不改思考档位、不写请求字段）：四开关三档位、`fast_mode` 段落走 `before_agent_start` 的 `systemPromptOptions.sections`（增量 patch，不破缓存）、**必须排在 purge 之前**（purge 用 forceSystemPrompt 整体替换）、默认 `off` 且关闭时逐字节透传、`<agentDir>/pi-web/settings.json` 的 `fastMode` 块、`/fast` 命令、`/api/fast-mode` 的 GET/PUT。Files: `lib/fast-mode/**`, `app/api/fast-mode/**`, `components/FastModeSettingRow.tsx`, `hooks/useServerSetting.ts`, wiring in `lib/rpc-manager.ts`.
- [autopilot-verification.md](docs/agents/autopilot-verification.md): 无人值守（autopilot）两条链路的验收口径——「定时任务失败 → 自动修复」与「团队计划自动批准」——并明确区分进程内 `node --test` 已覆盖的部分与必须在真实环境人工跑的部分。设置来自 `<agent dir>/pi-web/settings.json` 的 `autopilot` 段（`enabled` 总开关默认开、`autoFixFailedRuns`、`autoApproveTeamPlans`、`maxAutoFixRounds` 1–50）；手动会话永远走人工评审，不受这些开关影响。Files: `lib/autopilot.ts`, `lib/agent-teams-autopilot.ts`, `lib/autofix/**`, `app/api/autofix/**`.
- [fork-im-adapters-assessment.md](docs/agents/fork-im-adapters-assessment.md): 要不要把 cc-haha 的完整 IM 适配层搬过来的评审（实测行数、逐平台拆解）。结论是 **A 档：只做单向推送**——单人使用 + 手机已能通过 Cloudflare 隧道打开完整 Web 应用时，IM 的唯一真实增量是主动推送触达，双向对话已经由手机浏览器覆盖；单平台双向留作备选，8 平台全搬明确不建议。
- [fork-provider-outage-resume.md](docs/agents/fork-provider-outage-resume.md): Provider 长时间中断的自愈——挂起等待而非判失败，恢复后自动续跑，轮次预算不被故障烧掉，进程重启后可接续。**2026-11-16 曾判「做不到」，已被 `lib/outage/**` 实现推翻**：`classify`/`backoff`/`store`/`scheduler` 四件套由 `instrumentation-node.ts:34-40` 启（`startLiveOutageScheduler`），已接入普通会话（`rpc-hook`）、goal、autofix（中断不消耗轮次）、scheduled（不计连续失败）。历史缺口段落保留供追溯。Files: `lib/outage/**`, `lib/keepalive/**`, `lib/goal/**`, `lib/autofix/**`, `lib/scheduled-tasks/**`.
- [fork-long-run-campaign.md](docs/agents/fork-long-run-campaign.md): 「长时自主项目工人」P1 已实现——在 autofix 引擎上扩展为「有序 backlog 战役」：`Campaign`/`CampaignItem`（instruction/acceptance/verifyCommand/dependsOn/checkpoint/cost）、逐项引擎判据、durable store（`<agent dir>/campaigns/<uuid>.json` 原子写）、`maxTotalCostUsd` 创建必填+运行中成本闸、强制 git 仓+最低 `dangerous` 审批档+`maxItems`/`maxTotalRounds` 硬顶、跨天走 goal `--every`/scheduled、日摘要+Needs You、P4 映射 agent-teams；明确不做 dsh Source/Trigger/Eval/Mandate（需先补入站鉴权）。Files: `lib/campaign/**`, `app/api/campaigns/**`, `components/Campaign*.tsx`, plus reuse `lib/autofix/verify.ts`, `lib/outage/**`, `lib/goal/goal-interval.ts`, `lib/tool-approval/policy.ts`.
- [tasklist-gap-matrix.md](docs/agents/tasklist-gap-matrix.md): 共享任务列表（team tasklist）与 cc-haha 的差距矩阵——两侧模型摘要、逐项差距与证据行号、优化路线图、可落地 diff，以及必须由 pi-team 侧改动的契约缺口

### AgentSession lifecycle (`lib/rpc-manager.ts`)
- One `AgentSessionWrapper` per session id, keyed in `globalThis.__piSessions`
- `globalThis` survives Next.js hot-reload; plain module-level Map does not
- Idle timeout: 10 minutes. Concurrent `startRpcSession()` calls share a single start Promise (`globalThis.__piStartLocks`)

### Hard rules
Each one undid a real regression; the linked note has the reasoning, and `test:` names the check that fails when the rule is broken. A rule without one is held only by review: give it a check before adding prose.
- `AgentSessionWrapper.isRunning()` ORs in `inner.isIdle === false`; dropping it evicts wrappers mid-retry. test: `lib/idle-session-cap.test.mjs`. ([fork-sessions](docs/agents/fork-sessions.md))
- Never assign `agent.state.systemPrompt` (a getter since pi 0.86). Exact prompts go only through `lib/exact-system-prompt.ts`; do not add a second path. test: `lib/rpc-manager.test.mjs`. ([fork-tools-subagents](docs/agents/fork-tools-subagents.md))
- `useAgentSession`: keep the monotonic request ids, `fetchWithRetry` for the session load, `seedStreamingSnapshot()`, the render-phase scroll save, and the `sessionHookMountedRef` re-assert before `maintainEventsConnected()`. test: `components/useAgentSession-session-isolation.test.mjs`, `hooks/useAgentSession.test.mjs`, `hooks/useAgentSession.context-usage.test.mjs`. ([fork-sessions](docs/agents/fork-sessions.md))
- The composer sends exactly one `onSend` per submit; a second raw send restores the text into the box. test: `components/ChatInput.test.mjs`. ([fork-sessions](docs/agents/fork-sessions.md))
- Do not re-add the legacy `auto_compaction_*` event cases or a manual DeepSeek xhigh clamp. test: `hooks/useAgentSession.events-086.test.mjs`, `scripts/hard-rules.test.mjs`. ([fork-sessions](docs/agents/fork-sessions.md))
- `enabledModels`: never compare patterns as strings, never assume `provider/*` covers a provider, never rebuild the list from `getAvailable()`; every toggle is a minimal edit and only `resync` repairs entries. test: `lib/enabled-models.test.mjs`, `lib/enabled-models.property.test.mjs`, `lib/enabled-models-runtime.test.mjs`. ([fork-models](docs/agents/fork-models.md))
- Provider catalogs refresh over the network only when the user presses "Refresh catalog". test: `lib/model-catalog-refresh.test.mjs`. ([fork-models](docs/agents/fork-models.md))
- Credential deletes go through `removeStoredCredentialIfType()`, and both provider lists refresh after any auth change. test: `app/api/auth/api-key/[provider]/route.test.mjs`, `app/api/auth/logout/[provider]/route.test.mjs`, `components/ModelsConfig.test.mjs`. ([fork-models](docs/agents/fork-models.md))
- Built-in subagent profiles are switched off by name in `disabledBuiltIns`, never copied out to a `.md`; keep `SUBAGENT_NOTIFICATION_PREFIX` in code. test: `app/api/subagents/profiles/route.test.mjs`, `lib/subagent-extension.test.mjs`. ([fork-tools-subagents](docs/agents/fork-tools-subagents.md))
- Never give one iframe both `allow-scripts` and `allow-same-origin`; keep `SERVE_EXT_TO_MIME` in `getServeMime`. test: `scripts/hard-rules.test.mjs`, `lib/html-preview.test.mjs`, `app/api/files/stream-route.test.mjs`. ([fork-files-security](docs/agents/fork-files-security.md))
- Manual-code OAuth handshake tokens are `crypto.randomUUID()`. The auth throttle stays global, and its reset window stays longer than the max delay. test: `scripts/hard-rules.test.mjs`, `lib/auth-throttle.test.mjs`, `lib/auth-throttle.property.test.mjs`. ([fork-files-security](docs/agents/fork-files-security.md))
- No literal `homedir()` in session-scanner fs calls; use `userHome()`. test: `scripts/hard-rules.test.mjs`. ([fork-sessions](docs/agents/fork-sessions.md))
- Native-dialog routes (`/api/desktop/*`, `?type=import`) require the per-process desktop token; never a static token or User-Agent check. `read-images` derives its cap from `MAX_ATTACHED_IMAGES`. test: `app/api/desktop/routes.test.mjs`, `lib/desktop-api-contract.test.mjs`. ([fork-desktop](docs/agents/fork-desktop.md))
- Open local paths with `explorer.exe` on Windows, never `cmd.exe /C start`. test: `lib/open-in-file-manager.test.mjs`, `scripts/hard-rules.test.mjs`. ([fork-desktop](docs/agents/fork-desktop.md))
- Native popup menus are built in Rust (`show_popup_menu`); do not go back to the JS `Menu` API. test: `lib/desktop-menu.test.mjs`. ([fork-desktop](docs/agents/fork-desktop.md))
- `tauri-plugin-*` crates and `@tauri-apps/plugin-*` packages stay on the same minor; fix drift in `Cargo.lock`, never by pinning npm down. test: `scripts/release-workflows.test.mjs`. ([fork-desktop](docs/agents/fork-desktop.md))
- Window state flags are `SIZE | POSITION | MAXIMIZED`; never `VISIBLE` or `DECORATIONS`. test: `scripts/hard-rules.test.mjs`. ([fork-desktop](docs/agents/fork-desktop.md))
- After an SDK bump run `npm run desktop:prepare && npm run desktop:verify`; never hard-code a nested staging destination; keep all three Windows `node_modules` guards. test: `scripts/stage-package.test.mjs`, `scripts/windows-overwrite-install.test.mjs`. ([fork-desktop](docs/agents/fork-desktop.md))
- The staged payload must carry no `.pi/`, no `Bearer ak_`, no armoured private key and no `src-tauri/target` leftover: `outputFileTracingExcludes` is inert on Windows, so the load-bearing defence is the pre-trace cleanup plus the throwing scan in `scripts/prepare-desktop.mjs` (`scripts/packaged-payload.mjs`). test: `scripts/packaged-payload.test.mjs`. ([fork-desktop](docs/agents/fork-desktop.md))
- Layout: the center column contains topbar and chat; the right-panel block is a full-height sibling inside the outer row; no `paddingLeft: sidebarResizer.width` on the topbar. test: `components/AppShell.right-panel-row.test.mjs`. ([fork-ui](docs/agents/fork-ui.md))
- `SettingsPanel` keeps the `onBusyChange` guard so a desktop update cannot be dismissed mid-install. test: `components/SettingsPanel.test.mjs`. ([fork-ui](docs/agents/fork-ui.md))
- Chats own a server-created folder under the chat root (a new chat is requested with the root, never a path built in the browser); `workspaceKind` / `chatFolder` come from the server, and chats stay out of project trust / worktrees / project files / terminals / the right panel. Server policy keeps a chat off the shell, with file tools confined to its folder, `read` also opening skills and files the user named in their own message (read-only), MCP tools limited to those their server marks read-only, no extension tool the user has not allowed, and context-file-free, even for persisted sessions. Only the per-chat unlock (`pi-web:chat-unlock`, never on a network-exposed server) lifts that. Legacy chats (the old shared `chat-workspace` cwd) keep their old policy. test: `lib/chat-workspace-policy.test.mjs`. ([fork-chat-workspace](docs/agents/fork-chat-workspace.md))
- The Cloudflare tunnel's hostname is trusted only while the tunnel is online **and** a credential is present — a web password (`PI_WEB_PASSWORD` or the record Settings writes) **or** a paired phone's device token (`__Host-pi-remote`, sha256-only device table); `publicAccess.origin` is written on `online` and cleared on stop/failure, so hand-editing the settings file alone never widens the host allow-list. The two pairing paths (`/pair`, the pair API) are reachable without a session only when the Host is the tunnel's own, and the one-time secret/claimSecret is their credential. Keep `/health` free of anything but `{status,gatewayId}`. A device token never substitutes for a password when the tunnel has none — the tunnel still refuses to start without one. ([fork-public-access](docs/agents/fork-public-access.md))
- cloudflared ignores `HTTPS_PROXY`, so any proxied setup must run the loopback **proxy bridge** (`lib/public-access/cloudflare-proxy.ts`) and hand cloudflared `--no-prechecks` + one `--edge` per edge listener (+ `--quick-service` in quick mode); the child env still strips `*_proxy` so cloudflared cannot bypass the bridge and egress directly. The proof-of-arrival probe must take the **same** egress path (`ProxyAgent` from `resolveOutboundProxyUrl()`), or a working tunnel gets torn down as a "network" failure. Proxy credentials reach only the `Proxy-Authorization` handshake — never argv, child env or diagnostic text; diagnostic strings are sanitized for the tunnel token and proxy userinfo before they land. ([fork-public-access](docs/agents/fork-public-access.md))
- The cloudflared the Settings download needs is staged into the packaged server by `scripts/prepare-desktop.mjs` (`resources/server/scripts/`), and the downloaded binary lands in `~/.pi/agent/bin/cloudflared/`, never in the app's own resources — those can be read-only (macOS `.app`) and every upgrade rebuilds them. Never render a raw Node/stderr message as user copy: map the failure to an i18n code and keep the raw text in `title`. ([fork-public-access](docs/agents/fork-public-access.md))
- Fork UI copy lives in `lib/i18n/locale-plugins.ts` under `FORK_MESSAGE_PATCHES` (en / zh-CN / zh-TW), **not** in `lib/i18n/messages/*.ts` — those are pi-web's upstream locales and a merge overwrites them. A key present in only some locales renders its own name in the UI, so `lib/i18n/usage.test.mjs` and `registry.test.mjs` gate every `t()` call site. ([fork-ui](docs/agents/fork-ui.md))
- The plan-approval card must never write `plan.json` itself. `POST /api/teams/[team]/plan/approve` only delivers a prompt to the lead session, because a desktop-written approve misses `approvedSnapshot` and `isTeamExecutionApproved()` stays false, so the launch never starts. Approving does not auto-launch. The editable card saves through `PATCH` → `lib/agent-teams-plan-write.ts` instead (file lock, `expectedRevision` 409, graph validation, **state preserved** — saving a `review_pending` plan must not drop it back to `draft`, or the user has to submit again). Delivery must target `resolveTeamLeadSession(team)`, never `plan.sessionId`: both are the same `PI_SESSION_ID` placeholder. **This desktop always reviews before launch**: the `tool_call` hook in `lib/pi-extension-builtins.ts` rewrites `team_create.spawn` to `false` for the lead (plus the `team-plan-approval` prompt section); nothing may bypass the review, and members must not get either. **`spawn=false` means no member session exists yet**, so the plan card (which appears only when a session resolves to a team) depends on the lead marker that same extension writes on `team_create`'s `tool_result` → `writeDesktopLeadSession()` → `<team>/desktop-lead.json`; never repurpose `config.json`'s `leadSessionId` for this — pi-team's `incarnation()` requires it to equal the `PI_SESSION_ID` placeholder, and a real value makes every later `team_plan` call 404. `resolveLeadSessionId()` order is config-real → desktop marker → member-session reverse lookup. ([agent-teams-design](docs/agent-teams-design.md) §12.4)
- **Autopilot exception (scoped)**: with `autopilot.enabled` on (it is **on by default**), `lib/agent-teams-autopilot.ts` delivers the same approval prompt automatically, but only for sessions unattended work started (`pi-web:scheduled-run` / `pi-web:autofix`) and only once per plan revision. This is still a delivery to the lead, not a desktop-written approve — manual sessions keep the review gate and nothing writes `plan.json` here. Turning the switch off restores the plain review flow.
- **Autopilot dialogs (scoped)**: a blocking extension dialog (`select` / `confirm` / `input` / `editor`) in an autopilot session waits `AUTOPILOT_DIALOG_TIMEOUT_MS` (120 s, `lib/autopilot.ts`) and then takes the request's safe default — cancel / "no" / empty — so an unattended run never parks forever. An extension's own `timeout` always wins, and manual sessions still wait indefinitely. The marker list (`AUTOPILOT_SESSION_MARKERS`) lives in `lib/autopilot.ts`; `lib/agent-teams-autopilot.ts` re-exports it.
- The `/api/agent/running/events` heartbeat must stay a **real `data:` frame carrying the current snapshot** (never a bare SSE `:` comment, `app/api/agent/running/events/route.ts`), because the sidebar treats that stream as authoritative for running state: a half-open connection whose comments still flow would pin the last running set — and its spinner — on screen forever. The client's 75s silence watchdog (`components/SessionSidebar.tsx`, 2.5 × the 30s cadence) is what notices a half-open stream that `onerror`/`readyState === CLOSED` cannot. ([fork-sessions](docs/agents/fork-sessions.md))
- A team's `config.json` `leadSessionId` is `'unknown-session'` whenever pi-team runs in this server (it reads `process.env.PI_SESSION_ID`, which the process never sets). `findTeamBySession()` / `listTeams()` must therefore keep resolving the real lead from a member session's `pi-web:subagent` snapshot — without it the lead session shows no team strip and the workbench is unreachable. Tickets are not the only way a team finishes: `team_create`-only teams never write a ticket, so their phase must come from lifecycle + `accepted.jsonl`, never stay `forming` forever. ([agent-teams-design](docs/agent-teams-design.md), [agent-teams-upstream-defects](docs/agents/agent-teams-upstream-defects.md))
- On Windows the pi SDK's bash discovery only probes `%ProgramFiles%\Git` and PATH; keep `withWindowsBashFallback()` in both session assembly paths (`lib/rpc-manager.ts`, `lib/subagent-runtime.ts`), supplying `shellPath` **only when the SDK has none**. `lib/terminal-shells.ts` must walk git.exe's ancestors to find `<root>\bin\bash.exe` (Git for Windows also ships git.exe under `mingw64\bin`, and `win32.dirname()` collapses a drive path to `D:`). ([fork-desktop](docs/agents/fork-desktop.md))
- The composer Agent Team row mirrors cc-haha and must keep doing so: the global switch defaults **on** (`AGENT_TEAMS_ENABLED_DEFAULT`), the row is a per-message `armed` toggle that resets on send, and when the global switch is off the row **stays visible with no switch and leads to Settings** — only member sessions and Lean mode hide it. Turning it off must not make the feature disappear from the conversation. The global pref key is `pi-agent-teams-enabled-v2`: the pre-split key `pi-agent-teams-enabled` meant the per-message armed flag (old sends wrote `"false"` to it), so a leftover value there would read as "feature off" and must not be reused. **`armed` is remembered per session** (`armedBySession`, keyed by `agentTeamScopeKey()`: the session id, or `new:<cwd>` for a session that has no id yet), and switching sessions must **not** clear it — the user asked for exactly cc-haha's behaviour here: arm a session, switch away, come back, and it is still armed. Never key it on the composer's `draftKey` alone: a fresh new-session composer gets a new `draftId` on every "New task" click, which would drop the arming the user just set. ([agent-teams-design](docs/agent-teams-design.md))
- The packaged skills live in `builtin-skills/` and reach sessions only through `additionalForkSkillPaths()` (`lib/fork-skill-paths.ts`) — never wire one root directly at a call site, and keep them out of chat-only / Lean (the SDK's `noSkills` does not filter `additionalSkillPaths`). Adding a built-in skill is just a new directory with a `SKILL.md`; the `prepare-desktop.mjs` stage and its sentinel test need no edit, but the path is `process.cwd()`-derived, so packaging must stage it (see `builtin-skills/README.md`). They are read-only in the Skills panel on purpose: they sit in the app's resource directory, and approving a write would 403 or silently revert on upgrade.
- The network-proxy dispatcher swap must stay **graceful**: `installHttpDispatcher({ force: true })` calls `close()` on the replaced `EnvHttpProxyAgent`, never `destroy()` — the user can change the proxy mid-answer, and `destroy()` would cut the streaming response in half. `direct` mode must also keep writing `NO_PROXY=*`: clearing the proxy vars alone leaves an inherited `HTTPS_PROXY` in effect, which reads as "I chose direct and it still proxies". `EnvHttpProxyAgent` reads the two proxy URLs only in its constructor, which is why a settings change needs a new instance rather than a variable assignment. **A dispatcher alone reaches nothing**: Next's `patchFetch()` replaces `globalThis.fetch` with a wrapper over Node's built-in fetch (a different undici copy), so a configured proxy must also swap in `undici.fetch` (`applyGlobalFetchForProxy`) and restore it on direct — without that, a dead-port proxy still lets the market fetch succeed. Strip an inherited `NO_PROXY=*` before computing the list, or every proxied mode silently bypasses the proxy. ([fork-network-proxy](docs/agents/fork-network-proxy.md))
- A pinned (always-on) session is only protected while its `registerSessionLivenessProvider` registration exists, and that registry is **process-local**: a restart drops every registration. Both re-registration points must stay — `ensurePinnedRegistrations()` in `instrumentation-node.ts` (process level) and the `session_start` hook in `lib/pinned-sessions/extension.ts` (per session) — or pins silently stop working after a restart. The alignment is idempotent and must **not** release anything when the list file is unreadable (keeping a session alive a little longer beats evicting a pinned one). `bash_background` stays in `SHELL_TOOLS` in `lib/tool-approval/policy.ts`: it runs the same arbitrary shell command as `bash`, so leaving it out is an approval bypass, not a UI nit. A background job's terminal state is decided by whichever of exit / timeout / stop arrives first; a late `exit` must never overwrite a `stopped`. ([fork-super-agent](docs/agents/fork-super-agent.md))

---

### Two kinds of branching — don't confuse them
- **Fork** (Fork button on user message): creates a new independent `.jsonl` file (`parentSession` header field). In the sidebar it is a row of its own beside its source, marked with the fork glyph; only subagent runs and side chats nest under a row, folded by default (`lib/sidebar-session-nodes.ts`, `lib/sidebar-subagent-expansion.ts`, #237).
- **In-session branch** (Continue button / BranchNavigator): calls `navigate_tree` within the same file. Multiple entries share the same `parentId`. Switching between them calls `/api/sessions/[id]/context?leafId=`.

### Upstream merge sentinels (not the same "fork" as session fork)
This repo is a fork of `agegr/pi-web` and periodically merges upstream. `components/fork-extractions.test.mjs` guards the failure mode that a clean merge can still be wrong: code this fork *moved* to another file reappears at its origin, or a fork change is silently reverted. Git does not track cross-file moves, so neither shows up in `tsc`, eslint, or the upstream suite.

When one of those assertions fails, the default is to restore the behaviour, not to delete the assertion. A failure saying a marker is "absent from the origin but also from the extraction targets — it looks deleted, not moved" means the feature is probably gone: that is exactly how the project-picker filter box was found missing after a restyle had left every project past the 7-row cap unreachable. Risk levels live in `scripts/fork-ownership.json`; the reasoning is in `docs/ownership-boundaries.md`.

The third direction is `forbiddenMarkers` on a `FORK_FEATURES` entry: a region the *fork* deleted that upstream still ships. A clean merge re-adds it silently, so the entry asserts those strings stay absent from the file (the new-session branding header in `components/ChatWindow.tsx`, the sidebar header's theme toggle in `components/AppShell.tsx`, and the loopback-Host check in `app/api/open-in-explorer/route.ts`; the full list is the `forbiddenMarkers` entries in `components/fork-extractions.test.mjs`). A failure there means "put the removal back", never "drop the marker".

### Upstream merge decisions (standing rules)
Full per-merge reasoning (segments E, F, G, with what was adopted and what was declined) is in [merge-history.md](docs/merge-history.md). The rules that still bind a future merge:
- **Upstream owns SDK adaptation.** Exact system prompts go through `lib/exact-system-prompt.ts` (`before_agent_start`); the session list comes from `lib/session-list-scanner.ts`; MCP and Code mode run on ADR 0006's `builtin:*` extensions (`createMcpExtension()` is never passed as a bare inline factory) and `resolveActiveToolNames()` replaced `withExtensionTools()`. Do not re-add a second path for any of these.
- **Declined upstream UI stays declined**: the sidebar explorer and resizable session/explorer panes (`data-resize-handle="sidebar-sections"`), upstream's rewrites of `DirectoryPicker` and `SessionSearch` (the fork keeps and renders its own versions of both), `ChatMinimap`, `getSessionListIndices` windowing, the second mobile toolbar group, the topbar models/skills/settings quick-buttons, `ExtensionStatusBar` (the fork's `ExtensionStatusLine` replaces it). A merge that brings one back is re-introducing declined UI, not a test to satisfy.
- **Fork layers that must survive a merge**: `userHome()` routing instead of literal `homedir()`, models-config literal-key redaction, `resolveSessionReferences` in the send/queue paths, the monotonic request-id guards in `useAgentSession`, the project-tree sidebar with the full-height layout, desktop i18n and Settings sections.
- **`lib/startup-preferences.ts` stays deleted** (new-session model picks are session-scoped); `PUT /api/models/default` is the only writer of global defaults.
- **`package-lock.json` keeps the tauri plugin versions pinned to `src-tauri/Cargo.lock`**: restore HEAD's lock before `npm install --package-lock-only`, or the carets re-resolve and `scripts/release-workflows.test.mjs` fails.
- After a merge: `node scripts/upstream-css-baseline.mjs update <upstream-ref>` and `npm run drift`.

## Pi Session File Format

Location: `~/.pi/agent/sessions/<encoded-cwd>/<timestamp>_<uuid>.jsonl`

```jsonl
{"type":"session","version":3,"id":"<uuid>","timestamp":"...","cwd":"/path","parentSession":"/abs/path/to/parent.jsonl"}
{"type":"model_change","id":"<8hex>","parentId":null,"provider":"zenmux","modelId":"claude-sonnet-4-6","timestamp":"..."}
{"type":"message","id":"<8hex>","parentId":"<8hex>","message":{"role":"user","content":"..."}}
{"type":"message","id":"<8hex>","parentId":"<8hex>","message":{"role":"assistant","content":[...],...}}
{"type":"message","id":"<8hex>","parentId":"<8hex>","message":{"role":"toolResult","toolCallId":"...","content":[...]}}
{"type":"compaction","id":"<8hex>","parentId":"<8hex>","summary":"...","firstKeptEntryId":"<8hex>","tokensBefore":N}
{"type":"session_info","id":"...","parentId":"...","name":"user-defined name"}
```

`SessionContext.entryIds[]` parallels `messages[]`: each displayed message's `.jsonl` entry id, used for fork and navigate_tree.

## Styling: fork CSS lives only in `app/native-theme.css`

**UI consistency is mandatory (user requirement).** Every application menu, dropdown,
option picker and autocomplete popup must use the shared `.app-menu` surface and menu
tokens in `app/native-theme.css`. Form choices use `components/AppSelect.tsx`; do not
introduce raw `<select>` controls or OS-native application option menus. Preserve the
same palette, nested radii, inset, row spacing, selected/disabled states and focus
treatment in both themes. Use the existing design as the reference, consult the
sources in `docs/ui-menu-audit.md`, and inspect actual rendered states at desktop and
narrow widths before claiming visual consistency. System file/directory dialogs are
separate OS tasks. Run `node --test scripts/ui-menu-consistency.test.mjs` after menu work;
changes to shared choices also run `node e2e/option-controls.mjs`.

`app/globals.css` and `app/settings.css` are pi-web's and stay byte-identical to upstream — `scripts/upstream-css-baseline.test.mjs` fails on any edit. Put every fork rule in `app/native-theme.css` (imported last in `app/layout.tsx`); overrides of upstream rules that other theme rules must beat go in its "fork base layer" at the top. After an upstream merge run `node scripts/upstream-css-baseline.mjs update <upstream-ref>` (the sync workflow does). Layout of the theme file and the design intent to restore after a merge: `docs/native-theme.md`.

## CSS Variables (`app/globals.css`, re-tokened in `app/native-theme.css`)

```
--bg --bg-panel --bg-hover --bg-selected --border
--text --text-muted --text-dim
--accent --user-bg --tool-bg
--font-mono
```

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
