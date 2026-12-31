import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { load } from "js-yaml";

const workflow = (name) => {
  const text = readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), "utf8");
  return { text, config: load(text) };
};
const refGuard = "github.ref == 'refs/heads/independent-dev' || (github.event_name == 'pull_request' && github.base_ref == 'independent-dev')";
const commandList = (job) => job.steps.flatMap((step) => step.run ? [step.run] : []);

test("independent workflows have read-only permissions and branch-scoped triggers, including manual runs", () => {
  for (const name of ["independent-checks", "independent-domain", "independent-macos", "independent-windows"]) {
    const { text, config } = workflow(name);
    assert.deepEqual(config.on.push.branches, ["independent-dev"]);
    assert.deepEqual(config.on.pull_request.branches, ["independent-dev"]);
    assert.deepEqual(Object.keys(config.on).sort(), ["pull_request", "push", "workflow_dispatch"]);
    assert.deepEqual(config.permissions, { contents: "read" });
    assert.doesNotMatch(text, /secrets\.|(?:contents|actions|packages|id-token):\s*write|gh\s+release|tauri-action|\bgh\s+workflow\s+run/);
    for (const [id,job] of Object.entries(config.jobs)) {
      const aggregate=name==="independent-checks"&&id==="e2e";
      assert.equal(job.if,aggregate?`always() && (${refGuard})`:refGuard);
      assert.equal(job.permissions, undefined, "no elevated per-job permission");
      const checkout = job.steps.find((step) => step.uses?.startsWith("actions/checkout@"));
      if(aggregate)assert.equal(checkout,undefined,"aggregate needs no executable source checkout");
      else assert.equal(checkout.with["persist-credentials"], false);
    }
  }
});

test("independent checks run full npm and browser E2E gates with the independent Next output", () => {
  const { config } = workflow("independent-checks");
  assert.deepEqual(commandList(config.jobs.checks), ["npm ci", "npx tsc --noEmit", "npm run lint", "npm test"]);
  const e2e = config.jobs["e2e-shards"];
  assert.equal(e2e.env.PI_AGENT_INDEPENDENT_DEV, "1");
  assert.equal(e2e.env.PI_WEB_TELEMETRY, "0");
  assert.equal(e2e.env.PI_WEB_DISABLE_TUNNEL, "1");
  assert.deepEqual(e2e.strategy.matrix.shard,["production","fixture-a","fixture-b"]);
  assert.equal(e2e.strategy["fail-fast"],false);
  assert.equal(e2e.steps.find(step=>step.run==="npm run build").if,"matrix.shard == 'production'");
  assert.ok(commandList(e2e).includes("npx playwright install --with-deps chromium"));
  assert.ok(commandList(e2e).includes("node scripts/independent-e2e-shards.mjs --list"));
  const run=e2e.steps.find(step=>step.name==="Run all assigned real browser scripts");
  assert.equal(run.run,'node scripts/independent-e2e-shards.mjs "$INDEPENDENT_E2E_SHARD"');
  assert.match(run.env.E2E_SERVER_MODE,/matrix\.shard == 'production' && 'start' \|\| ''/);
  assert.match(run.env.INDEPENDENT_E2E_SHARD,/matrix\.shard/);
  assert.equal(config.concurrency["cancel-in-progress"],false);
  const aggregate=config.jobs.e2e;
  assert.equal(aggregate.name,"e2e");assert.equal(aggregate.needs,"e2e-shards");
  assert.match(aggregate.steps[0].env.E2E_SHARDS_RESULT,/needs\.e2e-shards\.result/);
  assert.match(aggregate.steps[0].run,/\[ "\$E2E_SHARDS_RESULT" != success \]/);
  assert.match(aggregate.steps[0].run,/exit 1/);
  assert.equal(aggregate["continue-on-error"],undefined);
});

test("Rust domain fetches the exact lockfile and tests default and wire on MSRV and stable", () => {
  const { config } = workflow("independent-domain");
  const domain = config.jobs.domain;
  assert.deepEqual(domain.strategy.matrix.toolchain, ["1.85.0", "stable"]);
  assert.equal(domain.steps.find((step) => step.uses?.startsWith("dtolnay/rust-toolchain@")).with.components, "rustfmt");
  assert.deepEqual(commandList(domain), [
    "cargo fmt --manifest-path src-tauri/crates/team-domain/Cargo.toml -- --check",
    "cargo fetch --manifest-path src-tauri/crates/team-domain/Cargo.toml --locked",
    "cargo test --manifest-path src-tauri/crates/team-domain/Cargo.toml --offline --locked",
    "cargo test --manifest-path src-tauri/crates/team-domain/Cargo.toml --features wire --offline --locked",
    'rustc --edition 2021 --test src-tauri/public-release-guard.rs -o "$RUNNER_TEMP/pixh-public-release-guard-test" && "$RUNNER_TEMP/pixh-public-release-guard-test"',
  ]);
});

