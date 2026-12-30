/**
 * Linux native-development acceptance, deliberately not packaging.
 * CI compiles the actual independent overlay, then launches the real Tauri
 * WebView under Xvfb + D-Bus against a local fixture. No Next app, external
 * provider, real account, signing material or persistent user data is used.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes, createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, readFile, readdir, rm, access } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  independentDataRoot, independentEnvironment, independentIdentifier,
  independentPort, prepareIndependentStorage,
} from "./independent-dev.mjs";

const checkout = fileURLToPath(new URL("../", import.meta.url));
const projection = JSON.stringify({
  schemaVersion: 1, teamId: "native-smoke-fixture", incarnationId: null, revision: null, workers: [],
});
const queryFrame = {
  schemaVersion: 1, kind: "projection", requestId: "native-query",
  teamId: "native-probe-team", incarnationId: "native-probe-incarnation", minimumRevision: 2,
};
const expectedQuery = {
  schemaVersion: 1, requestId: "native-query", status: "ok",
  projection: {
    schemaVersion: 1, teamId: "native-probe-team", incarnationId: "native-probe-incarnation", revision: 2,
    workers: [{
      workerId: "native-probe-worker", taskId: "native-probe-task", assignmentId: "native-probe-assignment",
      attemptId: "native-probe-attempt", delivery: "pending", host: "unknown", activity: "unknown",
      resultId: null, acceptance: "unknown", reviewerId: null,
    }],
  },
};
// This independent fixture is also checked byte-for-semantic-byte against
// the real standalone Rust actor probe. It does not modify the old v1 wire.
const commandFixture = JSON.parse(readFileSync(new URL("../src-tauri/crates/team-store/tests/fixtures/native-command-probe-v1.json", import.meta.url), "utf8"));
const commandFrame = commandFixture.request;
export const expectedCommandReceipt = commandFixture.expected;
// The V2 smoke verifies the full canonical plan/chain receipt, not a V1
// projection or a success flag. Pin the separately reviewed fixture head.
const v2Fixture = JSON.parse(readFileSync(new URL("../tests/fixtures/synthetic-v2-replay-receipts.json", import.meta.url), "utf8"));
const finalV2 = v2Fixture.cases.find((entry) => entry.revision === 9 && entry.headSha256 === "89825b6e4df07de3d82ff4b9742129fc1b1c4b93ca6e94b0c9fbac9aea23e000");
assert.ok(finalV2);
const v2Request = {
  schemaVersion: 2, kind: "synthetic-v2-command-rehearsal", requestId: "native-v2-q",
  fixtureId: "fixture-v2-dag", teamId: "fixture-v2-dag:v2-team", incarnationId: "fixture-v2-dag:v2-inc:round10",
  planSha256: "e07e8362d4e2f6b1b58d3351c0d03131ad9c6b6a614535a12c9c503e48f3d97e",
};
assert.equal(v2Fixture.planSha256, v2Request.planSha256);
export const expectedV2Receipt = {
  result: { status: "reply", requestId: v2Request.requestId, serialized: finalV2.receiptJson },
  wrongSchema: { status: "rejected", code: "invalid_frame" },
  wrongScope: { status: "rejected", code: "scope_mismatch" },
  path: { status: "rejected", code: "invalid_frame" },
  commands: { status: "rejected", code: "invalid_frame" },
  oversize: { status: "rejected", code: "frame_too_large" },
};
const sessionRequest = {
  schemaVersion: 2, kind: "synthetic-v2-session-rehearsal", requestId: "native-session-q",
  fixtureId: "fixture-ingress-dag", teamId: "fixture-ingress-dag:v2-team",
  incarnationId: "fixture-ingress-dag:v2-inc:review-01",
  planSha256: "8752a1581a149760b527ba45a3e062400e5342429ff277d8269635d3a14e6c79",
  reviewedSnapshotSha256: "d1aaf9d41c935e9b2866966ffe17113e73a83ea5b01e85c9e7ea0b40025cf202",
};
const sessionFixture = JSON.parse(readFileSync(new URL("../tests/fixtures/synthetic-v2-session-replay-receipt.json", import.meta.url), "utf8"));
assert.equal(createHash("sha256").update(sessionFixture.receiptJson).digest("hex"), "e000eaca30aaeff71b98760c46dc3d158d8dfa580a62f2e377a9c2b22731e2e8");
assert.equal(JSON.parse(sessionFixture.receiptJson).headSha256,"e1d30ba5794ede47ff705c491f395c8239f917ffd8675f075f2acd21ca15a31e");
export const expectedSessionReceipt = {
  result: {status:"reply", requestId:sessionRequest.requestId, serialized:sessionFixture.receiptJson},
  schema: {status:"rejected",code:"invalid_frame"}, scope:{status:"rejected",code:"scope_mismatch"},
  path:{status:"rejected",code:"invalid_frame"}, commands:{status:"rejected",code:"invalid_frame"},
  oversize:{status:"rejected",code:"frame_too_large"},
  offRoot:{status:"unsupported"}, preflightOffRoot:{status:"unsupported",requestId:"session-cap-path"},
};
export function verifySessionReceipt(receipt, token, instance) {
  const first = receipt?.capability?.capability;
  assert.match(first?.instanceId,/^[a-f0-9]{64}$/);
  assert.match(first?.capabilityId,/^[a-f0-9]{64}$/);
  assert.equal(new Set([first.instanceId,first.capabilityId,token,instance]).size,4);
  const capability = {...capabilityFields, kind:"native-independent-v2-session-rehearsal-capability", sessionOptIn:true, instanceId:first.instanceId, capabilityId:first.capabilityId};
  assert.deepEqual(receipt,{...expectedSessionReceipt,capability:{status:"verified",requestId:"session-cap",capability}});
}
const MAX_V2_SMOKE_RECEIPT_BYTES = 16 * 1024;
const MAX_CAPABILITY_RECEIPT_BYTES = 4096;
const capabilityFields = {
  schemaVersion: 1, kind: "native-independent-v2-rehearsal-capability", edition: "independent-dev",
  root: "http://127.0.0.1:30142/", feature: "independent-v2-probe", queryFeature: true, queryOptIn: true, v2OptIn: true, isolatedRunner: true,
};
export function verifyCapabilityReceipt(receipt, token, instance) {
  const first = receipt?.first?.capability;
  assert.match(first?.instanceId, /^[a-f0-9]{64}$/);
  assert.match(first?.capabilityId, /^[a-f0-9]{64}$/);
  assert.equal(new Set([first.instanceId, first.capabilityId, token, instance]).size, 4, "opaque capability identity must not expose the launch token/instance");
  const capability = { ...capabilityFields, instanceId: first.instanceId, capabilityId: first.capabilityId };
  assert.deepEqual(receipt, {
    first: { status: "verified", requestId: "cap-first", capability },
    repeated: { status: "verified", requestId: "cap-repeat", capability },
    invalid: { status: "rejected", code: "invalid_request_id" },
    path: { status: "unsupported", requestId: "cap-path" },
    query: { status: "unsupported", requestId: "cap-query" },
    fragment: { status: "unsupported", requestId: "cap-fragment" },
    restored: { status: "verified", requestId: "cap-restored", capability },
  });
}
/** Bundle the real React session panel, delegating to the actual production
 * native preflight/query functions. The fixture observes only dispatch count
 * and rendered synthetic metrics; it never injects a capability or receipt. */
