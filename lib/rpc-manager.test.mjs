import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { AgentSessionWrapper, resolveActiveToolNames, resolveTeamMemberIdentity } = await jiti.import("./rpc-manager.ts");
const { PRESET_FULL_MODIFIERS, PRESET_READ_ONLY } = await jiti.import("./tool-presets.ts");

// ── resolveActiveToolNames: modifier semantics (fixes 1f954a9's coding-tool wipeout) ──

const ALL_TOOLS = [
  "read", "bash", "powershell", "edit", "write", "grep", "find", "ls",
  "codemode", "tool_search", "mcp__docs__search",
].map((name) => ({ name, exposure: name.startsWith("mcp__") ? "direct" : "direct" }));

function stubSession({ defaultTools } = {}) {
  return {
    getAllTools: () => ALL_TOOLS,
    settingsManager: { getDefaultTools: () => defaultTools },
  };
}

test("full preset modifiers force all seven coding tools open even with the smaller default", () => {
  // 1f954a9 regression: modifiers used to be filtered against bare CODING_TOOL_NAMES,
  // silently leaving the session with no coding tools at all. Exact sets (not a size
  // bound, verifier-a): a broken implementation that activated every registered tool
  // (11 items) must fail both.
  const explicitDefault = resolveActiveToolNames(stubSession({ defaultTools: ["read", "bash", "edit", "write"] }), PRESET_FULL_MODIFIERS, []);
  assert.deepEqual(explicitDefault.sort(), ["bash", "edit", "find", "grep", "ls", "read", "write"].sort());

  // The SDK's base for a pure-modifier list when defaultTools is unset is its
  // DEFAULT_TOOL_NAMES constant — still exactly the 7 coding tools afterwards.
  const unsetDefault = resolveActiveToolNames(stubSession({ defaultTools: undefined }), PRESET_FULL_MODIFIERS, []);
  assert.deepEqual(unsetDefault.sort(), ["bash", "edit", "find", "grep", "ls", "read", "write"].sort());
});

test("bare-name selections keep their allowlist semantics", () => {
  const names = resolveActiveToolNames(
    stubSession({ defaultTools: ["read", "bash", "edit", "write"] }),
    PRESET_READ_ONLY,
    ["codemode"],
  );
  assert.deepEqual(names.sort(), ["codemode", "find", "grep", "ls", "read"].sort());
});

test("an empty selection still means all tools off (chat only)", () => {
  assert.deepEqual(resolveActiveToolNames(stubSession(), [], ["codemode"]), []);
});

test("carry still only contributes non-coding tools and survives modifier selections", () => {
  // (merged: an exact duplicate of this test existed until #49 — same name, same asserts.)
  const names = resolveActiveToolNames(
    stubSession({ defaultTools: undefined }),
    [...PRESET_FULL_MODIFIERS],
    ["codemode", "tool_search", "read", "mcp__docs__search"],
  );
  assert.ok(names.includes("codemode"));
  assert.ok(names.includes("tool_search"));
  assert.ok(names.includes("mcp__docs__search"));
  assert.ok(names.includes("bash"), "modifiers must add coding tools");
});

test("the modifier branch swaps the shell tool like the bare branch (#44②, #49②)", () => {
  // 补上 45a2a2d 的 message 声称但当时未落地的断言（#49② 更正）。The powershell
  // swap is gated to win32 by isPowerShellToolEnabled, so each platform gets
  // its own exact expectation — neither arm is skipped on CI.
  const powershellDefault = {
    getAllTools: () => ALL_TOOLS,
    settingsManager: { getDefaultTools: () => ["read", "powershell"] },
  };
  const swapped = resolveActiveToolNames(powershellDefault, [...PRESET_FULL_MODIFIERS], []);
  if (process.platform === "win32") {
    assert.deepEqual(swapped.sort(), ["edit", "find", "grep", "ls", "powershell", "read", "write"].sort());
  } else {
    // Off win32 the powershell defaultTools entry does not flip the shell.
    assert.deepEqual(swapped.sort(), ["bash", "edit", "find", "grep", "ls", "read", "write"].sort());
  }

  const defaultShell = resolveActiveToolNames(stubSession({ defaultTools: undefined }), [...PRESET_FULL_MODIFIERS], []);
  assert.deepEqual(defaultShell.sort(), ["bash", "edit", "find", "grep", "ls", "read", "write"].sort());
});

test("carry never leaks a coding tool even when one was carried (#44②, pins the :378 clause)", () => {
  // verifier-a's false-green probe: the `!codingToolNames.has(name)` clause in
  // resolveActiveToolNames is what stops a carried coding tool from slipping
  // through. `read`/`bash` sit in the selection itself (the +read/+bash
  // modifiers), so the discriminating case is powershell: it is NOT in the
  // selection (bash is the selected shell) and only carry could bring it in.
  const names = resolveActiveToolNames(
    stubSession({ defaultTools: undefined }),
    [...PRESET_FULL_MODIFIERS],
    ["codemode", "tool_search", "read", "bash", "powershell", "mcp__docs__search"],
  );
  assert.ok(!names.includes("powershell"), "a carried powershell must be dropped: not in the selection, coding tools never come from carry");
  // Duplicates are impossible either way (Set), so each coding tool appears once.
  for (const codingTool of ["read", "bash", "edit", "write", "grep", "find", "ls"]) {
    assert.equal(names.filter((name) => name === codingTool).length, 1, codingTool);
  }
});

test("chat-shaped bare inputs are unaffected by the modifier branch", () => {
  const chatSession = stubSession({ defaultTools: undefined });
  const names = resolveActiveToolNames(chatSession, ["read"], ["codemode"]);
  assert.deepEqual(names.sort(), ["codemode", "read"].sort());
});