test("Rust store checks the exact lock and database fixtures on MSRV and stable", () => {
  const { config } = workflow("independent-domain");
  const store = config.jobs.store;
  assert.deepEqual(store.strategy.matrix.toolchain, ["1.85.0", "stable"]);
  assert.equal(store.steps.find((step) => step.uses?.startsWith("dtolnay/rust-toolchain@")).with.components, "rustfmt");
  assert.deepEqual(commandList(store).slice(0, 3), [
    "cargo fmt --manifest-path src-tauri/crates/team-store/Cargo.toml -- --check",
    "cargo fetch --manifest-path src-tauri/crates/team-store/Cargo.toml --locked",
    "cargo test --manifest-path src-tauri/crates/team-store/Cargo.toml --offline --locked",
  ]);
  const rehearsal = commandList(store)[3];
  assert.match(rehearsal, /--offline --locked --bin owned-team-rehearsal/);
  assert.match(rehearsal, /--fixture > .*fixture\.json/);
  assert.match(rehearsal, /--stdin < tests\/fixtures\/team-events-v1\.json/);
  assert.match(rehearsal, /cmp .*fixture\.json.*stdin\.json/);
  assert.match(rehearsal, /\.appliedEvents == 28.*\.finalRevision == 28/);
  assert.match(rehearsal, /Invalid rehearsal input accepted/);
  assert.match(rehearsal, /\.ok == false/);
  for (const check of ["abandonedAcknowledgementReconciled", "duplicateIdempotent",
    "lateAttemptRejected", "lateScopeRejected", "orderedReceiptsVerified",
    "restartReplayMatches", "staleRevisionRejected", "temporaryStoreRemoved"]) {
    assert.ok(rehearsal.includes(check));
  }
  assert.match(rehearsal, /\.projection\.workers.*length == 4/);
});

test("native CI checks the real independent overlay and no-default-features without packaging", () => {
  const { config } = workflow("independent-checks");
  const native = config.jobs["native-dev"];
  const commands = commandList(native).join("\n");
  assert.match(commands, /JSON\.stringify\(require\("\.\/src-tauri\/tauri\.independent\.dev\.conf\.json"\)\)/);
  assert.match(commands, /export PI_AGENT_INDEPENDENT_DEV=1/);
  for (const key of ["PI_INDEPENDENT_DATA_ROOT", "PI_AGENT_HOME", "PI_CODING_AGENT_DIR", "PI_TEAM_DIR", "CARGO_TARGET_DIR"]) {
    assert.match(commands, new RegExp(`export ${key}=`));
  }
  assert.match(commands, /cargo check --manifest-path src-tauri\/Cargo\.toml --no-default-features --locked/);
  assert.match(commands, /unset TAURI_SIGNING_PRIVATE_KEY/);
  assert.doesNotMatch(commands, /\bcargo build\b|\btauri build\b|npm run desktop:build/);
  assert.match(commands, /Independent packaging is blocked/);
});