export async function buildSessionPanelBundle() {
  const {build}=await import("esbuild");
  const source=`
    import React from "react";
    import {createRoot} from "react-dom/client";
    import {I18nProvider} from "./hooks/useI18n";
    import {SyntheticV2SessionProbePanelWithContext} from "./components/AgentTeams/SyntheticV2SessionProbePanel";
    import {currentNativeV2Environment} from "./lib/team-contract/native-v2-capability";
    import {preflightNativeV2Session,queryNativeV2SessionReceipt} from "./lib/team-contract/native-v2-session-client";
    const observed={preflights:0,preflightFinished:0,queries:0};
    window.__nativeSessionUiObserved=observed;
    const preflight=async options=>{observed.preflights++;try{return await preflightNativeV2Session(options);}finally{observed.preflightFinished++;}};
    const query=async (capability,options)=>{observed.queries++;return queryNativeV2SessionReceipt(capability,options);};
    createRoot(document.getElementById("native-session-ui-root")).render(<I18nProvider><SyntheticV2SessionProbePanelWithContext
      getEnvironment={currentNativeV2Environment} preflight={preflight} query={query}/></I18nProvider>);
  `;
  const bundle=await build({stdin:{contents:source,resolveDir:checkout,loader:"jsx"},bundle:true,platform:"browser",format:"iife",write:false,jsx:"automatic",
    define:{"process.env.NODE_ENV":'"production"',"process.env.NEXT_PUBLIC_PI_AGENT_INDEPENDENT_DEV":'"1"',"process.env.PI_AGENT_INDEPENDENT_DEV":'"1"'}});
  const bytes=bundle.outputFiles?.[0]?.contents;
  assert.ok(bytes?.length>0&&bytes.length<=8*1024*1024,"invalid actual native panel bundle");
  return bytes;
}
export const expectedSessionUiReceipt={queryBeforeClick:0,queryAfterClick:1,queryAfterSecondClick:1,accepted:"1/4",pending:"3",occupied:"0/2",revision:"3",tasks:4,phase:"finished",sourcePresent:true,eventCounts:["2","1","2"],queryAfterEventNavigation:1};
export const expectedSessionUiOptout={preflightObserved:true,queries:0,buttonPresent:false};
const uiMountScript=`
  const panelScript=document.createElement("script");
  panelScript.src="/smoke-session-panel.js";
  await new Promise((resolve,reject)=>{panelScript.onload=resolve;panelScript.onerror=reject;document.head.append(panelScript);});
  const waitForPanel=async predicate=>{
    const deadline=Date.now()+20000;
    while(Date.now()<deadline){if(predicate())return;await new Promise(resolve=>setTimeout(resolve,25));}
    throw new Error("Native React session panel timed out");
  };
  await waitForPanel(()=>window.__nativeSessionUiObserved?.preflightFinished>=1);
  const observedUi=window.__nativeSessionUiObserved, selectUi=id=>document.querySelector('[data-testid="'+id+'"]');
`;
const positiveUiScript=uiMountScript+`
  await waitForPanel(()=>!!selectUi("v2-session-run-probe"));
  const queryBeforeClick=observedUi.queries;
  if(queryBeforeClick!==0)throw new Error("Native UI executed without an explicit action");
  selectUi("v2-session-run-probe").click();
  await waitForPanel(()=>selectUi("v2-session-probe-status")?.dataset.phase==="finished"&&!!selectUi("v2-session-receipt-source"));
  const queryAfterClick=observedUi.queries;
  if(selectUi("v2-session-run-probe").getAttribute("aria-disabled")!=="true")throw new Error("Native UI action still enabled");
  selectUi("v2-session-run-probe").click();
  await new Promise(resolve=>setTimeout(resolve,100));
  const textUi=id=>selectUi(id)?.textContent?.trim();
  const queryAfterSecondClick=observedUi.queries;
  await waitForPanel(()=>textUi("v2-session-event-count")==="2");
  if(!selectUi("v2-session-event-page")||!selectUi("v2-session-event-previous").disabled||selectUi("v2-session-event-next").disabled)throw new Error("Native initial event page invalid");
  const eventCounts=[textUi("v2-session-event-count")];
  selectUi("v2-session-event-next").click();
  await waitForPanel(()=>textUi("v2-session-event-count")==="1");
  if(!selectUi("v2-session-event-next").disabled||selectUi("v2-session-event-previous").disabled)throw new Error("Native terminal event page invalid");
  eventCounts.push(textUi("v2-session-event-count"));
  selectUi("v2-session-event-previous").click();
  await waitForPanel(()=>textUi("v2-session-event-count")==="2");
  eventCounts.push(textUi("v2-session-event-count"));
  const uiReceipt={queryBeforeClick,queryAfterClick,queryAfterSecondClick,eventCounts,queryAfterEventNavigation:observedUi.queries,
    accepted:textUi("v2-session-accepted"),pending:textUi("v2-session-pending"),occupied:textUi("v2-session-occupied"),
    revision:textUi("v2-session-revision"),tasks:selectUi("v2-session-task-list")?.querySelectorAll("li").length,
    phase:selectUi("v2-session-probe-status")?.dataset.phase,sourcePresent:!!selectUi("v2-session-receipt-source")};
  const uiResponse=await fetch("/smoke-session-ui-result",{method:"POST",headers:{"content-type":"application/json","x-pi-desktop-token":token},body:JSON.stringify(uiReceipt)});
  if(!uiResponse.ok)throw new Error("Actual React native session receipt rejected");
`;
const optoutUiScript=uiMountScript+`
  const uiResponse=await fetch("/smoke-session-ui-optout-result",{method:"POST",headers:{"content-type":"application/json","x-pi-desktop-token":token},
    body:JSON.stringify({preflightObserved:true,queries:observedUi.queries,buttonPresent:!!selectUi("v2-session-run-probe")})});
  if(!uiResponse.ok)throw new Error("Actual React native session opt-out rejected");
`;
const pageScript = `
(async () => {
  // This is the same native invoke bridge used by @tauri-apps/api/core.
  const invoke = (command, args = {}) => window.__TAURI_INTERNALS__.invoke(command, args);
  const combinedDenied=await invoke("report_independent_combined_workbench_probe",{serialized:"{}"});
  if(combinedDenied.status!=="unsupported")throw new Error("Combined workbench opt-out gate failed");
  const diagnosticDenied=await invoke("report_independent_combined_workbench_phase",{phase:"bridge-ready"});
  if(diagnosticDenied.status!=="unsupported")throw new Error("Combined diagnostic opt-out gate failed");
  const token = await invoke("get_desktop_api_token");
  const preflight = (requestId) => invoke("preflight_independent_team_v2_probe", { requestId });
  const first = await preflight("cap-first");
  const repeated = await preflight("cap-repeat");
  const invalidCapability = await preflight("bad / request");
  // Real WebView same-origin navigation state, not a caller-supplied scope
  // field. A capability must disappear off the exact native root, and return
  // the same opaque process-bound identity only when the root is restored.
  const scope = async (url, requestId) => {
    history.replaceState(null, "", url);
    await new Promise(resolve => setTimeout(resolve, 75));
    return preflight(requestId);
  };
  const pathCapability = await scope("/smoke-off-root", "cap-path");
  const queryCapability = await scope("/?smoke=1", "cap-query");
  const fragmentCapability = await scope("/#smoke", "cap-fragment");
  const restored = await scope("/", "cap-restored");
  const capabilityResponse = await fetch("/smoke-capability-result", {
    method: "POST", headers: { "content-type": "application/json", "x-pi-desktop-token": token },
    body: JSON.stringify({ first, repeated, invalid: invalidCapability, path: pathCapability, query: queryCapability, fragment: fragmentCapability, restored }),
  });
  if (!capabilityResponse.ok) throw new Error("Native capability receipt rejected");
  const valid = await invoke("validate_independent_team_projection", { serialized: ${JSON.stringify(projection)} });
  const invalid = await invoke("validate_independent_team_projection", { serialized: "{}" });
  // The native smoke-only command executes the actual bounded reader over a
  // freshly committed synthetic Rust store. Preserve full correlated results.
  const frame = ${JSON.stringify(queryFrame)};
  const query = async (value) => invoke("query_independent_team_probe", { serialized: JSON.stringify(value) });
  const unwrap = (receipt) => ({ status: receipt.status, frame: JSON.parse(receipt.serialized) });
  const queryValid = unwrap(await query(frame));
  const queryFuture = unwrap(await query({ ...frame, requestId: "future-query", minimumRevision: 3 }));
  const queryPath = await query({ ...frame, path: "/arbitrary-not-allowed" });
  const queryScope = await query({ ...frame, incarnationId: "wrong-scope" });
  const queryOversize = await invoke("query_independent_team_probe", { serialized: "x".repeat(4097) });
  let autostartDenied = false;
  try { await invoke("plugin:autostart|is_enabled"); } catch { autostartDenied = true; }
  const commandFrame = ${JSON.stringify(commandFrame)};
  const command = (value) => invoke("command_independent_team_probe", { serialized: JSON.stringify(value) });
  const result = unwrap(await command(commandFrame));
  const pathDenied = await command({ ...commandFrame, path: "/not-a-fixture" });
  const scopeDenied = await command({ ...commandFrame, commands: [{ ...commandFrame.commands[0], incarnationId: "wrong" }, commandFrame.commands[1]] });
  const oversizeDenied = await invoke("command_independent_team_probe", { serialized: "x".repeat(4097) });
  // Keep the existing per-receipt 1024-byte transport cap. Exact command and
  // query evidence are separate, independently token-verified receipts.
  const commandResponse = await fetch("/smoke-command-result", {
    method: "POST",
    headers: { "content-type": "application/json", "x-pi-desktop-token": token },
    body: JSON.stringify({ result, path: pathDenied, scope: scopeDenied, oversize: oversizeDenied }),
  });
  if (!commandResponse.ok) throw new Error("Native command receipt rejected");
  const v2Frame = ${JSON.stringify(v2Request)};
  const v2 = (value) => invoke("command_independent_team_v2_probe", { serialized: JSON.stringify(value) });
  const v2Result = await v2(v2Frame);
  const wrongSchema = await v2({ ...v2Frame, schemaVersion: 1 });
  const wrongScope = await v2({ ...v2Frame, incarnationId: "wrong" });
  const v2Path = await v2({ ...v2Frame, path: "/not-a-fixture" });
  const v2Commands = await v2({ ...v2Frame, commands: [] });
  const v2Oversize = await invoke("command_independent_team_v2_probe", { serialized: "x".repeat(4097) });
  const v2Response = await fetch("/smoke-v2-result", {
    method: "POST",
    headers: { "content-type": "application/json", "x-pi-desktop-token": token },
    body: JSON.stringify({ result: v2Result, wrongSchema, wrongScope, path: v2Path, commands: v2Commands, oversize: v2Oversize }),
  });
  if (!v2Response.ok) throw new Error("Native V2 replay receipt rejected");
  const sessionFrame = ${JSON.stringify(sessionRequest)};
  const session = value => invoke("command_independent_team_v2_session_probe",{serialized:JSON.stringify(value)});
  const sessionPreflight = requestId => invoke("preflight_independent_team_v2_session_probe",{requestId});
  const sessionCapability = await sessionPreflight("session-cap");
  const sessionResult = await session(sessionFrame);
  const sessionSchema = await session({...sessionFrame,schemaVersion:1});
  const sessionScope = await session({...sessionFrame,reviewedSnapshotSha256:"wrong"});
  const sessionPath = await session({...sessionFrame,path:"/not-a-fixture"});
  const sessionCommands = await session({...sessionFrame,commands:[]});
  const sessionOversize = await invoke("command_independent_team_v2_session_probe",{serialized:"x".repeat(4097)});
  history.replaceState(null,"","/wrong-path");
  const sessionOffRoot = await session(sessionFrame);
  const sessionPreflightOffRoot = await sessionPreflight("session-cap-path");
  history.replaceState(null,"","/");
  const sessionResponse = await fetch("/smoke-session-result",{method:"POST",headers:{"content-type":"application/json","x-pi-desktop-token":token},body:JSON.stringify({
    capability:sessionCapability,result:sessionResult,schema:sessionSchema,scope:sessionScope,path:sessionPath,commands:sessionCommands,oversize:sessionOversize,offRoot:sessionOffRoot,preflightOffRoot:sessionPreflightOffRoot,
  })});
  if (!sessionResponse.ok) throw new Error("Native fixed session receipt rejected");
  /* ACTUAL_SESSION_PANEL */

  await invoke("app_ready", { reason: "independent-native-smoke" });
  const response = await fetch("/smoke-result", {
    method: "POST",
    headers: { "content-type": "application/json", "x-pi-desktop-token": token },
    body: JSON.stringify({ valid, invalid, autostartDenied, queryValid, queryFuture, queryPath, queryScope, queryOversize }),
  });
  if (!response.ok) throw new Error("Native receipt rejected");
  await invoke("quit_app");
})().catch(() => {
  // A bounded timeout will fail the parent test. No raw IPC errors or tokens
  // are sent to the fixture or printed.
  document.body.textContent = "Native smoke failed";
});
`;