test("get_tools preserves the SDK tool definition fields", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const getToolsSource = source.slice(
    source.indexOf('case "get_tools"'),
    source.indexOf('case "get_commands"'),
  );

  assert.match(getToolsSource, /\.getAllTools\(\)/);
  assert.match(getToolsSource, /\.\.\.t,/);
  assert.match(getToolsSource, /active: active\.has\(t\.name\)/);
});

test("every set_tools entry validates the selection (#44①)", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const setToolsSource = source.slice(
    source.indexOf('case "set_tools"'),
    source.indexOf('case "reload"'),
  );

  // The composer command must pass the same gate as startRpcSession and
  // setRpcSessionTools: a mixed bare+modifier list is rejected outright,
  // never silently stripped to its bare names.
  assert.match(setToolsSource, /validateSessionToolSelection\(command\.toolNames\)/);
  assert.doesNotMatch(setToolsSource, /as string\[\]/);
});

test("RPC session startup preloads extension-registered providers before restoring models", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const startupSource = source.slice(source.indexOf("export async function startRpcSession"));

  assert.match(startupSource, /createAgentSessionServices\(/);
  assert.match(startupSource, /createAgentSessionFromServices\(/);
  assert.doesNotMatch(startupSource, /await createAgentSession\(/);
});

test("normal and member sessions load the codemode, tool-search, and mcp built-ins; chat-only loads none", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const startupSource = source.slice(source.indexOf("export async function startRpcSession"));

  // A normal session gets the CLI's set; a resumed subagent session gets the member set
  // (codemode / tool-search / mcp / pi-lsp / pi-team) — but only when its snapshot recorded
  // member-extension tools, so a session created before that change keeps its old loadout
  // instead of silently gaining MCP servers on reopen. Chat-only loads neither.
  assert.match(
    startupSource,
    /const builtins = chatOnly \|\| lean \|\| sideChatTools\s*\? undefined\s*: subagentResources\s*\? snapshotWantsSubagentExtensions\(subagentResources\.tools\)\s*\? await createSubagentBuiltinExtensions\(\{\s*agentDir,\s*\.\.\.\(memberIdentity \? \{ teamIdentity: memberIdentity \} : \{\}\),\s*\}\)\s*: undefined\s*: await createPiWebBuiltinExtensions\(\{ agentDir \}\);/,
  );
  // Spread into the chat-workspace, the subagent and the normal-session factories, never
  // the chat-only branch. A chat loads the built-ins (MCP, codemode) but not the
  // read-only MCP policy, which belongs to a pinned tool selection.
  assert.equal(startupSource.match(/\.\.\.\(builtins\?\.extensions \?\? \[\]\)/g)?.length, 3);
  assert.ok(
    startupSource.indexOf("...(builtins?.extensions") > startupSource.indexOf("systemPrompt: chatWorkspacePrompt(chatFilesEnabled)"),
  );
  // The Read-only policy for MCP tools rides along with the MCP extension.
  assert.match(startupSource, /\.\.\.\(builtins\?\.extensions \?\? \[\]\),\s*createReadOnlyMcpPolicyExtension\(\),/);
  // The wrapper connects the host's servers before a prompt starts a run.
  assert.match(startupSource, /\.\.\.\(mcpHost \? \{ mcpHost \} : \{\}\),/);
});

test("lean mode narrows a project session without touching chats or subagents", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const subagentSource = await readFile(new URL("./subagent-runtime.ts", import.meta.url), "utf8");
  const hostSource = await readFile(new URL("./pi-team-host.ts", import.meta.url), "utf8");
  const startupSource = source.slice(source.indexOf("export async function startRpcSession"));

  // Project sessions only: a chat has its own policy extension, chat-only loads nothing anyway,
  // and a resumed subagent session is decided by its own snapshot.
  assert.match(startupSource, /const lean = !chatWorkspace && !chatOnly && !subagentResources && isLeanMode\(\);/);
  // The coding tools become the allow list, so extension and MCP tool names never even register.
  assert.match(startupSource, /if \(lean\) toolsOption = \[\.\.\.LEAN_TOOL_NAMES\];/);
  // Nothing else is loaded: no skills, no prompt templates, and no context files (the one
  // place lean differs from chat-only, which keeps them).
  assert.match(startupSource, /resourceLoaderOptions: lean\s*\? \{ \.\.\.LEAN_RESOURCE_LOADER_OPTIONS \}/);
  assert.match(startupSource, /const trustReloadOptions = lean\s*\? undefined/);
  // A member spawned while the switch is on goes lean instead of being opened up.
  assert.match(subagentSource, /const profile = request\.lean\s*\? \{/);
  // The member built-ins still load with lean as before, and the team identity
  // reaches the factory only for an actual member dispatch (backend-13: identity
  // injected unconditionally would let concurrent spawns cross contaminate).
  assert.match(
    subagentSource,
    /createSubagentBuiltinExtensions\(\{\s*agentDir,\s*lean: request\.lean === true,\s*\.\.\.\(\(request\.agentName \|\| request\.teamName\)\s*\? \{ teamIdentity: \{ agentName: request\.agentName, teamName: request\.teamName \} \}\s*: \{\}\),\s*\}\)/,
  );
  assert.match(hostSource, /isLeanMode\(\)\s*\?\s*\{ lean: true \}\s*:\s*\{ loadSkills: true, loadExtensions: true \}/);
});

test("built-in subagents persist their selected resource policy", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const subagentSource = await readFile(new URL("./subagent-runtime.ts", import.meta.url), "utf8");
  const startupSource = source.slice(source.indexOf("export async function startRpcSession"));

  assert.match(subagentSource, /SessionManager\.create\(parent\.cwd, undefined, \{ parentSession: parent\.sessionFile \}\)/);
  assert.match(subagentSource, /appendCustomEntry\(SUBAGENT_META_TYPE/);
  assert.match(subagentSource, /appendCustomEntry\(SUBAGENT_RESULT_TYPE/);
  assert.match(subagentSource, /dependencies\.registerSession\(inner, \{/);
  // The package-root argument scopes ext: overrides to configured packages (upstream 1.10);
  // loadSkills rides on the skills binding, and subagentToolOptions() is spread into
  // createAgentSessionFromServices. excludeTools lives in subagentToolOptions() (lib/subagents.ts).
  assert.match(subagentSource, /\.\.\.subagentExtensionLoaderOptions\(\{ \.\.\.profile, mcp: mcpEnabled \}, configuredPackageRoots\(childCwd, agentDir, settingsManager\)\)/);
  assert.match(subagentSource, /loadSkills: profile\.loadSkills/);
  assert.match(
    await readFile(new URL("./subagents.ts", import.meta.url), "utf8"),
    /excludeTools: string\[\] = \[\.\.\.SUBAGENT_CONTROL_TOOL_NAMES\]/,
  );
  assert.match(subagentSource, /\.\.\.subagentToolOptions\(\{ tools: activeTools, allExtensionTools, mcp: mcpEnabled \}\)/);
  assert.match(subagentSource, /withSubagentExtensionTools\(profile\.tools, extensionToolNames\)/);
  // Team members get the built-in extensions too (chat-only children do not: tools: none
  // loads no extensions, #1849), and their tool names go into the allow list
  // unconditionally: a subagent's tools are pinned at session creation, so a name the
  // built-ins register after the fact (MCP tools connect later) would never activate.
  // codemode rides its own switch, so the built-in names are filtered before the spread.
  assert.match(subagentSource, /\.\.\.\(memberBuiltins\?\.toolNames\.filter\(/);
  assert.match(subagentSource, /\.\.\.\(\(memberBuiltins\?\.mcpHost \?\? mcp\?\.mcpHost\)\s*\? \{ mcpHost: \(memberBuiltins\?\.mcpHost \?\? mcp\?\.mcpHost\)! \}/);
  assert.match(source, /\.\.\.\(options\?\.mcpHost \? \{ mcpHost: options\.mcpHost \} : \{\}\),/);
  assert.match(subagentSource, /resourceSnapshot:/);
  assert.match(startupSource, /readSubagentSessionResources\(/);
  assert.match(startupSource, /resourceLoaderOptions: lean\s*\?\s*\{ \.\.\.LEAN_RESOURCE_LOADER_OPTIONS \}\s*: subagentResources/);
  assert.match(startupSource, /appendSystemPrompt: subagentResources\.appendSystemPrompt/);
  assert.match(startupSource, /\.\.\.subagentExtensionLoaderOptions\(subagentResources, configuredPackageRoots\(sessionCwd, agentDir, settingsManager\)\)/);
  assert.match(startupSource, /loadSkills: subagentResources\.loadSkills/);
  assert.match(startupSource, /\? subagentToolOptions\(subagentResources\)/);
  assert.match(startupSource, /let toolsOption: string\[\] \| undefined;/);
  assert.match(source, /createSubagentController\(/);
  assert.match(source, /suppressCompletionNotifications: true/);
  assert.match(source, /suppressCompletionNotifications: Boolean\(subagentResources\)/);
  assert.match(startupSource, /createSubagentExtension\([\s\S]*?SUBAGENT_CONTROLLER\.extensionRuntime,[\s\S]*?\(\) => listSubagentProfiles\(sessionCwd\),[\s\S]*?isBuiltInSubagentsEnabled/);
  assert.match(startupSource, /preferPiWebSubagentExtension\(base\)/);
});

test("running snapshots expose sessions with suppressed completion notifications", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const runningRouteSource = await readFile(new URL("../app/api/agent/running/route.ts", import.meta.url), "utf8");
  const sessionsRouteSource = await readFile(new URL("../app/api/sessions/route.ts", import.meta.url), "utf8");
  const snapshotSource = source.slice(
    source.indexOf("export function getCompletionNotificationSuppressedRpcSessionIds"),
    source.indexOf("// ----------------------------------------------------------------------------", source.indexOf("export function getCompletionNotificationSuppressedRpcSessionIds")),
  );

  assert.match(snapshotSource, /session\.isRunning\(\) && session\.hasSuppressedCompletionNotifications\(\)/);
  assert.match(runningRouteSource, /completionNotificationSuppressedSessionIds: getCompletionNotificationSuppressedRpcSessionIds\(\)/);
  assert.match(sessionsRouteSource, /completionNotificationSuppressedSessionIds: getCompletionNotificationSuppressedRpcSessionIds\(\)/);
});

test("awaiting-input snapshots expose the running sessions parked on a blocking dialog", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const runningRouteSource = await readFile(new URL("../app/api/agent/running/route.ts", import.meta.url), "utf8");
  const sessionsRouteSource = await readFile(new URL("../app/api/sessions/route.ts", import.meta.url), "utf8");
  const wrapperSource = source.slice(
    source.indexOf("isAwaitingInput()"),
    source.indexOf("evictIfDiskAhead", source.indexOf("isAwaitingInput()")),
  );
  const snapshotSource = source.slice(
    source.indexOf("export function getAwaitingInputRpcSessionIds"),
    source.indexOf("export function getCompletionNotificationSuppressedRpcSessionIds"),
  );

  // A parked run is still running; only the methods the TUI waits on count, so a
  // notify or a status update never reads as awaiting input.
  assert.match(wrapperSource, /return this\.isRunning\(\) && this\.hasBlockingUiRequest\(\);/);
  assert.match(wrapperSource, /for \(const request of this\.pendingUiRequests\.values\(\)\) \{\s*if \(isBlockingExtensionUiRequest\(request as unknown as ExtensionUiRequest\)\) return true;/);
  // The typeof guard is the fork's hot-reload safety (a wrapper kept on globalThis predates the method).
  assert.match(snapshotSource, /typeof session\.isAwaitingInput === "function" && session\.isAwaitingInput\(\)\) ids\.add\(session\.sessionId \|\| sessionId\)/);
  // The sidebar's badge and its session-list fallback read the same poll.
  assert.match(runningRouteSource, /awaitingInputSessionIds: getAwaitingInputRpcSessionIds\(\)/);
  assert.match(sessionsRouteSource, /awaitingInputSessionIds: getAwaitingInputRpcSessionIds\(\)/g);
});

test("RPC session startup resolves and passes the SDK-native enabled model scope", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const startupSource = source.slice(source.indexOf("export async function startRpcSession"));
  const resolveIndex = startupSource.indexOf("resolveVisibleModels(");
  const createIndex = startupSource.indexOf("createAgentSessionFromServices(");

  assert.ok(resolveIndex >= 0);
  assert.ok(createIndex > resolveIndex);
  assert.match(startupSource, /selectInitialModelScope\(/);
  assert.match(startupSource, /scopedModels: \[\.\.\.scope\.scopedModels\]/);
  assert.match(startupSource, /model: startupModel/);
  assert.match(startupSource, /thinkingLevel: initial\.thinkingLevel/);
});

test("RPC session startup treats only sessions with messages as continuing", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const startupSource = source.slice(source.indexOf("export async function startRpcSession"));

  assert.match(
    startupSource,
    /const hasExistingMessages = branch\.some\(\(entry\) => entry\.type === "message" && entry\.message\.role !== "system"\)/,
  );
  assert.match(startupSource, /const initial = hasExistingMessages/);
  assert.match(startupSource, /getLatestModelChange\(branch as unknown as SessionEntry\[\]\)/);
  assert.match(startupSource, /model: startupModel/);
  assert.doesNotMatch(startupSource, /const initial = sessionFile/);
  assert.doesNotMatch(startupSource, /sessionManager\.buildSessionContext\(\)/);
});

test("RPC session startup opens an existing session file only once and trusts its cwd", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const startupSource = source.slice(source.indexOf("export async function startRpcSession"));
  const routeSource = await readFile(new URL("../app/api/agent/[id]/route.ts", import.meta.url), "utf8");
  const eventRouteSource = await readFile(new URL("../app/api/agent/[id]/events/route.ts", import.meta.url), "utf8");
  const autoNameRouteSource = await readFile(new URL("../app/api/sessions/[id]/auto-name/route.ts", import.meta.url), "utf8");

  assert.equal((startupSource.match(/SessionManager\.open\(/g) ?? []).length, 1);
  assert.match(startupSource, /const sessionCwd = sessionManager\.getCwd\(\)/);
  assert.match(startupSource, /projectTrustReloadOptions\(sessionCwd, agentDir\)/);
  assert.match(startupSource, /cwd: sessionCwd/);
  for (const route of [routeSource, eventRouteSource, autoNameRouteSource]) {
    assert.doesNotMatch(route, /SessionManager\.open\(/);
  }
});

test("RPC wrapper avoids per-chunk idle maintenance", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const startSource = source.slice(
    source.indexOf("  start(): void"),
    source.indexOf("  beginExtensionBinding"),
  );

  assert.match(startSource, /IDLE_RESET_EVENT_TYPES\.has\(event\.type\)/);
  assert.doesNotMatch(startSource, /subscribe\(\(event: AgentEvent\) => \{\s*this\.resetIdleTimer\(\)/);
});

test("RPC wrapper isolates event listener failures", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const emitSource = source.slice(
    source.indexOf("  private emit(event: AgentEvent)"),
    source.indexOf("  private resetIdleTimer"),
  );

  assert.match(emitSource, /for \(const listener of this\.listeners\)/);
  assert.match(emitSource, /try \{\s*listener\(event, seq\);/);
  assert.match(emitSource, /catch \(error\)/);
});

test("normal session teardown paths use graceful extension shutdown", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const deleteRouteSource = await readFile(new URL("../app/api/sessions/[id]/route.ts", import.meta.url), "utf8");
  const trustRouteSource = await readFile(new URL("../app/api/project-trust/route.ts", import.meta.url), "utf8");
  const idleSource = source.slice(
    source.indexOf("  private resetIdleTimer"),
    source.indexOf("  private persistBashOnlySession"),
  );
  const forkSource = source.slice(
    source.indexOf('case "fork"'),
    source.indexOf('case "clone"'),
  );
  const cloneSource = source.slice(
    source.indexOf('case "clone"'),
    source.indexOf('case "navigate_tree"'),
  );
  const replacementShutdownSource = source.slice(
    source.indexOf("  private async shutdownAfterSessionReplacement"),
    source.indexOf("  async send("),
  );

  assert.match(idleSource, /this\.shutdown\(\)/);
  assert.match(replacementShutdownSource, /await this\.shutdown\(\)/);
  assert.match(forkSource, /shutdownAfterSessionReplacement\("fork"\)/);
  assert.match(cloneSource, /shutdownAfterSessionReplacement\("clone"\)/);
  assert.match(deleteRouteSource, /await getRpcSession\(id\)\?\.shutdown\(\)/);
  assert.match(trustRouteSource, /await destroyRpcSessionsForCwd\(result\.cwd\)/);
});

test("clone copies the requested leaf into a child session", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const cloneSource = source.slice(
    source.indexOf('case "clone"'),
    source.indexOf('case "navigate_tree"'),
  );

  assert.match(cloneSource, /typeof command\.leafId === "string"/);
  assert.match(cloneSource, /branchHasAssistant/);
  assert.match(cloneSource, /createBranchedSession\(leafId\)/);
  assert.match(cloneSource, /cacheSessionPath\(newSessionId, clonedPath\)/);
  assert.match(cloneSource, /invalidateSessionListCache\(\)/);
  assert.match(cloneSource, /return \{ cancelled: false, newSessionId \}/);
});

test("fork_branch copies the selected assistant entry without replacing the source session", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-quoted-branch-"));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  const manager = SessionManager.create(root, sessionDir);
  manager.appendMessage({ role: "user", content: "source prompt", timestamp: Date.now() });
  manager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "selected response" }],
    api: "test",
    provider: "test",
    model: "test",
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  });
  const selectedEntryId = manager.getLeafId();
  const sourceFile = manager.getSessionFile();
  let forkedFile;
  let disposed = false;
  const wrapper = new AgentSessionWrapper({
    sessionId: manager.getSessionId(),
    sessionFile: sourceFile,
    sessionManager: manager,
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    extensionRunner: {},
    agent: { state: {} },
    dispose() { disposed = true; },
  });

  try {
    const result = await wrapper.send({ type: "fork_branch", entryId: selectedEntryId });
    const sessions = await SessionManager.list(root, sessionDir);
    const forkedInfo = sessions.find((session) => session.id === result.newSessionId);
    assert.ok(forkedInfo);
    forkedFile = forkedInfo.path;
    assert.equal(SessionManager.open(forkedFile, sessionDir).getLeafId(), selectedEntryId);
    assert.equal(manager.getLeafId(), selectedEntryId);
    assert.equal(disposed, false);
  } finally {
    wrapper.destroy();
    if (forkedFile) await unlink(forkedFile);
    if (sourceFile) await unlink(sourceFile);
    await rm(sessionDir, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
});

test("fork before the first message persists a reopenable message-free child session", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-root-fork-"));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  const manager = SessionManager.create(root, sessionDir);
  const settingsEntryId = manager.appendModelChange("test", "test-model");
  const firstEntryId = manager.appendMessage({ role: "user", content: "source prompt", timestamp: Date.now() });
  manager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "source response" }],
    api: "test",
    provider: "test",
    model: "test",
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  });
  const sourceFile = manager.getSessionFile();
  let forkedFile;
  const wrapper = new AgentSessionWrapper({
    sessionId: manager.getSessionId(),
    sessionFile: sourceFile,
    sessionManager: manager,
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    extensionRunner: { emit: async () => {} },
    agent: { state: {} },
    dispose() {},
    getBranch: () => [],
  });

  try {
    const result = await wrapper.send({ type: "fork", entryId: firstEntryId });
    const sessions = await SessionManager.list(root, sessionDir);
    const forkedInfo = sessions.find((session) => session.id === result.newSessionId);
    assert.ok(forkedInfo);
    forkedFile = forkedInfo.path;

    const forked = SessionManager.open(forkedFile, sessionDir);
    assert.equal(forked.getHeader().parentSession, sourceFile);
    assert.equal(forked.getLeafId(), settingsEntryId);
    assert.deepEqual(forked.getEntries(), [manager.getEntry(settingsEntryId)]);
  } finally {
    wrapper.destroy();
    if (forkedFile) await unlink(forkedFile);
    if (sourceFile) await unlink(sourceFile);
    await rm(sessionDir, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
});

function assistantFixture(text) {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "test",
    provider: "test",
    model: "test",
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

test("fork and fork_branch copy finished entries while the source keeps running", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-running-fork-"));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  const manager = SessionManager.create(root, sessionDir);
  const firstUserId = manager.appendMessage({ role: "user", content: "first prompt", timestamp: Date.now() });
  const firstAssistantId = manager.appendMessage(assistantFixture("first response"));
  // The turn the agent is still running: its user message is already on disk.
  const runningUserId = manager.appendMessage({ role: "user", content: "running prompt", timestamp: Date.now() });
  const sourceFile = manager.getSessionFile();
  const sourceBefore = await readFile(sourceFile, "utf8");
  const forkedFiles = [];
  let disposed = false;
  let shutdownEvents = 0;
  const wrapper = new AgentSessionWrapper({
    sessionId: manager.getSessionId(),
    sessionFile: sourceFile,
    sessionManager: manager,
    isStreaming: true,
    isCompacting: false,
    isBashRunning: false,
    extensionRunner: { emit: async () => { shutdownEvents += 1; } },
    agent: { state: {} },
    dispose() { disposed = true; },
  });

  try {
    const forked = await wrapper.send({ type: "fork", entryId: runningUserId });
    const branched = await wrapper.send({ type: "fork_branch", entryId: firstAssistantId });
    const sessions = await SessionManager.list(root, sessionDir);
    for (const result of [forked, branched]) {
      const info = sessions.find((session) => session.id === result.newSessionId);
      assert.ok(info);
      forkedFiles.push(info.path);
      const child = SessionManager.open(info.path, sessionDir);
      assert.equal(child.getHeader().parentSession, sourceFile);
      assert.equal(child.getLeafId(), firstAssistantId);
      assert.deepEqual(child.getEntries().map((entry) => entry.id), [firstUserId, firstAssistantId]);
    }

    assert.equal(wrapper.isAlive(), true);
    assert.equal(disposed, false);
    assert.equal(shutdownEvents, 0);
    assert.equal(manager.getLeafId(), runningUserId);
    assert.equal(await readFile(sourceFile, "utf8"), sourceBefore);
  } finally {
    wrapper.destroy();
    for (const file of forkedFiles) await unlink(file);
    await unlink(sourceFile);
    await rmdir(sessionDir);
    await rmdir(root);
  }
});

test("fork refuses a running shell command and a source not yet written to disk", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-unsaved-fork-"));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  const manager = SessionManager.create(root, sessionDir);
  manager.appendModelChange("test", "test-model");
  // pi 0.99 writes the file at the first user message. Remove it to exercise
  // the missing-on-disk error without relying on the old flush behavior.
  const userId = manager.appendMessage({ role: "user", content: "first prompt", timestamp: Date.now() });
  const sourceFile = manager.getSessionFile();
  await unlink(sourceFile);
  const inner = {
    sessionId: manager.getSessionId(),
    sessionFile: manager.getSessionFile(),
    sessionManager: manager,
    isStreaming: true,
    isCompacting: false,
    isBashRunning: true,
    extensionRunner: {},
    agent: { state: {} },
    dispose() {},
  };
  const wrapper = new AgentSessionWrapper(inner);

  try {
    await assert.rejects(
      wrapper.send({ type: "fork", entryId: userId }),
      /Cannot fork while a shell command is running/,
    );
    await assert.rejects(
      wrapper.send({ type: "fork_branch", entryId: userId }),
      /Cannot fork while a shell command is running/,
    );

    inner.isBashRunning = false;
    await assert.rejects(
      wrapper.send({ type: "fork", entryId: userId }),
      /has not been saved yet/,
    );
    await assert.rejects(
      wrapper.send({ type: "fork_branch", entryId: userId }),
      /has not been saved yet/,
    );
    assert.equal(wrapper.isAlive(), true);
    assert.deepEqual(await readdir(sessionDir), []);
  } finally {
    wrapper.destroy();
    await rm(root, { recursive: true, force: true });
  }
});