test("native smoke runs real isolated Tauri development launch, not packaging or an HTTP-only test", () => {
  const { config } = workflow("independent-checks");
  const commands = commandList(config.jobs["native-smoke"]).join("\n");
  assert.match(commands, /xvfb xauth dbus-x11/);
  assert.match(commands, /xvfb-run --auto-servernum[\s\S]*dbus-run-session -- node scripts\/independent-native-smoke\.mjs/);
  const harness = readFileSync(new URL("./independent-native-smoke.mjs", import.meta.url), "utf8");
  assert.match(harness, /tauri\.independent\.dev\.conf\.json/);
  assert.match(harness, /cargo\(\["fetch"[\s\S]*?"--locked"\]/);
  assert.match(harness, /cargo\(\["build"[\s\S]*?"--no-default-features", "--features", "independent-query-probe,independent-v2-probe", "--offline", "--locked"\]/);
  assert.match(harness, /spawn\(binary, \[\]/);
  assert.match(harness, /fixture\.state\.receipt, true/);
  assert.match(harness, /fixture\.state\.badNavigation, false/);
  assert.match(harness, /assert\.rejects\(access\(lock\), \{ code: "ENOENT" \}/);
  assert.doesNotMatch(commands + harness, /WEBKIT_DISABLE_SANDBOX|\btauri build\b|TAURI_SIGNING_PRIVATE_KEY\s*=/);
});

test("clean source inventory is a read-only independent gate, never a release action", () => {
  const { config } = workflow("independent-checks");
  assert.deepEqual(commandList(config.jobs["source-inputs"]), ["node scripts/independent-release-inventory.mjs", "node scripts/independent-release-review.mjs"]);
});

test("license evidence uses locked public dependencies and publishes evidence only as a CI artifact", () => {
  const { config } = workflow("independent-checks");
  const job = config.jobs["license-evidence"];
  assert.deepEqual(commandList(job), [
    "npm ci --ignore-scripts",
    "cargo fetch --manifest-path src-tauri/Cargo.toml --locked",
    "cargo fetch --manifest-path src-tauri/crates/team-domain/Cargo.toml --locked",
    "cargo fetch --manifest-path src-tauri/crates/team-store/Cargo.toml --locked",
    "cargo fetch --manifest-path src-tauri/crates/session-history/Cargo.toml --locked",
    "cargo fetch --manifest-path src-tauri/crates/session-runtime/Cargo.toml --locked",
    "cargo fetch --manifest-path src-tauri/crates/language-service/Cargo.toml --locked",
    "cargo fetch --manifest-path src-tauri/crates/independent-launcher/Cargo.toml --locked",
    "cargo fetch --manifest-path src-tauri/crates/plugin-contract/Cargo.toml --locked",
    "cargo fetch --manifest-path src-tauri/crates/plugin-package/Cargo.toml --locked",
    'node scripts/independent-license-audit.mjs > "$RUNNER_TEMP/independent-license-evidence.json"',
    "node scripts/independent-attribution-stage.mjs",
  ]);
  assert.deepEqual(job.steps.filter(step => step.uses?.startsWith("actions/upload-artifact@")).map(step => step.with.name), ["independent-attribution-candidate", "independent-license-source-evidence"]);
});


test("attribution artifact readback is a separate read-only job with pinned download and no package action", () => {
  const { config } = workflow("independent-checks");
  const job = config.jobs["attribution-readback"];
  assert.equal(job.needs, "license-evidence");
  const download = job.steps.find(step => step.uses?.startsWith("actions/download-artifact@"));
  assert.match(download.uses, /^actions\/download-artifact@[a-f0-9]{40}$/);
  assert.equal(download.with.name, "independent-attribution-candidate");
  assert.deepEqual(commandList(job), ["node scripts/independent-attribution-verify.mjs"]);
});


test("runtime input gate uses public locked packages and publishes inventory plus exact Node executable bytes", () => {
  const { config } = workflow("independent-checks");
  const job = config.jobs["runtime-input-evidence"];
  assert.deepEqual(commandList(job), ["npm ci --ignore-scripts", "node scripts/independent-runtime-stage.mjs"]);
  const artifact = job.steps.find(step => step.uses?.startsWith("actions/upload-artifact@")).with;
  assert.equal(artifact.name, "independent-runtime-input-evidence");
  assert.match(artifact.path, /independent-runtime-inputs\.json$/);
  const payload=job.steps.filter(step=>step.uses?.startsWith("actions/upload-artifact@"))[1].with;
  assert.equal(payload.name,"independent-node-binary-payload");
  assert.match(payload.path,/independent-node-binary-payload\/$/);
  assert.equal(payload["if-no-files-found"],"error");
  assert.equal(payload["retention-days"],7);
  const npmPayload=job.steps.find(step=>step.with?.name==="independent-npm-runtime-payload").with;
  assert.match(npmPayload.path,/independent-npm-runtime-payload\/$/);
  assert.equal(npmPayload["include-hidden-files"],true);
  assert.equal(npmPayload["if-no-files-found"],"error");
});


test("standalone trace evidence uses one real build and publishes inventory plus partial static/public bytes", () => {
  const { config } = workflow("independent-checks");
  const job = config.jobs["standalone-trace-evidence"];
  assert.deepEqual(commandList(job), ["npm ci", "node scripts/independent-standalone-trace.mjs"]);
  const artifact = job.steps.find(step => step.uses?.startsWith("actions/upload-artifact@")).with;
  assert.equal(artifact.name, "independent-standalone-trace-evidence");
  assert.match(artifact.path, /independent-standalone-trace\.json$/);
  const payload=job.steps.filter(step=>step.uses?.startsWith("actions/upload-artifact@"))[1].with;
  assert.equal(payload.name,"independent-web-asset-payload");
  assert.match(payload.path,/independent-web-asset-payload\/$/);
  assert.equal(payload["if-no-files-found"],"error");
  assert.equal(payload["retention-days"],7);
  const standalone=job.steps.filter(step=>step.uses?.startsWith("actions/upload-artifact@"))[2].with;
  assert.equal(standalone.name,"independent-next-standalone-payload");
  assert.match(standalone.path,/independent-next-standalone-payload\/$/);
  assert.equal(standalone["include-hidden-files"],true);
  assert.equal(standalone["if-no-files-found"],"error");
});


test("candidate readback binds only same-run independent artifacts with required evidence jobs", () => {
  const { config } = workflow("independent-checks");
  const job = config.jobs["candidate-evidence-readback"];
  assert.deepEqual(job.needs, ["attribution-readback", "runtime-input-evidence", "standalone-trace-evidence", "native-smoke", "packaged-launcher-native"]);
  const downloads = job.steps.filter(step => step.uses?.startsWith("actions/download-artifact@"));
  assert.deepEqual(downloads.map(step => step.with.name), ["independent-attribution-candidate", "independent-runtime-input-evidence", "independent-standalone-trace-evidence", "independent-native-smoke-evidence", "independent-web-asset-payload", "independent-node-binary-payload", "independent-npm-runtime-payload", "independent-next-standalone-payload", "independent-native-probe-binary", "independent-sdk-runtime-package-payload", "independent-native-nonprobe-binary", "independent-packaged-launcher-native"]);
  assert.ok(downloads.every(step => Object.keys(step.with).sort().join(",") === "name,path"));
  assert.equal(commandList(job).length,2);
  assert.match(commandList(job)[0],/libwebkit2gtk-4.1-dev/);
  assert.match(commandList(job)[0],/xvfb xauth dbus-x11/);
  assert.equal(commandList(job)[1],'xvfb-run --auto-servernum --server-args="-screen 0 1600x1000x24" dbus-run-session -- node scripts/independent-candidate-evidence.mjs');
  const manifest=job.steps.find(step=>step.uses?.startsWith("actions/upload-artifact@")).with;
  assert.equal(manifest.name,"independent-preassembly-gap-evidence");
  assert.match(manifest.path,/independent-preassembly-evidence\.json$/);
  assert.equal(manifest["if-no-files-found"],"error");
});

test("stable Linux store gate exercises all real synthetic Node-to-Rust bridge tests",()=>{
  const workflow=load(readFileSync(new URL("../.github/workflows/independent-domain.yml",import.meta.url),"utf8"));
  const bridge=workflow.jobs.store.steps.find(x=>x.name==="Verify actual pinned Rust session process through Node contract");
  assert.equal(bridge.if,"matrix.toolchain == 'stable'");
  assert.equal(bridge.env.PI_INDEPENDENT_V2_SESSION_BRIDGE_TEST,"1");
  assert.match(bridge.run,/cargo build --manifest-path src-tauri\/crates\/team-store\/Cargo.toml --offline --locked --bin owned-team-v2-session-rehearsal/);
  assert.match(bridge.run,/sha256sum "\$binary"/);
  assert.match(bridge.run,/install -m 0755 "\$binary" "\$stage\/owned-team-v2-session-rehearsal"/);
  assert.match(bridge.run,/cmp "\$binary" "\$stage\/owned-team-v2-session-rehearsal"/);
  assert.ok(bridge.run.includes('test "$(stat -c %h "$binary")" = 1'));
  assert.match(bridge.run,/node --test --test-reporter=tap lib\/team-contract\/native-v2-session-process.test.mjs/);
  for(const marker of ["# tests 6","# pass 6","# fail 0","# skipped 0"])assert.ok(bridge.run.includes(marker));
});

test("standalone Rust history CI checks actual MSRV, stable and real TypeScript parity", () => {
  const { config } = workflow("independent-domain");
  const job = config.jobs["session-history"];
  assert.deepEqual(job.strategy.matrix.toolchain, ["1.85.0", "stable"]);
  const commands = commandList(job);
  assert.deepEqual(commands.slice(0, 4), [
    "cargo fmt --manifest-path src-tauri/crates/session-history/Cargo.toml -- --check",
    "cargo fetch --manifest-path src-tauri/crates/session-history/Cargo.toml --locked",
    "cargo test --manifest-path src-tauri/crates/session-history/Cargo.toml --offline --locked",
    "npm ci --ignore-scripts",
  ]);
  const bridge = job.steps.find(step => step.env?.PI_RUST_SESSION_HISTORY_TEST === "1");
  assert.equal(bridge.if, "matrix.toolchain == 'stable'");
  assert.equal(bridge.env.PI_RUST_SESSION_HISTORY_TEST, "1");
  assert.match(bridge.run, /cargo build --manifest-path src-tauri\/crates\/session-history\/Cargo.toml --offline --locked/);
  assert.match(bridge.run, /node --test --test-reporter=tap lib\/session-history-rust-parity.test.mjs/);
  for (const marker of ["# tests 4", "# pass 4", "# fail 0", "# skipped 0"]) assert.ok(bridge.run.includes(marker));
});

test("explicit native history endpoint CI uses exact installed single-inode binary and never opaque skips", () => {
  const { config } = workflow("independent-domain");
  const job = config.jobs["session-history"];
  const route = job.steps.find(step => step.env?.PI_RUST_SESSION_HISTORY_ROUTE_TEST === "1");
  assert.equal(route.if, "matrix.toolchain == 'stable'");
  assert.match(route.run, /install -m 0755 "\$binary" "\$stage\/session-history"/);
  assert.match(route.run, /cmp "\$binary" "\$stage\/session-history"/);
  assert.ok(route.run.includes('test "$(stat -c %h "$binary")" = 1'));
  assert.match(route.run, /sha256sum "\$binary" .*"\$binary.sha256"/);
  assert.match(route.run, /node --test --test-reporter=tap app\/api\/sessions\/rust-history-route.test.mjs/);
  for (const marker of ["# tests 3", "# pass 3", "# fail 0", "# skipped 0"]) assert.ok(route.run.includes(marker));
  const next = readFileSync(new URL("../next.config.ts", import.meta.url), "utf8");
  assert.ok(next.includes('"src-tauri/crates/session-history/target/**"'));
});

test("actual history preview browser gate is mandatory in stable Linux history job after the pinned route test", () => {
  const { config } = workflow("independent-domain");
  const steps = config.jobs["session-history"].steps;
  const route = steps.findIndex(step => step.name === "Verify actual opted-in persisted context route through pinned Rust history binary");
  const install = steps.findIndex(step => step.run === "npx playwright install --with-deps chromium");
  const preview = steps.findIndex(step => step.run === "node e2e/rust-history-preview.mjs");
  assert.ok(route >= 0 && route < install && install < preview);
  assert.equal(steps[install].if, "matrix.toolchain == 'stable'");
  assert.equal(steps[preview].if, "matrix.toolchain == 'stable'");
  assert.equal(steps[preview].env.PI_RUST_SESSION_HISTORY_ROUTE_TEST, "1");
  assert.equal(steps[preview]["continue-on-error"], undefined);
});


test("standalone Rust session runtime CI checks actual MSRV, stable and real journal execution", () => {
  const { config } = workflow("independent-domain");
  const job = config.jobs["session-runtime"];
  assert.deepEqual(job.strategy.matrix.toolchain, ["1.85.0","stable"]);
  assert.deepEqual(commandList(job).slice(0,4), [
    "cargo fmt --manifest-path src-tauri/crates/session-runtime/Cargo.toml -- --check",
    "cargo fetch --manifest-path src-tauri/crates/session-runtime/Cargo.toml --locked",
    "cargo test --manifest-path src-tauri/crates/session-runtime/Cargo.toml --offline --locked",
    "npm ci --ignore-scripts",
  ]);
  const bridge = job.steps.find(step => step.env?.PI_RUST_SESSION_RUNTIME_TEST === "1");
  assert.equal(bridge.if, "matrix.toolchain == 'stable'");
  assert.ok(bridge.run.includes("node --test --test-reporter=tap lib/session-runtime-rust-rehearsal.test.mjs"));
  for (const marker of ["# tests 2", "# pass 2", "# fail 0", "# skipped 0"]) assert.ok(bridge.run.includes(marker));
});


test("actual incremental Rust run transport gates fixed single-link binary and all real tests", () => {
  const {config}=workflow("independent-domain");
  const job=config.jobs["session-runtime"];
  const transport=job.steps.find(step=>step.env?.PI_RUST_SESSION_RUNTIME_TRANSPORT_TEST==="1");
  assert.equal(transport.if,"matrix.toolchain == 'stable'");
  assert.ok(transport.run.includes('install -m 0755 "$binary" "$stage/session-runtime"'));
  assert.ok(transport.run.includes('cmp "$binary" "$stage/session-runtime"'));
  assert.ok(transport.run.includes('test "$(stat -c %h "$binary")" = 1'));
  assert.ok(transport.run.includes("sha256sum \"$binary\" | cut -d' ' -f1 > \"$binary.sha256\""));
  assert.ok(transport.run.includes("node --test --test-reporter=tap lib/session-runtime-native.test.mjs"));
  for(const marker of ["# tests 6","# pass 6","# fail 0","# skipped 0"])assert.ok(transport.run.includes(marker));
  assert.equal(transport["continue-on-error"],undefined);
});


test("native provider response step CI requires actual parser-to-reducer evidence", () => {
  const {config}=workflow("independent-domain");
  const job=config.jobs["session-runtime"];
  const gate=job.steps.find(step=>step.env?.PI_RUST_PROVIDER_STREAM_TEST==="1");
  assert.equal(gate.if,"matrix.toolchain == 'stable'");
  assert.ok(gate.run.includes("node --test --test-reporter=tap lib/session-runtime-provider-stream.test.mjs"));
  for(const marker of ["# tests 2","# pass 2","# fail 0","# skipped 0"]) assert.ok(gate.run.includes(marker));
  assert.equal(gate["continue-on-error"],undefined);
});

test("dedicated independent launcher performs actual pinned Node custody tests and real nonpackaging native build", () => {
  const domain=workflow("independent-domain").config.jobs["independent-launcher"];
  assert.deepEqual(domain.strategy.matrix.toolchain,["1.85.0","stable"]);
  const fixture=commandList(domain).join("\n");
  assert.ok(fixture.includes("PI_INDEPENDENT_LAUNCHER_TEST_NODE_SHA256"));
  assert.ok(fixture.includes("cargo test --manifest-path src-tauri/crates/independent-launcher/Cargo.toml --locked --offline -- --nocapture"));
  assert.ok(fixture.includes("owned child cleanup verified"));
  assert.ok(fixture.includes("5 passed; 0 failed"));
  assert.ok(fixture.includes("independent-exclusive-launch-custody-v1: second admission refused before spawn; actual Node retains lease after parent descriptor drop; direct exit permits exact reopen"));
  assert.ok(fixture.includes("independent-private-upgrade-v1: atomic exact old-new exchange, live lease and stale/foreign refusal, retained profile, digest-selected rollback verified"));
  assert.ok(fixture.includes("independent-development-install-v1: exact portable source and atomic no-replace materialization, shared launch lease, byte-scoped removal, preserved profile and reinstall verified"));
  const native=workflow("independent-checks").config.jobs["packaged-launcher-native"];
  const build=commandList(native).join("\n");
  assert.ok(build.includes("node scripts/independent-packaged-native.mjs stage"));
  const producer=readFileSync(new URL("./independent-packaged-native.mjs",import.meta.url),"utf8");
  assert.ok(producer.includes('PI_INDEPENDENT_PACKAGED_LAUNCH_REHEARSAL_BUILD:"1"'));
  assert.ok(producer.includes("tauri.independent.packaged-rehearsal.conf.json"));
  assert.ok(producer.includes('"--no-default-features"'));
  assert.ok(producer.includes('"--offline"'));
  assert.ok(producer.includes('"--locked"'));
  assert.ok(producer.includes('"--message-format=json"'));
  const upload=native.steps.find(step=>step.uses?.startsWith("actions/upload-artifact@"));
  assert.equal(upload.with.name,"independent-packaged-launcher-native");
  assert.match(upload.with.path,/independent-packaged-launcher-native\/$/);
  assert.equal(upload.with["if-no-files-found"],"error");
  assert.doesNotMatch(build,/\btauri build\b|npm run desktop:build/);
});

test("optional native HTTP feature is actually tested; default CLI refuses it before fixed fixture run", () => {
  const {config}=workflow("independent-domain");
  const steps=config.jobs["session-runtime"].steps;
  const actual=steps.findIndex(step=>step.name==="Verify real opt-in native loopback provider HTTP framing and cancellation");
  const cli=steps.findIndex(step=>step.name==="Rehearse the fixed opt-in native HTTP CLI without live providers");
  const provider=steps.findIndex(step=>step.env?.PI_RUST_PROVIDER_STREAM_TEST==="1");
  assert.ok(provider>=0&&provider<actual&&actual<cli);
  assert.match(steps[actual].run,/cargo test .*--features synthetic-http .*provider_http/);
  assert.ok(steps[actual].run.includes("10 passed; 0 failed"));
  assert.ok(steps[cli].run.includes('test "$rejected" = 2'));
  assert.ok(steps[cli].run.includes("-- --synthetic-provider-http"));
  for(const marker of ["--synthetic-owned-provider-run","PI_RUST_OWNED_PROVIDER_RUN_TEST=1","lib/session-runtime-owned-provider.test.mjs","# tests 2","# pass 2","# fail 0","# skipped 0"])assert.ok(steps[cli].run.includes(marker));
  assert.ok(steps[cli].run.includes(".executionAuthorized == false"));
  assert.equal(steps[cli]["continue-on-error"],undefined);
});

test("durable synthetic queue custody requires the real CLI and exact held-state receipt", () => {
  const {config}=workflow("independent-domain");
  const step=config.jobs["session-runtime"].steps.find(s=>s.name==="Verify durable queue custody from the actual default native CLI");
  assert.equal(step.if,"matrix.toolchain == 'stable'");
  assert.equal(step["continue-on-error"],undefined);
  for(const marker of ['"$binary" --synthetic-queue-custody','r.executionAuthorized,false','r.temporaryStoreRemoved,true','held_uncertain','held_unsent','snapshot.textSha256','a.sha256','a.byteLength'])assert.ok(step.run.includes(marker));
  assert.ok(config.jobs["session-runtime"].steps.indexOf(step)<config.jobs["session-runtime"].steps.findIndex(s=>s.name==="Verify real opt-in native loopback provider HTTP framing and cancellation"));
});

test("real synthetic queue custody and SDK fixture are mandatory on stable Linux default Rust",()=>{
  const {config}=workflow("independent-domain");
  const steps=config.jobs["session-runtime"].steps;
  const step=steps.find(s=>s.env?.PI_RUST_SESSION_RUNTIME_QUEUE_TRANSPORT_TEST==="1");
  assert.equal(step.if,"matrix.toolchain == 'stable'");
  assert.equal(step.env.NODE_ENV,"test");
  assert.equal(step["continue-on-error"],undefined);
  for(const marker of ['stat -c %h','"$binary.sha256"','lib/session-runtime-queue-transport.test.mjs lib/owned-input-custody-bridge.test.mjs','# tests 21','# pass 21','# fail 0','# skipped 0'])assert.ok(step.run.includes(marker));
  assert.ok(steps.indexOf(step)>steps.findIndex(s=>s.env?.PI_RUST_SESSION_RUNTIME_TRANSPORT_TEST==="1"));
  assert.ok(steps.indexOf(step)<steps.findIndex(s=>s.name==="Verify real opt-in native loopback provider HTTP framing and cancellation"));
});

test("pinned SDK before/after actual queue overlay fixture must pass with no skips",()=>{
  const {config}=workflow("independent-domain");
  const step=config.jobs["session-runtime"].steps.find(s=>s.name==="Verify actual pinned SDK ownership overlay in disposable fixture");
  assert.equal(step.if,"matrix.toolchain == 'stable'");
  assert.equal(step.env.NODE_ENV,"test");
  assert.equal(step["continue-on-error"],undefined);
  for(const marker of ["lib/owned-sdk-queue-overlay.test.mjs lib/owned-native-queue-capture.test.mjs lib/private-owned-sdk-artifact.test.mjs","# tests 38","# pass 38","actual owned SDK fixed installed history persists exactly one leading system metadata","# fail 0","# skipped 0"])assert.ok(step.run.includes(marker));
});

test("isolated SDK dependency proof is mandatory and never uses workspace npm install",()=>{
  const {config}=workflow("independent-domain");
  const job=config.jobs["isolated-owned-sdk"],step=job.steps.find(s=>s.name==="Verify actual isolated owned SDK install and native queue receipts");
  assert.equal(job["runs-on"],"ubuntu-latest");
  assert.equal(job["timeout-minutes"],20);
  assert.equal(job["continue-on-error"],undefined);
  assert.equal(step.env.NODE_ENV,"test");
  assert.equal(step.env.PI_OWNED_SDK_ISOLATED_TEST,"1");
  for(const marker of ["test ! -e node_modules","node --test --test-reporter=tap scripts/fixtures/private-owned-sdk-isolated-run.mjs","# tests 1","# pass 1","# fail 0","# skipped 0","verified-isolated-installed-sdk-fixture","verified-private-owned-sdk-tool-loop","verified-private-owned-sdk-cancel-control","nodeVersion","treeSha256","closureSha256","applicationSessionFactory","foreignServicesRejected"])assert.ok(step.run.includes(marker));
  assert.ok(!job.steps.some(s=>s.run?.includes("npm ci")));
  const installer=readFileSync(new URL("./fixtures/private-owned-sdk-artifact.mjs",import.meta.url),"utf8");
  for(const marker of ["node,[npmCli,'ci','--ignore-scripts','--omit=dev'","private SDK workspace dependency tree must be absent","private SDK dependency token mismatch","private SDK isolated dependency resolution escape","private SDK isolated dependency scope already used","private SDK isolated dependency scope inactive","private-user.npmrc","private-global.npmrc"])assert.ok(installer.includes(marker));
});


test("actual subagent owned factory startup gate uses fixed pinned dependencies, never skips",()=>{
 const {config}=workflow("independent-domain");
 const step=config.jobs["session-runtime"].steps.find(s=>s.name==="Verify actual subagent startup through explicit owned session factory");
 assert.equal(step.if,"matrix.toolchain == 'stable'");
 assert.equal(step["continue-on-error"],undefined);
 for(const marker of ["explicit owned SDK provider|explicit invalid subagent","lib/subagent-runtime.integration.test.mjs","# tests 2","# pass 2","# fail 0","# skipped 0"])assert.ok(step.run.includes(marker));
});

test("actual private RPC state boundary requires a real owned wrapper fixture",()=>{
  const {config}=workflow("independent-domain");
  const step=config.jobs["session-runtime"].steps.find(s=>s.name==="Verify actual private owned RPC wrapper startup and state");
  assert.equal(step.if,"matrix.toolchain == 'stable'");
  assert.equal(step["continue-on-error"],undefined);
  assert.equal(step.env.NODE_ENV,"test");
  for(const marker of ["lib/rpc-local-owned-start.integration.test.mjs","# tests 1","# pass 1","# fail 0","# skipped 0"])assert.ok(step.run.includes(marker));
});

test("Windows and SDK26 Intel queues are isolated from core CI without weakening mandatory platform checks",()=>{
  const {config:core}=workflow("independent-checks"),{config:mac,text}=workflow("independent-macos");
  assert.equal(core.concurrency.group,"independent-core-checks-${{ github.ref }}");
  assert.equal(mac.concurrency.group,"independent-macos-platform-${{ github.ref }}");
  assert.equal(core.concurrency["cancel-in-progress"],false);
  assert.equal(mac.concurrency["cancel-in-progress"],false);
  const {config:win}=workflow("independent-windows");
  assert.equal(win.concurrency.group,"independent-windows-platform-${{ github.ref }}");
  assert.equal(win.concurrency["cancel-in-progress"],false);
  assert.deepEqual(Object.keys(win.jobs),["windows-native-preassembly"]);
  const windowsGate=win.jobs["windows-native-preassembly"];
  assert.equal(windowsGate["runs-on"],"windows-latest");
  assert.equal(windowsGate.needs,undefined);
  assert.equal(windowsGate["continue-on-error"],undefined);
  assert.ok(windowsGate.steps.every(step=>step.if===undefined&&step["continue-on-error"]===undefined));
  assert.equal(core.jobs["windows-native-preassembly"],undefined);
  assert.ok(core.jobs["candidate-evidence-readback"]);
  assert.equal(core.jobs["macos-intel-native-preassembly"],undefined);
  assert.deepEqual(Object.keys(mac.jobs),["macos-intel-native-preassembly"]);
  const gate=mac.jobs["macos-intel-native-preassembly"];
  assert.equal(gate["runs-on"],"macos-26-intel");
  assert.equal(gate["continue-on-error"],undefined);
  assert.deepEqual(commandList(gate),[
    "cargo fetch --manifest-path src-tauri/Cargo.toml --locked --target x86_64-apple-darwin",
    "node scripts/independent-macos-intel-preassembly.mjs",
    "npm ci",
    "node scripts/independent-standalone-trace.mjs --macos-intel-private",
  ]);
  assert.ok(gate.steps.every(step=>step.if===undefined&&step["continue-on-error"]===undefined));
  assert.equal(gate.steps.filter(step=>step.uses?.startsWith("actions/upload-artifact@")).length,4);
  assert.doesNotMatch(text,/gh release|secrets\.|workflow_run:|continue-on-error:/);
});

test("packaged launcher Linux dependency step remains bounded and mandatory",()=>{
  const job=workflow("independent-checks").config.jobs["packaged-launcher-native"];
  const step=job.steps.find(row=>row.name==="Install Linux desktop dependencies");
  assert.equal(job["timeout-minutes"],35);
  assert.equal(step["timeout-minutes"],8);
  assert.equal(step["continue-on-error"],undefined);
  assert.equal(step.if,undefined);
  assert.equal(step.run.trim(),"sudo apt-get -o Acquire::Retries=2 -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 update\nsudo apt-get -o Acquire::Retries=2 -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 -o DPkg::Lock::Timeout=60 install --yes libayatana-appindicator3-dev libgtk-3-dev libwebkit2gtk-4.1-dev librsvg2-dev binutils");
  assert.ok(commandList(job).includes("node scripts/independent-packaged-native.mjs stage"));
});

test("original language-service runs offline default and fixed synthetic stdio tests on MSRV and stable, without production launch",()=>{
  const job=workflow("independent-domain").config.jobs["language-service"];
  assert.deepEqual(job.strategy.matrix.toolchain,["1.85.0","stable"]);
  assert.deepEqual(commandList(job),[
    "cargo fmt --manifest-path src-tauri/crates/language-service/Cargo.toml -- --check",
    "cargo fetch --manifest-path src-tauri/crates/language-service/Cargo.toml --locked",
    "cargo test --manifest-path src-tauri/crates/language-service/Cargo.toml --offline --locked --no-default-features",
    "cargo test --manifest-path src-tauri/crates/language-service/Cargo.toml --offline --locked --features synthetic-stdio",
  ]);
});

test("pure plugin-contract runs offline fmt, clippy and tests on MSRV and stable without runtime or IO",()=>{
  const job=workflow("independent-domain").config.jobs["plugin-contract"];
  assert.deepEqual(job.strategy.matrix.toolchain,["1.85.0","stable"]);
  assert.deepEqual(commandList(job),[
    "cargo fmt --manifest-path src-tauri/crates/plugin-contract/Cargo.toml -- --check",
    "cargo fetch --manifest-path src-tauri/crates/plugin-contract/Cargo.toml --locked",
    "cargo clippy --manifest-path src-tauri/crates/plugin-contract/Cargo.toml --offline --locked --all-targets -- -D warnings",
    "cargo test --manifest-path src-tauri/crates/plugin-contract/Cargo.toml --offline --locked",
  ]);
});

test("signed plugin-package runs offline fmt, clippy and tests on MSRV and stable without WASM runtime",()=>{
  const job=workflow("independent-domain").config.jobs["plugin-package"];
  assert.deepEqual(job.strategy.matrix.toolchain,["1.85.0","stable"]);
  assert.deepEqual(commandList(job),[
    "cargo fmt --manifest-path src-tauri/crates/plugin-package/Cargo.toml -- --check",
    "cargo fetch --manifest-path src-tauri/crates/plugin-package/Cargo.toml --locked",
    "cargo clippy --manifest-path src-tauri/crates/plugin-package/Cargo.toml --offline --locked --all-targets -- -D warnings",
    "cargo test --manifest-path src-tauri/crates/plugin-package/Cargo.toml --offline --locked",
  ]);
});