const optoutPageScript = `
(async () => {
  const invoke = (command, args = {}) => window.__TAURI_INTERNALS__.invoke(command, args);
  const combinedDenied=await invoke("report_independent_combined_workbench_probe",{serialized:"{}"});
  if(combinedDenied.status!=="unsupported")throw new Error("Combined workbench opt-out gate failed");
  const diagnosticDenied=await invoke("report_independent_combined_workbench_phase",{phase:"bridge-ready"});
  if(diagnosticDenied.status!=="unsupported")throw new Error("Combined diagnostic opt-out gate failed");
  const token = await invoke("get_desktop_api_token");
  const capability = await invoke("preflight_independent_team_v2_probe", { requestId: "cap-no-opt-in" });
  const command = await invoke("command_independent_team_v2_probe", { serialized: ${JSON.stringify(JSON.stringify(v2Request))} });
  const sessionCapability = await invoke("preflight_independent_team_v2_session_probe",{requestId:"session-cap-no-opt-in"});
  const sessionCommand = await invoke("command_independent_team_v2_session_probe",{serialized:${JSON.stringify(JSON.stringify(sessionRequest))}});
  const response = await fetch("/smoke-optout-result", { method: "POST", headers: { "content-type": "application/json", "x-pi-desktop-token": token }, body: JSON.stringify({ capability, command, sessionCapability, sessionCommand }) });
  if (!response.ok) throw new Error("Native opt-out receipt rejected");
  /* ACTUAL_SESSION_PANEL */
  await invoke("app_ready", { reason: "independent-native-smoke-optout" });
  await invoke("quit_app");
})().catch(() => { document.body.textContent = "Native opt-out smoke failed"; });
`;
export const expectedOptoutReceipt = { capability: { status: "unsupported", requestId: "cap-no-opt-in" }, command: { status: "unsupported" }, sessionCapability:{status:"unsupported",requestId:"session-cap-no-opt-in"},sessionCommand:{status:"unsupported"} };