test("session replacement rejects active work and clone writes one reopenable child", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-clone-"));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  const manager = SessionManager.create(root, sessionDir);
  manager.appendMessage({ role: "user", content: "clone fixture", timestamp: Date.now() });
  manager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "fixture response" }],
    api: "test",
    provider: "test",
    model: "test",
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  });
  const cloneLeafId = manager.getLeafId();
  manager.appendSessionInfo("source-only metadata");

  const sourceFile = manager.getSessionFile();
  let clonedFile;
  let releaseModelRefresh;
  let signalModelRefresh;
  const modelRefreshStarted = new Promise((resolve) => { signalModelRefresh = resolve; });
  const modelRefreshHeld = new Promise((resolve) => { releaseModelRefresh = resolve; });
  let releaseShutdown;
  let signalShutdown;
  const shutdownStarted = new Promise((resolve) => { signalShutdown = resolve; });
  const shutdownHeld = new Promise((resolve) => { releaseShutdown = resolve; });
  let finishPrompt;
  const wrapper = new AgentSessionWrapper({
    sessionId: manager.getSessionId(),
    sessionFile: sourceFile,
    sessionManager: manager,
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    prompt: (_message, options) => new Promise((resolve) => {
      finishPrompt = resolve;
      options.preflightResult?.("started");
    }),
    modelRuntime: {
      getModel: () => undefined,
      refresh: async () => {
        signalModelRefresh();
        await modelRefreshHeld;
      },
    },
    extensionRunner: {
      emit: async () => {
        signalShutdown();
        await shutdownHeld;
        throw new Error("fixture shutdown failure");
      },
    },
    agent: { state: {} },
    dispose() {},
  });

  try {
    const modelChange = wrapper.send({ type: "set_model", provider: "test", modelId: "missing" });
    await modelRefreshStarted;
    await assert.rejects(
      wrapper.send({ type: "clone" }),
      /Cannot clone while another session command is running/,
    );
    releaseModelRefresh();
    await assert.rejects(modelChange, /Model not found/);

    await wrapper.send({ type: "prompt", message: "keep this run active" });
    await assert.rejects(
      wrapper.send({ type: "clone", leafId: cloneLeafId }),
      /Cannot clone while the session is running/,
    );
    assert.ok(finishPrompt);
    finishPrompt();
    await new Promise((resolve) => setImmediate(resolve));

    const firstClone = wrapper.send({ type: "clone", leafId: cloneLeafId });
    await shutdownStarted;
    await assert.rejects(
      wrapper.send({ type: "clone" }),
      /Session is being copied to a new session/,
    );
    let shutdownErrorLog = "";
    const originalConsoleError = console.error;
    console.error = (...args) => { shutdownErrorLog = args.join(" "); };
    let result;
    try {
      releaseShutdown();
      result = await firstClone;
    } finally {
      console.error = originalConsoleError;
    }
    assert.match(shutdownErrorLog, /clone succeeded, but source session shutdown failed/);

    const sessions = await SessionManager.list(root, sessionDir);
    const clonedInfo = sessions.find((session) => session.id === result.newSessionId);
    assert.ok(clonedInfo);
    clonedFile = clonedInfo.path;

    const cloned = SessionManager.open(clonedFile, sessionDir);
    assert.equal(cloned.getHeader().parentSession, sourceFile);
    assert.equal(cloned.getLeafId(), cloneLeafId);
    assert.deepEqual(cloned.buildSessionContext().messages, manager.buildSessionContext().messages);
  } finally {
    wrapper.destroy();
    if (clonedFile) await unlink(clonedFile);
    if (sourceFile) await unlink(sourceFile);
    await rm(sessionDir, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
});

