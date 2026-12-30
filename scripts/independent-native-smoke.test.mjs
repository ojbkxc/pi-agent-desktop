import assert from "node:assert/strict";
import test from "node:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSmokeFixture, removeSmokeRoot, expectedReceipt, expectedCommandReceipt, expectedV2Receipt, expectedSessionReceipt, expectedSessionUiReceipt, expectedSessionUiOptout, buildSessionPanelBundle, verifyCapabilityReceipt, expectedOptoutReceipt } from "./independent-native-smoke.mjs";

const token = "a".repeat(64);
const instance = "b".repeat(64);
const validReceipt = expectedReceipt;
const capability = { schemaVersion: 1, kind: "native-independent-v2-rehearsal-capability", edition: "independent-dev", root: "http://127.0.0.1:30142/", feature: "independent-v2-probe", queryFeature: true, queryOptIn: true, v2OptIn: true, isolatedRunner: true, instanceId: "c".repeat(64), capabilityId: "d".repeat(64) };
const capabilityReceipt = {
  first: { status: "verified", requestId: "cap-first", capability },
  repeated: { status: "verified", requestId: "cap-repeat", capability },
  invalid: { status: "rejected", code: "invalid_request_id" },
  path: { status: "unsupported", requestId: "cap-path" },
  query: { status: "unsupported", requestId: "cap-query" },
  fragment: { status: "unsupported", requestId: "cap-fragment" },
  restored: { status: "verified", requestId: "cap-restored", capability },
};


async function start(t, overrides = {}) {
  const fixture = createSmokeFixture({ token, instance, ...overrides });
  await new Promise((resolve, reject) => {
    fixture.server.once("error", reject);
    fixture.server.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    fixture.server.closeAllConnections();
    await new Promise((done) => fixture.server.close(done));
  });
  return { ...fixture, base: `http://127.0.0.1:${fixture.server.address().port}` };
}

test("native smoke fixture denies navigation before identity and supplies two mismatches before valid receipt", async (t) => {
  const { base, state } = await start(t);
  const first = await fetch(`${base}/api/desktop/identity`);
  assert.equal(first.status, 204);
  assert.notEqual(first.headers.get("x-pi-desktop-instance"), instance);
  const second = await fetch(`${base}/api/desktop/identity`);
  assert.equal(second.status, 200);
  assert.equal(second.headers.get("x-pi-desktop-instance"), null);
  assert.match(await second.text(), /x-pi-desktop-instance/);
  assert.equal((await fetch(base)).status, 503);
  assert.equal(state.badNavigation, true);
  assert.equal(state.pageLoaded, false);
  const third = await fetch(`${base}/api/desktop/identity`);
  assert.equal(third.status, 204);
  assert.equal(third.headers.get("x-pi-desktop-instance"), instance);
  assert.equal(state.confirmed, true);
});