const page = '<!doctype html><html lang="en"><meta charset="utf-8"><title>Native smoke fixture</title><body>Native smoke fixture<div id="native-session-ui-root"></div><script src="/smoke.js"></script></body></html>';
export const expectedReceipt = {
  valid: { status: "valid" },
  invalid: { status: "invalid", code: "invalid-projection" },
  autostartDenied: true,
  queryValid: { status: "reply", frame: expectedQuery },
  queryFuture: { status: "reply", frame: { schemaVersion: 1, requestId: "future-query", status: "error", error: "minimum_revision_not_reached" } },
  queryPath: { status: "rejected", code: "invalid_frame" },
  queryScope: { status: "rejected", code: "scope_mismatch" },
  queryOversize: { status: "rejected", code: "frame_too_large" },
};

/** Test server uses the real native identity contract. The first two answers
 * are deliberately not valid identities; a WebView navigation before a
 * verified answer is a failure, even if a later request would succeed. */
export function createSmokeFixture({ token, instance, verifyNativeLock = async () => {}, optout = false, sessionPanelBundle = null }) {
  assert.match(token, /^[a-f0-9]{64}$/);
  assert.match(instance, /^[a-f0-9]{64}$/);
  assert.notEqual(token, instance);
  const state = { probes: 0, confirmed: false, pageLoaded: false, receipt: false, commandReceipt: false, v2Receipt: false, sessionReceipt: false, sessionUiReceipt:false, sessionUiOptoutReceipt:false, capabilityReceipt: false, optoutReceipt: false, receiptInFlight: false, badNavigation: false };
  const server = createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    if (req.method === "GET" && req.url === "/api/desktop/identity") {
      state.probes++;
      if (state.probes === 1) {
        res.writeHead(204, { "x-pi-desktop-instance": "wrong-instance" });
        return res.end();
      }
      if (state.probes === 2) {
        // The right token text in a body with HTTP 200 is not a handshake.
        res.writeHead(200, { "content-type": "text/plain" });
        return res.end(`x-pi-desktop-instance: ${instance}`);
      }
      state.confirmed = true;
      res.writeHead(204, { "x-pi-desktop-instance": instance });
      return res.end();
    }
    if (req.method === "GET" && (req.url === "/" || req.url === "/smoke.js" || req.url === "/smoke-session-panel.js")) {
      if (!state.confirmed) {
        state.badNavigation = true;
        res.writeHead(503);
        return res.end();
      }
      res.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'self'; connect-src 'self' ipc: http://ipc.localhost; base-uri 'none'; form-action 'none'");
      if (req.url === "/smoke.js") {
        res.setHeader("content-type", "application/javascript");
        const script=optout?optoutPageScript:pageScript;
        return res.end(script.replace("/* ACTUAL_SESSION_PANEL */",sessionPanelBundle?(optout?optoutUiScript:positiveUiScript):""));
      }
      if(req.url==="/smoke-session-panel.js"){
        if(!sessionPanelBundle){res.writeHead(404);return res.end();}
        res.setHeader("content-type","application/javascript");return res.end(sessionPanelBundle);
      }
      state.pageLoaded = true;
      res.setHeader("content-type", "text/html; charset=utf-8");
      return res.end(page);
    }
    if (req.method === "POST" && (req.url === "/smoke-result" || req.url === "/smoke-command-result" || req.url === "/smoke-v2-result" || req.url === "/smoke-session-result" || req.url === "/smoke-capability-result" || req.url === "/smoke-optout-result" || req.url === "/smoke-session-ui-result" || req.url === "/smoke-session-ui-optout-result")) {
      const command = req.url === "/smoke-command-result";
      const v2 = req.url === "/smoke-v2-result";
      const session = req.url === "/smoke-session-result";
      const capability = req.url === "/smoke-capability-result";
      const optoutResult = req.url === "/smoke-optout-result";
      const sessionUi=req.url==="/smoke-session-ui-result",sessionUiOptout=req.url==="/smoke-session-ui-optout-result";
      const forbidden = optout !== (optoutResult||sessionUiOptout) ||
        (optoutResult ? state.optoutReceipt : sessionUiOptout ? !sessionPanelBundle||state.sessionUiOptoutReceipt||!state.optoutReceipt
        : sessionUi ? !sessionPanelBundle||state.sessionUiReceipt||!state.sessionReceipt
        : capability ? state.capabilityReceipt : command ? state.commandReceipt || !state.capabilityReceipt : v2 ? state.v2Receipt || !state.commandReceipt : session ? state.sessionReceipt || !state.v2Receipt
        : state.receipt || !state.commandReceipt || !state.v2Receipt || !state.sessionReceipt || !state.capabilityReceipt || Boolean(sessionPanelBundle&&!state.sessionUiReceipt));
      if (!state.confirmed || !state.pageLoaded || state.receiptInFlight || forbidden || req.headers["x-pi-desktop-token"] !== token) {
        res.writeHead(403);
        return res.end();
      }
      state.receiptInFlight = true;
      let bytes = 0;
      const chunks = [];
      try {
        for await (const chunk of req) {
          bytes += chunk.length;
          if (bytes > (capability ? MAX_CAPABILITY_RECEIPT_BYTES : v2 || session ? MAX_V2_SMOKE_RECEIPT_BYTES : 1024)) throw new Error("oversize");
          chunks.push(chunk);
        }
        const receipt = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (sessionUi) assert.deepEqual(receipt,expectedSessionUiReceipt);
        else if(sessionUiOptout) assert.deepEqual(receipt,expectedSessionUiOptout);
        else if (optoutResult) assert.deepEqual(receipt, expectedOptoutReceipt);
        else if (capability) verifyCapabilityReceipt(receipt, token, instance);
        else if (session) verifySessionReceipt(receipt, token, instance);
        else assert.deepEqual(receipt, command ? expectedCommandReceipt : v2 ? expectedV2Receipt : expectedReceipt);
        await verifyNativeLock();
      } catch {
        res.writeHead(400);
        return res.end();
      } finally {
        state.receiptInFlight = false;
      }
      if(sessionUi)state.sessionUiReceipt=true;
      else if(sessionUiOptout)state.sessionUiOptoutReceipt=true;
      else if (optoutResult) state.optoutReceipt = true;
      else if (capability) state.capabilityReceipt = true;
      else if (command) state.commandReceipt = true;
      else if (v2) state.v2Receipt = true;
      else if (session) state.sessionReceipt = true;
      else state.receipt = true;
      res.writeHead(204);
      return res.end();
    }
    res.writeHead(404);
    res.end();
  });
  return { server, state };
}