test("cancelled session replacement releases its lock", async () => {
  const manager = SessionManager.inMemory(tmpdir());
  let autoRetryEnabled = false;
  const wrapper = new AgentSessionWrapper({
    sessionId: manager.getSessionId(),
    sessionManager: manager,
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    setAutoRetryEnabled: (enabled) => { autoRetryEnabled = enabled; },
    extensionRunner: {},
    agent: { state: {} },
    dispose() {},
  });

  try {
    assert.deepEqual(await wrapper.send({ type: "fork", entryId: "missing" }), { cancelled: true });
    await wrapper.send({ type: "set_auto_retry", enabled: true });
    assert.equal(autoRetryEnabled, true);
  } finally {
    wrapper.destroy();
  }
});

test("clone cancels an assistant-free branch without creating a file", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-clone-empty-"));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  const manager = SessionManager.create(root, sessionDir);
  manager.appendMessage({ role: "user", content: "no assistant yet", timestamp: Date.now() });
  const sourceFile = manager.getSessionFile();
  const wrapper = new AgentSessionWrapper({
    sessionId: manager.getSessionId(),
    sessionFile: sourceFile,
    sessionManager: manager,
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    extensionRunner: { emit: async () => {} },
    agent: { state: {} },
    dispose() {},
    getBranch: () => [],
  });

  try {
    assert.deepEqual(await wrapper.send({ type: "clone" }), { cancelled: true });
  } finally {
    wrapper.destroy();
    await rm(root, { recursive: true, force: true });
  }
});