test("native smoke fixture requires expected token and exact IPC receipts; doesn't confuse page load with success", async (t) => {
  const { base, state } = await start(t);
  const submit = (body, value = token, path = "smoke-result") => fetch(`${base}/${path}`, {
    method: "POST", headers: { "x-pi-desktop-token": value, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  for (let i = 0; i < 3; i++) await fetch(`${base}/api/desktop/identity`);
  assert.equal((await submit(validReceipt)).status, 403, "cannot report before WebView navigates");
  const page = await fetch(base);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy"), /default-src 'none'/);
  assert.equal(state.receipt, false);
  const script = await (await fetch(`${base}/smoke.js`)).text();
  assert.match(script, /window\.__TAURI_INTERNALS__\.invoke/);
  assert.match(script, /preflight_independent_team_v2_probe/);
  assert.match(script, /validate_independent_team_projection/);
  assert.match(script, /query_independent_team_probe/);
  assert.match(script, /command_independent_team_probe/);
  assert.match(script, /command_independent_team_v2_probe/);
  assert.match(script, /quit_app/);
  assert.doesNotMatch(script, new RegExp(token));
  assert.equal((await submit(validReceipt, "wrong")).status, 403);
  assert.equal((await submit(validReceipt)).status, 403, "cannot finish before exact actor receipt");
  assert.equal((await submit(expectedCommandReceipt, "wrong", "smoke-command-result")).status, 403);
  assert.equal((await submit(expectedCommandReceipt, token, "smoke-command-result")).status, 403, "must first verify actual capability scope proof");
  assert.equal((await submit(capabilityReceipt, "wrong", "smoke-capability-result")).status, 403);
  assert.equal((await submit({ ...capabilityReceipt, path: { status: "verified" } }, token, "smoke-capability-result")).status, 400);
  assert.equal((await submit(capabilityReceipt, token, "smoke-capability-result")).status, 204);
  assert.equal(state.capabilityReceipt, true);
  assert.equal((await submit(capabilityReceipt, token, "smoke-capability-result")).status, 403);
  assert.equal((await submit({ ...expectedCommandReceipt, result: { status:"reply", frame: {status:"ok"} } }, token, "smoke-command-result")).status, 400);
  assert.equal(state.commandReceipt,false);
  assert.equal(Buffer.byteLength(JSON.stringify(expectedCommandReceipt)) < 1024,true,"existing separate receipt byte cap");
  assert.equal((await submit(expectedCommandReceipt, token, "smoke-command-result")).status, 204);
  assert.equal(state.commandReceipt,true);
  assert.equal((await submit(expectedCommandReceipt, token, "smoke-command-result")).status, 403);
  assert.equal((await submit(validReceipt)).status, 403, "cannot finish before exact V2 replay receipt");
  assert.equal((await submit(expectedV2Receipt, "wrong", "smoke-v2-result")).status, 403);
  assert.equal((await submit({ ...expectedV2Receipt, result: { ...expectedV2Receipt.result, requestId: "stale" } }, token, "smoke-v2-result")).status, 400);
  assert.equal((await submit({ ...expectedV2Receipt, result: { ...expectedV2Receipt.result, serialized: expectedV2Receipt.result.serialized + " " } }, token, "smoke-v2-result")).status, 400);
  assert.equal((await submit({ ...expectedV2Receipt, extra: "x".repeat(16385) }, token, "smoke-v2-result")).status, 400);
  assert.ok(Buffer.byteLength(JSON.stringify(expectedV2Receipt)) < 16384);
  assert.equal(state.v2Receipt, false);
  assert.equal((await submit(expectedV2Receipt, token, "smoke-v2-result")).status, 204);
  assert.equal(state.v2Receipt, true);
  assert.equal((await submit(expectedV2Receipt, token, "smoke-v2-result")).status, 403);
  assert.equal((await submit(validReceipt)).status,403,"cannot finish before actual reviewed session receipt");
  const sessionCapability = {...capability,kind:"native-independent-v2-session-rehearsal-capability",sessionOptIn:true};
  const reviewedSessionReceipt = {...expectedSessionReceipt,capability:{status:"verified",requestId:"session-cap",capability:sessionCapability}};
  assert.equal((await submit({...reviewedSessionReceipt,result:{...reviewedSessionReceipt.result,serialized:reviewedSessionReceipt.result.serialized+" "}},token,"smoke-session-result")).status,400);
  assert.equal((await submit(reviewedSessionReceipt,"wrong","smoke-session-result")).status,403);
  assert.equal((await submit(reviewedSessionReceipt,token,"smoke-session-result")).status,204);
  assert.equal(state.sessionReceipt,true);
  assert.equal((await submit(reviewedSessionReceipt,token,"smoke-session-result")).status,403);



  assert.equal((await submit({ valid: { status: "valid" } })).status, 400);
  assert.equal((await submit({ ...validReceipt, autostartDenied: false })).status, 400);
  assert.equal((await submit({ ...validReceipt, queryValid: { status: "reply", frame: { projection: { revision: 2 } } } })).status, 400);
  assert.equal((await submit({ ...validReceipt, queryScope: { status: "reply" } })).status, 400);
  assert.equal(Buffer.byteLength(JSON.stringify(validReceipt)) < 1024, true, "existing receipt byte cap");
  assert.equal(state.receipt, false);
  assert.equal((await submit(validReceipt)).status, 204);
  assert.equal(state.receipt, true);
  assert.equal((await submit(validReceipt)).status, 403);
});

test("native smoke fixture refuses even valid IPC results when native lock evidence fails", async (t) => {
  const { base, state } = await start(t, { verifyNativeLock: async () => { throw new Error("missing lock"); } });
  for (let i = 0; i < 3; i++) await fetch(`${base}/api/desktop/identity`);
  await fetch(base);
  const result = await fetch(`${base}/smoke-capability-result`, {
    method: "POST", headers: { "x-pi-desktop-token": token, "content-type": "application/json" },
    body: JSON.stringify(capabilityReceipt),
  });
  assert.equal(result.status, 400);
  assert.equal(state.commandReceipt,false);
  assert.equal(state.receipt, false);
});

test("native smoke cleanup retries only its own temporary tree, and never hides unrecoverable errors", async () => {
  const calls = [];
  const temporary = join(tmpdir(), "pi-independent-native-smoke-fixture");
  await removeSmokeRoot(temporary, async (root, options) => calls.push({ root, options }));
  assert.deepEqual(calls, [{ root: temporary, options: {
    recursive: true, force: true, maxRetries: 10, retryDelay: 150,
  } }]);
  await assert.rejects(removeSmokeRoot("/home/user", async () => assert.fail("unsafe cleanup")), /non-smoke directory/);
  await assert.rejects(removeSmokeRoot(temporary, async () => {
    throw Object.assign(new Error("permission denied"), { code: "EACCES" });
  }), { code: "EACCES" });
});

test("query probe is separately capability-gated and opt-in by build and smoke runtime", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = (path) => readFile(new URL("../" + path, import.meta.url), "utf8");
  const stable = JSON.parse(await source("src-tauri/tauri.conf.json"));
  const independent = JSON.parse(await source("src-tauri/tauri.independent.dev.conf.json"));
  const capability = JSON.parse(await source("src-tauri/capabilities/independent-team-probe.json"));
  assert.ok(!stable.app.security.capabilities.includes(capability.identifier));
  assert.ok(independent.app.security.capabilities.includes(capability.identifier));
  assert.deepEqual(capability.windows, ["main"]);
  assert.deepEqual(capability.remote.urls, ["http://127.0.0.1:30142/*"]);
  assert.deepEqual(capability.permissions, ["allow-query-independent-team-probe", "allow-report-independent-combined-workbench-probe", "allow-report-independent-combined-workbench-phase"]);
  assert.match(await source("src-tauri/permissions/independent-team-probe.toml"), /commands\.allow = \["query_independent_team_probe"\]/);
  const manifest = await source("src-tauri/Cargo.toml");
  assert.match(manifest, /team-store = \{ path = "crates\/team-store", optional = true \}/);
  assert.match(manifest, /default = \["custom-protocol"\]/);
  assert.match(await source("src-tauri/build.rs"), /CARGO_FEATURE_INDEPENDENT_QUERY_PROBE[\s\S]*?&& !independent/);
  const rust = await source("src-tauri/src/lib.rs");
  const command = rust.slice(rust.indexOf("async fn query_independent_team_probe"), rust.indexOf("const DESKTOP_API_TOKEN_ENV"));
  for (const guard of [
    /cfg\(feature = "independent-query-probe"\)/, /INDEPENDENT_DEV/, /!cfg!\(feature = "custom-protocol"\)/,
    /== INDEPENDENT_DEV_IDENTIFIER/, /webview\.label\(\) == WINDOW_LABEL/,
    /url\.host_str\(\) == Some\("127\.0\.0\.1"\)/, /url\.port\(\) == Some\(30142\)/,
    /url\.path\(\) == "\/"/, /independent_runtime_configured\(\)/, /PI_INDEPENDENT_QUERY_PROBE/,
    /independent_probe_temp_root\(\)/, /MAX_QUERY_BYTES/, /compare_exchange/, /run_query_probe/,
    /cfg\(not\(feature = "independent-query-probe"\)\)/,
  ]) assert.match(command, guard);
  assert.doesNotMatch(await source("scripts/independent-dev.mjs"), /PI_INDEPENDENT_QUERY_PROBE/);
});

test("command rehearsal has its own smoke-only capability and shares one native admission guard", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = (path) => readFile(new URL("../" + path, import.meta.url), "utf8");
  const stable = JSON.parse(await source("src-tauri/tauri.conf.json"));
  const independent = JSON.parse(await source("src-tauri/tauri.independent.dev.conf.json"));
  const capability = JSON.parse(await source("src-tauri/capabilities/independent-team-command-probe.json"));
  assert.ok(!stable.app.security.capabilities.includes(capability.identifier));
  assert.ok(independent.app.security.capabilities.includes(capability.identifier));
  assert.deepEqual(capability.windows,["main"]);
  assert.deepEqual(capability.remote.urls,["http://127.0.0.1:30142/*"]);
  assert.deepEqual(capability.permissions,["allow-command-independent-team-probe"]);
  assert.match(await source("src-tauri/permissions/independent-team-command-probe.toml"), /commands\.allow = \["command_independent_team_probe"\]/);
  const rust = await source("src-tauri/src/lib.rs");
  assert.match(rust,/run_independent_team_probe\(webview, serialized, IndependentProbeKind::Query\)/);
  assert.match(rust,/run_independent_team_probe\(webview, serialized, IndependentProbeKind::Command\)/);
  assert.equal((rust.match(/static IN_FLIGHT: AtomicBool/g)??[]).length,1);
  assert.match(rust,/IndependentProbeKind::Command => serde_json::to_value\([\s\S]*?run_command_probe\(serialized.as_bytes\(\)\)/);
  assert.match(await source("src-tauri/crates/team-store/src/native_probe.rs"), /decode_envelope_json\(raw.get\(\)\)/);
});

test("V2 probe requires separate feature, capability, marker and full canonical replay receipt", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = (path) => readFile(new URL("../" + path, import.meta.url), "utf8");
  const stable = JSON.parse(await source("src-tauri/tauri.conf.json"));
  const independent = JSON.parse(await source("src-tauri/tauri.independent.dev.conf.json"));
  const capability = JSON.parse(await source("src-tauri/capabilities/independent-team-v2-command-probe.json"));
  assert.ok(!stable.app.security.capabilities.includes(capability.identifier));
  assert.ok(independent.app.security.capabilities.includes(capability.identifier));
  assert.deepEqual(capability.windows, ["main"]);
  assert.deepEqual(capability.remote.urls, ["http://127.0.0.1:30142/*"]);
  assert.deepEqual(capability.permissions, ["allow-command-independent-team-v2-probe", "allow-preflight-independent-team-v2-probe", "allow-command-independent-team-v2-session-probe", "allow-preflight-independent-team-v2-session-probe"]);
  assert.match(await source("src-tauri/permissions/independent-team-v2-command-probe.toml"), /commands\.allow = \["command_independent_team_v2_probe"\]/);
  assert.match(await source("src-tauri/Cargo.toml"), /independent-v2-probe = \["independent-query-probe"\]/);
  const rust = await source("src-tauri/src/lib.rs");
  assert.match(rust,/run_independent_team_probe\(webview, serialized, IndependentProbeKind::CommandV2\)/);
  assert.match(rust,/cfg!\(feature = "independent-v2-probe"\)/);
  assert.match(rust,/PI_INDEPENDENT_V2_PROBE/);
  assert.match(rust,/PI_INDEPENDENT_V2_SESSION_PROBE/);
  assert.match(rust,/run_native_probe\(serialized.as_bytes\(\)\)/);
  assert.match(rust,/fn preflight_independent_team_v2_session_probe/);
  assert.match(rust,/run_command_v2_probe\(serialized.as_bytes\(\)\)/);
  assert.equal((rust.match(/static IN_FLIGHT: AtomicBool/g)??[]).length,1);
  assert.doesNotMatch(await source("scripts/independent-dev.mjs"), /PI_INDEPENDENT_V2_PROBE/);
  const receipt = JSON.parse(expectedV2Receipt.result.serialized);
  assert.equal(receipt.schemaVersion,2);
  assert.equal(receipt.revision,9);
  assert.equal(receipt.events.length,9);
  assert.equal(receipt.executionAuthorized,false);
  assert.equal(receipt.importAuthorized,false);
  const harness = await source("scripts/independent-native-smoke.mjs");
  assert.match(harness,/runtime\.PI_INDEPENDENT_V2_PROBE = "1"/);
  assert.match(harness,/fixture\.state\.v2Receipt, true/);
  assert.ok(harness.indexOf("if (failure) throw failure") < harness.indexOf("await writeNativeSmokeEvidence({v2Verified:true, capabilityVerified:true, sessionUiVerified:true, binarySha256,binaryPayload,nonprobePayload})"));
});


test("preflight shares actual V2 host authorization, capability correlation, opaque stable IDs and exact scope proof", async () => {
  const { readFile } = await import("node:fs/promises");
  const rust = await readFile(new URL("../src-tauri/src/lib.rs", import.meta.url), "utf8");
  assert.match(rust, /fn preflight_independent_team_v2_probe/);
  assert.match(rust, /cfg\(all\(target_os = "linux", feature = "independent-v2-probe"\)\)/);
  assert.match(rust, /independent_probe_authorized\(&webview, IndependentProbeKind::CommandV2\)/);
  assert.match(rust, /if !independent_probe_authorized\(&webview, kind\)/);
  assert.match(rust, /OnceLock<Option<\(String, String\)>>/);
  assert.match(rust, /invalid_request_id/);
  verifyCapabilityReceipt(capabilityReceipt, token, instance);
  assert.throws(() => verifyCapabilityReceipt({ ...capabilityReceipt, repeated: { ...capabilityReceipt.repeated, capability: { ...capability, capabilityId: "e".repeat(64) } } }, token, instance));
  assert.throws(() => verifyCapabilityReceipt({ ...capabilityReceipt, first: { ...capabilityReceipt.first, capability: { ...capability, instanceId: token } } }, token, instance));
});


test("opt-out smoke fixture only accepts exact native capability and command denial", async t => {
  const { base, state } = await start(t, { optout: true });
  for (let i = 0; i < 3; i++) await fetch(`${base}/api/desktop/identity`);
  await fetch(base);
  const script = await (await fetch(`${base}/smoke.js`)).text();
  assert.match(script, /preflight_independent_team_v2_probe/);
  assert.match(script, /smoke-optout-result/);
  const submit = (body, path = "smoke-optout-result") => fetch(`${base}/${path}`, { method: "POST", headers: { "x-pi-desktop-token":token, "content-type":"application/json" }, body:JSON.stringify(body) });
  assert.equal((await submit(capabilityReceipt, "smoke-capability-result")).status, 403);
  assert.equal((await submit({ ...expectedOptoutReceipt, capability: { status:"verified" } })).status, 400);
  assert.equal((await submit(expectedOptoutReceipt)).status, 204);
  assert.equal(state.optoutReceipt, true);
  assert.equal(state.v2Receipt, false);
  assert.equal((await submit(expectedOptoutReceipt)).status, 403);
});

test("actual panel smoke receipt is a separate required gate, not inferred from raw native IPC", async t=>{
  const sessionPanelBundle=Buffer.from("/* transport fixture only */");
  const {base,state}=await start(t,{sessionPanelBundle});
  const submit=(path,body)=>fetch(base+"/"+path,{method:"POST",headers:{"content-type":"application/json","x-pi-desktop-token":token},body:JSON.stringify(body)});
  assert.equal((await fetch(base+"/smoke-session-panel.js")).status,503);
  for(let i=0;i<3;i++)await fetch(base+"/api/desktop/identity");
  await fetch(base);
  assert.equal(await (await fetch(base+"/smoke-session-panel.js")).text(),sessionPanelBundle.toString());
  assert.match(await (await fetch(base+"/smoke.js")).text(),/queryBeforeClick/);
  assert.equal((await submit("smoke-session-ui-result",expectedSessionUiReceipt)).status,403);
  assert.equal((await submit("smoke-capability-result",capabilityReceipt)).status,204);
  assert.equal((await submit("smoke-command-result",expectedCommandReceipt)).status,204);
  assert.equal((await submit("smoke-v2-result",expectedV2Receipt)).status,204);
  const sessionCapability={...capability,kind:"native-independent-v2-session-rehearsal-capability",sessionOptIn:true};
  assert.equal((await submit("smoke-session-result",{...expectedSessionReceipt,capability:{status:"verified",requestId:"session-cap",capability:sessionCapability}})).status,204);
  assert.equal((await submit("smoke-result",validReceipt)).status,403,"raw actor receipt is not UI acceptance");
  assert.equal((await submit("smoke-session-ui-result",{...expectedSessionUiReceipt,queryBeforeClick:1})).status,400);
  assert.equal((await submit("smoke-session-ui-result",{...expectedSessionUiReceipt,eventCounts:["2","2","2"]})).status,400);
  assert.equal((await submit("smoke-session-ui-result",{...expectedSessionUiReceipt,queryAfterEventNavigation:2})).status,400);
  assert.equal(state.sessionUiReceipt,false);
  assert.equal((await submit("smoke-session-ui-result",expectedSessionUiReceipt)).status,204);
  assert.equal((await submit("smoke-session-ui-result",expectedSessionUiReceipt)).status,403);
  assert.equal((await submit("smoke-result",validReceipt)).status,204);
});
test("actual panel opt-out receipt requires no query or visible action",async t=>{
  const {base,state}=await start(t,{optout:true,sessionPanelBundle:Buffer.from("/* transport fixture */")});
  const submit=(path,body)=>fetch(base+"/"+path,{method:"POST",headers:{"content-type":"application/json","x-pi-desktop-token":token},body:JSON.stringify(body)});
  for(let i=0;i<3;i++)await fetch(base+"/api/desktop/identity");
  await fetch(base);
  assert.equal((await submit("smoke-optout-result",expectedOptoutReceipt)).status,204);
  assert.equal((await submit("smoke-session-ui-optout-result",{...expectedSessionUiOptout,buttonPresent:true})).status,400);
  assert.equal((await submit("smoke-session-ui-optout-result",expectedSessionUiOptout)).status,204);
  assert.ok(state.sessionUiOptoutReceipt);
});
test("native smoke bundles the actual independent React panel and production native client",async()=>{
  const bytes=await buildSessionPanelBundle();
  assert.ok(bytes.length>10000&&bytes.length<=8*1024*1024);
  const text=Buffer.from(bytes).toString();
  assert.ok(text.includes("v2-session-run-probe")&&text.includes("command_independent_team_v2_session_probe")&&text.includes("preflight_independent_team_v2_session_probe"));
});