function waitForExit(child) {
  return new Promise((resolveExit, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolveExit({ code, signal }));
  });
}

async function cargo(args, env) {
  const child = spawn("cargo", args, { cwd: checkout, env, stdio: "inherit" });
  const { code, signal } = await waitForExit(child);
  if (code !== 0) throw new Error(`Native Cargo preparation failed: ${signal || code}`);
}

// Detached WebKit/Mesa helpers may finish flushing after the application
// exits and releases its lock. Only inspect or terminate the process group
// owned by this launch, then allow Node's bounded recursive-rm retries.
function groupExists(pid) {
  try {
    process.kill(-pid, 0);
    // A detached WebView helper may already be a zombie waiting to be
    // reaped by init. It cannot write files, so do not count it as a live
    // helper. Inspect only this launch's own session, not process arguments.
    const members = spawnSync("ps", ["--sid", String(pid), "-o", "stat="], { encoding: "utf8" });
    if (!members.error && (members.status === 0 || (members.status === 1 && !members.stderr.trim()))) {
      return members.stdout.trim().split(/\s+/).some((state) => state && !state.startsWith("Z"));
    }
    // If process state cannot be confirmed, fail closed after the timeout.
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
}

async function waitForGroupExit(pid, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (groupExists(pid)) {
    if (Date.now() >= deadline) throw new Error("Native smoke helper process group did not exit");
    await delay(100);
  }
}

export async function removeSmokeRoot(root, remove = rm) {
  // Never recursively clean a caller's arbitrary home or workspace.
  if (!basename(root).startsWith("pi-independent-native-smoke-") || dirname(resolve(root)) !== resolve(tmpdir())) {
    throw new Error("Refusing to remove a non-smoke directory");
  }
  await remove(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
}

async function smoke() {
  if (process.platform !== "linux" || !process.env.DISPLAY || !process.env.DBUS_SESSION_BUS_ADDRESS) {
    throw new Error("Run the Linux native smoke inside Xvfb and a D-Bus session");
  }
  const { hashNativeSmokeBinary, writeNativeSmokeEvidence } = await import("./independent-native-evidence.mjs");
  const base = await mkdtemp(join(tmpdir(), "pi-independent-native-smoke-"));
  const root = independentDataRoot(base);
  const token = randomBytes(32).toString("hex");
  const instance = randomBytes(32).toString("hex");
  const launch = { token, instance };
  let server, app, appExit, timeout;
  let groupActive = false;
  let failure, binarySha256, binaryPayload, nonprobePayload;
  try {
    const env = independentEnvironment(process.env, root, { launch });
    await prepareIndependentStorage(root, env);
    // Build the current checkout's dev shell; never trust an arbitrary binary
    // path, stable build artifact, or inherited configuration.
    const overlay = JSON.parse(await readFile(join(checkout, "src-tauri/tauri.independent.dev.conf.json"), "utf8"));
    assert.equal(overlay.identifier, independentIdentifier);
    assert.equal(overlay.bundle.active, false);
    assert.deepEqual(overlay.plugins.updater.endpoints, []);
    const buildEnv = {
      ...env,
      TAURI_CONFIG: JSON.stringify(overlay),
      HOME: env.PI_AGENT_HOME,
      CARGO_HOME: join(root, "cargo-home"),
      CARGO_PROFILE_DEV_DEBUG: "0",
      CARGO_PROFILE_DEV_INCREMENTAL: "false",
      CARGO_BUILD_JOBS: "2",
      // Keep access to the installed compiler, not the caller's Cargo config
      // or credential file. Cargo's fetch is locked; the build is offline.
      RUSTUP_HOME: process.env.RUSTUP_HOME || join(homedir(), ".rustup"),
    };
    const manifest = "src-tauri/Cargo.toml";
    await cargo(["fetch", "--manifest-path", manifest, "--locked"], buildEnv);
    await cargo(["build", "--manifest-path", manifest, "--no-default-features", "--features", "independent-query-probe,independent-v2-probe", "--offline", "--locked"], buildEnv);
    const binary = join(env.CARGO_TARGET_DIR, "debug", "pi-agent-desktop");
    await access(binary);
    binarySha256 = await hashNativeSmokeBinary(binary);

    // The root is ours and the lock is expected to contain this app's PID
    // while its WebView sends the successful native receipt.
    const lock = join(env.PI_AGENT_HOME, ".runtime", independentIdentifier, "pi-agent.lock");
    const sessionPanelBundle=await buildSessionPanelBundle();
    const fixture = createSmokeFixture({ ...launch, sessionPanelBundle, verifyNativeLock: async () => {
      assert.equal((await readFile(lock, "utf8")).trim(), String(app?.pid));
      const entries = await readdir(join(env.PI_AGENT_HOME, "tmp"));
      assert.equal(entries.some((name) => name.startsWith("pi-native-query-probe-") || name.startsWith("pi-native-v2-probe-") || name.startsWith("pi-v2-session-rehearsal-")), false, "synthetic query/V2 stores must be cleaned before receipt");
    } });
    server = fixture.server;
    await new Promise((resolveListen, reject) => {
      server.once("error", reject);
      server.listen(independentPort, "127.0.0.1", resolveListen);
    });
    // Native process uses independent runtime paths and display/session bus;
    // no inherited HOME, API keys, proxy variables, or model configuration.
    const runtime = independentEnvironment(process.env, root, { server: true, launch });
    // Never inherited by the generic independent launcher or stable app.
    runtime.PI_INDEPENDENT_QUERY_PROBE = "1";
    runtime.PI_INDEPENDENT_V2_PROBE = "1";
    runtime.PI_INDEPENDENT_V2_SESSION_PROBE = "1";
    for (const key of ["DISPLAY", "XAUTHORITY", "DBUS_SESSION_BUS_ADDRESS"]) {
      if (process.env[key]) runtime[key] = process.env[key];
    }
    app = spawn(binary, [], {
      cwd: root, env: runtime, stdio: ["ignore", "inherit", "inherit"], detached: true,
    });
    groupActive = !!app.pid;
    appExit = waitForExit(app);
    const result = await Promise.race([
      appExit,
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error("Native smoke timed out; no verified clean exit")), 120_000);
      }),
    ]);
    assert.deepEqual(result, { code: 0, signal: null });
    assert.ok(fixture.state.probes >= 3, "native handshake must retry mismatches");
    assert.equal(fixture.state.badNavigation, false, "WebView must not connect before valid handshake");
    assert.equal(fixture.state.pageLoaded, true);
    assert.equal(fixture.state.capabilityReceipt, true, "actual native preflight allow/deny/scope receipt required");
    assert.equal(fixture.state.commandReceipt, true, "actual native actor receipt required");
    assert.equal(fixture.state.v2Receipt, true, "actual native V2 owned-journal receipt required");
    assert.equal(fixture.state.sessionReceipt,true,"actual native reviewed actor session receipt required");
    assert.equal(fixture.state.sessionUiReceipt,true,"actual React panel used native IPC only after click");
    assert.equal(fixture.state.receipt, true, "actual native IPC receipt required");
    await assert.rejects(access(lock), { code: "ENOENT" }, "native exit must release its independent instance lock");
    await waitForGroupExit(app.pid);
    groupActive = false;
    clearTimeout(timeout);
    // Same actual built binary, fresh launch identity and no V2 opt-in. This
    // negative real WebView must refuse both capability and command at root,
    // independently of the positive launch's path/query/fragment checks.
    server.closeAllConnections();
    await new Promise((done, reject) => server.close(error => error ? reject(error) : done()));
    const optoutLaunch = { token: randomBytes(32).toString("hex"), instance: randomBytes(32).toString("hex") };
    const denied = createSmokeFixture({ ...optoutLaunch, optout: true, sessionPanelBundle, verifyNativeLock: async () => {
      assert.equal((await readFile(lock, "utf8")).trim(), String(app?.pid));
      const entries = await readdir(join(env.PI_AGENT_HOME, "tmp"));
      assert.equal(entries.some(name => name.startsWith("pi-native-query-probe-") || name.startsWith("pi-native-v2-probe-") || name.startsWith("pi-v2-session-rehearsal-")), false);
    } });
    server = denied.server;
    await new Promise((done, reject) => { server.once("error", reject); server.listen(independentPort, "127.0.0.1", done); });
    const optoutRuntime = independentEnvironment(process.env, root, { server: true, launch: optoutLaunch });
    optoutRuntime.PI_INDEPENDENT_QUERY_PROBE = "1";
    assert.equal(optoutRuntime.PI_INDEPENDENT_V2_PROBE, undefined);
    for (const key of ["DISPLAY", "XAUTHORITY", "DBUS_SESSION_BUS_ADDRESS"]) if (process.env[key]) optoutRuntime[key] = process.env[key];
    app = spawn(binary, [], { cwd: root, env: optoutRuntime, stdio: ["ignore", "inherit", "inherit"], detached: true });
    groupActive = !!app.pid;
    appExit = waitForExit(app);
    const deniedExit = await Promise.race([appExit, new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error("Native opt-out smoke timed out")), 120_000); })]);
    assert.deepEqual(deniedExit, { code: 0, signal: null });
    assert.ok(denied.state.probes >= 3);
    assert.equal(denied.state.badNavigation, false);
    assert.equal(denied.state.optoutReceipt, true, "actual missing-opt-in native denial required");
    assert.equal(denied.state.v2Receipt, false);
    assert.equal(denied.state.sessionReceipt,false);
    assert.equal(denied.state.sessionUiOptoutReceipt,true,"actual React panel remains hidden with no opt-in");
    await assert.rejects(access(lock), { code: "ENOENT" });
    await waitForGroupExit(app.pid);
    groupActive = false;
    if(process.env.GITHUB_ACTIONS==="true"&&process.env.RUNNER_TEMP){
      const {stageNativeProbeBinary}=await import("./independent-native-binary.mjs");
      const {createIndependentInventory}=await import("./independent-release-inventory.mjs");
      const {candidateRun}=await import("./independent-evidence-run.mjs");
      const inventory=createIndependentInventory();
      if(inventory.sourceStatus!=="recorded")throw new Error("Native binary source inventory unavailable");
      binaryPayload=await stageNativeProbeBinary({binary,destination:join(process.env.RUNNER_TEMP,"independent-native-probe-binary"),binarySha256,source:inventory.source,run:candidateRun()});
      // The actual exercised probe binary is now retained in its own immutable
      // artifact. Reuse the fetched Cargo dependencies for a separate build
      // with zero probe features and no compiled probe capability grants.
      clearTimeout(timeout);
      server.closeAllConnections();
      await new Promise((done,reject)=>server.close(error=>error?reject(error):done()));
      server=undefined;
      const {stageNonprobeNative}=await import("./independent-native-nonprobe.mjs");
      nonprobePayload=await stageNonprobeNative({binary,buildEnv,destination:join(process.env.RUNNER_TEMP,"independent-native-nonprobe-binary"),source:inventory.source,run:candidateRun(),originalProbeSha256:binarySha256});
      console.log("Independent no-probe binary compiled, actual WebView probe ACL denied and direct ELF linkage verified");

    }
  } catch (error) {
    failure = error;
  } finally {
    clearTimeout(timeout);
    const cleanupErrors = [];
    try {
      if (app?.pid && groupActive) {
        // The smoke owns this detached process group, including WebKit helpers.
        try { process.kill(-app.pid, "SIGKILL"); } catch (error) {
          if (error.code !== "ESRCH") throw error;
        }
        await appExit.catch(() => {});
        await waitForGroupExit(app.pid);
      }
    } catch (error) {
      cleanupErrors.push(error);
    }
    try {
      if (server?.listening) {
        server.closeAllConnections();
        await new Promise((done, reject) => server.close((error) => error ? reject(error) : done()));
      }
    } catch (error) {
      cleanupErrors.push(error);
    }
    try {
      await removeSmokeRoot(base);
    } catch (error) {
      cleanupErrors.push(error);
    }
    if (cleanupErrors.length) {
      failure = new AggregateError([...(failure ? [failure] : []), ...cleanupErrors], "Native smoke or cleanup failed");
    }
  }
  if (failure) throw failure;
  await writeNativeSmokeEvidence({v2Verified:true, capabilityVerified:true, sessionUiVerified:true, binarySha256,binaryPayload,nonprobePayload});
  console.log("Independent native smoke: verified identity retry, WebView V1/V2 IPC and capability scope evidence, denied autostart, clean exit and cleaned temporary state");
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.length !== 2) throw new Error("Native smoke takes no binary or configuration arguments");
  await smoke();
}