test("new-session route applies model scope during construction instead of follow-up commands", async () => {
  const source = await readFile(new URL("../app/api/agent/new/route.ts", import.meta.url), "utf8");
  const contract = await readFile(new URL("./new-session-contract.ts", import.meta.url), "utf8");
  const adapter = await readFile(new URL("./new-session-runtime.ts", import.meta.url), "utf8");

  assert.match(source, /parseNewSessionRequest\(read\.body\)/);
  assert.match(source, /newSessionStarter\.start\(request\)/);
  assert.match(contract, /initialModel: \{ provider, modelId \}/);
  assert.match(adapter, /startRpcSession\(tempKey, "", cwd, \{[\s\S]*?\{ initialModel \}[\s\S]*?\{ thinkingLevel \}/);
  for (const caller of [source, adapter]) {
    assert.doesNotMatch(caller, /session\.send\(\{ type: "set_model"/);
    assert.doesNotMatch(caller, /session\.send\(\{ type: "set_thinking_level"/);
  }
  assert.match(adapter, /projectNewSessionStartState\(await session\.send\(\{ type: "get_state" \}\)\)/);
  assert.match(contract, /provider: model\.provider, modelId: model\.id/);
  assert.match(contract, /thinkingLevel: value\.thinkingLevel/);
  assert.match(source, /\.\.\.session\.state/);
});

test("prompt routes mark only preflight failures as rejected", async () => {
  const existingRoute = await readFile(new URL("../app/api/agent/[id]/route.ts", import.meta.url), "utf8");
  const newRoute = await readFile(new URL("../app/api/agent/new/route.ts", import.meta.url), "utf8");

  for (const source of [existingRoute, newRoute]) {
    assert.match(source, /let promptAccepted = false/);
    assert.match(source, /await .*\.send\(/);
    assert.match(source, /promptAccepted = .*\.type === "prompt"/);
    assert.match(source, /commandType === "prompt" && !promptAccepted/);
  }
});

test("exact prompts are sent through before_agent_start instead of the SDK prompt state", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const subagentSource = await readFile(new URL("./subagent-runtime.ts", import.meta.url), "utf8");
  const startupSource = source.slice(source.indexOf("export async function startRpcSession"));
  const promptSource = source.slice(
    source.indexOf('case "prompt"'),
    source.indexOf('case "abort"'),
  );

  // Pi 0.86 replays agent.state.systemPrompt from the transcript: assigning it throws,
  // and the loop's request context no longer carries a systemPrompt field.
  assert.doesNotMatch(source, /state\.systemPrompt =/);
  assert.doesNotMatch(source, /prepareNextTurnWithContext/);
  assert.doesNotMatch(subagentSource, /state\.systemPrompt =/);
  assert.match(startupSource, /const exactSystemPromptExtension = createExactSystemPromptExtension\(\(\) => exactSystemPromptRef\.current\?\.\(\)\)/);
  assert.match(startupSource, /exactSystemPromptRef\.current = exactSystemPrompt;/);
  assert.match(
    startupSource,
    /\.\.\.CHAT_ONLY_RESOURCE_LOADER_OPTIONS,[\s\S]*?extensionFactories: \[exactSystemPromptExtension\]/,
  );
  assert.match(startupSource, /noContextFiles: true,\s*systemPrompt: chatWorkspacePrompt\(chatFilesEnabled, \{ folder: chatFolder, unlocked: chatUnlocked \}\)/);
  assert.match(startupSource, /\.\.\.\(usesExactSystemPrompt \? \[exactSystemPromptExtension\] : \[\]\)/);
  assert.match(subagentSource, /extensionFactories: \[[\s\S]*?\.\.\.\(memberBuiltins\?\.extensions \?\? \[\]\),/);
  // The spawn path delegates its exact prompt to the shared skills binding (its
  // before_agent_start projection, pi 1.9 codemode-aware) and the loader options; the
  // wrapper's per-run exactSystemPrompt callback (registerSession) carries it.
  assert.match(subagentSource, /exactSystemPrompt: promptPlan\.exactSystemPrompt,\r?\n\s*\}\);/);
  assert.match(subagentSource, /\.\.\.subagentPromptLoaderOptions\(\{\r?\n\s*appendSystemPrompt,\r?\n\s*exactSystemPrompt: promptPlan\.exactSystemPrompt,\r?\n\s*\}\)/);
  assert.match(subagentSource, /exactSystemPrompt: skillsBinding\.getExactSystemPrompt \}/);
  assert.doesNotMatch(promptSource, /requestedToolNames/);
});

test("RPC session startup never writes the global model defaults", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const startupSource = source.slice(source.indexOf("export async function startRpcSession"));

  // A model picked for one chat is session-scoped, as in the TUI. Saving a
  // default is its own request (PUT /api/models/default).
  assert.doesNotMatch(startupSource, /setDefaultModelAndProvider\(|setDefaultThinkingLevel\(/);
  assert.doesNotMatch(source, /startup-preferences/);
});

test("custom extension UI receives the fixed headless terminal facade", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const customUiSource = source.slice(
    source.indexOf("private requestExtensionCustomUi"),
    source.indexOf("private requestExtensionUi"),
  );

  assert.match(customUiSource, /createHeadlessCustomUiTui\(/);
  assert.match(customUiSource, /width,/);
});

test("headless theme supplies Pi 0.84's required background fallback", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  // The headless Theme's required background fallback is built in extension-ui-theme.ts
  // (rpc-manager imports initTheme), now typed through the local ThemeArgs alias.
  assert.match(
    await readFile(new URL("./extension-ui-theme.ts", import.meta.url), "utf8"),
    /\{ selectedBg: "" \} as ThemeArgs\[1\]/,
  );
});

test("reloading a session invalidates the models cache", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const reloadSource = source.slice(
    source.indexOf('case "reload"'),
    source.indexOf('case "abort_compaction"'),
  );

  assert.match(reloadSource, /await this\.inner\.reload\(\)/);
  assert.match(reloadSource, /await this\.inner\.reload\(\);[\s\S]*?invalidateModelsCache\(\)/);
});

test("normal sessions restore persisted tool selections before loading resources", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const startupSource = source.slice(source.indexOf("export async function startRpcSession"));
  const registrationSource = source.slice(
    source.indexOf("function registerRpcWrapper"),
    source.indexOf("const SUBAGENT_CONTROLLER"),
  );

  assert.match(startupSource, /readSessionToolSelection\(sessionEntries\)/);
  assert.match(
    startupSource,
    /const pinnedToolNames = chatWorkspace\s*\?\s*undefined\s*:\s*subagentResources\?\.tools \?\? persistedToolNames \?\? requestedToolNames/,
  );
  assert.match(startupSource, /!chatWorkspace && !subagentResources && persistedToolNames === undefined && requestedToolNames !== undefined/);
  assert.match(startupSource, /appendSessionToolSelection\(sessionManager, requestedToolNames\)/);
  assert.ok(startupSource.indexOf("const chatOnly") < startupSource.indexOf("createAgentSessionServices("));
  assert.match(
    startupSource,
    /chatOnly\s*\?\s*\{\s*\.\.\.CHAT_ONLY_RESOURCE_LOADER_OPTIONS/,
  );
  // ADR 0006: the codemode, tool-search and mcp built-ins load under their CLI
  // names (builtin:<name>) through createPiWebBuiltinExtensions, with the
  // per-session MCP host deciding which servers connect.
  assert.match(startupSource, /createPiWebBuiltinExtensions\(\{ agentDir \}\)/);
  assert.match(startupSource, /const trustReloadOptions = lean\s*\? undefined\s*: subagentResources[\s\S]*?subagentLoadsResources[\s\S]*?chatOnly \|\| chatWorkspace\s*\? undefined\s*: projectTrustReloadOptions\(sessionCwd, agentDir\)/);
  assert.match(registrationSource, /if \(!wrapper\.isChatOnly\(\)\) wrapper\.beginExtensionBinding\(\)/);
});

test("crossing the Chat-only boundary persists and rebuilds the wrapper", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const switchSource = source.slice(
    source.indexOf("export async function setRpcSessionTools"),
    source.indexOf("export function getRunningRpcSessionIds"),
  );

  assert.match(switchSource, /!hasCurrentResourcePolicy\s*\|\| existing\.isChatOnly\(\) !== \(toolNames\.length === 0\)/);
  assert.match(switchSource, /appendSessionToolSelection\(existing\.inner\.sessionManager, toolNames\)/);
  assert.match(switchSource, /await existing\.shutdown\(\)/);
  assert.match(switchSource, /__recreate__\$\{randomUUID\(\)\}/);
  assert.match(switchSource, /sessionId: started\.realSessionId/);
});

test("a resumed member session resolves and passes its team identity", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const startupSource = source.slice(source.indexOf("export async function startRpcSession"));

  // The restore path used to call createSubagentBuiltinExtensions({ agentDir }) with no
  // teamIdentity, so a member session reopened from the UI lost PI_AGENT_NAME/PI_TEAM_NAME
  // and pi-team took it for the lead. It must reverse-look-up the identity by sessionId and
  // pass it, exactly like the spawn path in lib/subagent-runtime.ts.
  assert.match(startupSource, /const memberIdentity = subagentResources \? await resolveTeamMemberIdentity\(sessionId\) : undefined;/);
  assert.match(startupSource, /\.\.\.\(memberIdentity \? \{ teamIdentity: memberIdentity \} : \{\}\),/);
});

test("resolveTeamMemberIdentity reverse-looks-up the raw team name and the member name", async () => {
  const teamsDir = await mkdtemp(join(tmpdir(), "pi-web-team-identity-"));
  const previous = process.env.PI_TEAM_DIR;
  process.env.PI_TEAM_DIR = teamsDir;
  try {
    // A Chinese team name sanitizes to the directory "---"; the identity must carry the
    // RAW config.name ("前端队"), never the slug — that is what pi-team's team_create passes
    // as PI_TEAM_NAME.
    await mkdir(join(teamsDir, "---"), { recursive: true });
    await writeFile(join(teamsDir, "---", "config.json"), JSON.stringify({
      name: "前端队",
      leadSessionId: "lead-session",
      members: [{ name: "team-lead" }, { name: "w1", sessionId: "member-session" }],
    }));
    // A team whose member sessionId only lives in lifecycle.json (the team_create spawn path).
    await mkdir(join(teamsDir, "beta"), { recursive: true });
    await writeFile(join(teamsDir, "beta", "config.json"), JSON.stringify({
      name: "beta-team", leadSessionId: "other-lead", members: [],
    }));
    await writeFile(join(teamsDir, "beta", "lifecycle.json"), JSON.stringify({
      version: 1, members: { w2: { name: "w2", status: "idle", updatedAt: 0, sessionId: "lifecycle-session" } },
    }));

    assert.deepEqual(await resolveTeamMemberIdentity("member-session"), { agentName: "w1", teamName: "前端队" });
    assert.deepEqual(await resolveTeamMemberIdentity("lifecycle-session"), { agentName: "w2", teamName: "beta-team" });
    // Not a member: a lead session or an unknown id injects nothing (never guess).
    assert.equal(await resolveTeamMemberIdentity("lead-session"), undefined);
    assert.equal(await resolveTeamMemberIdentity("nobody"), undefined);
  } finally {
    if (previous === undefined) delete process.env.PI_TEAM_DIR;
    else process.env.PI_TEAM_DIR = previous;
    await rm(teamsDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

