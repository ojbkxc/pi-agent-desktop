import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { createJiti } from "jiti";
const jiti = createJiti(import.meta.url);
const {
  decodeTeamEnvelopeJson, decodeTeamEventJson, encodeTeamEnvelopeJson, encodeTeamEventJson, MAX_TEAM_EVENT_WIRE_BYTES,
} = await jiti.import("./event-wire.ts");
const { TeamExecutionContractError } = await jiti.import("./worker-projection.ts");
const fixture = JSON.parse(await readFile(new URL("../../tests/fixtures/team-events-v1.json", import.meta.url), "utf8"));
const cases = JSON.parse(await readFile(new URL("../../tests/fixtures/team-event-wire-cases-v1.json", import.meta.url), "utf8"));

test("all 28 shared events round-trip, every command kind covered exactly by v1 codec", () => {
  assert.equal(fixture.events.length, 28);
  const kinds = new Set();
  for (const row of fixture.events) {
    const raw = JSON.stringify(row);
    const decoded = decodeTeamEventJson(raw);
    assert.deepEqual(decoded, row);
    assert.deepEqual(JSON.parse(encodeTeamEventJson(decoded)), row);
    assert.deepEqual(decodeTeamEnvelopeJson(encodeTeamEnvelopeJson(decoded.envelope)), row.envelope);
    kinds.add(decoded.envelope.command.type);
  }
  assert.deepEqual([...kinds].sort(), [
    "accept_result", "admit_attempt", "observe_activity", "observe_host", "reconcile_attempt",
    "record_delivery", "register_task", "reject_result", "report_result", "request_cancel",
  ]);
});

test("language-neutral raw JSON cases (including escaped duplicate keys) match expected static validity", () => {
  assert.ok(cases.length > 50);
  for (const row of cases) {
    const decode = row.kind === "event" ? decodeTeamEventJson : decodeTeamEnvelopeJson;
    if (row.valid) assert.doesNotThrow(() => decode(row.json), row.name);
    else assert.throws(() => decode(row.json), TeamExecutionContractError, row.name);
  }
});

test("each variant rejects missing, null, extra, incompatible fields; no input mutation", () => {
  for (const row of fixture.events) {
    const original = structuredClone(row);
    for (const field of Object.keys(row.envelope.command)) {
      const missing = structuredClone(row);
      delete missing.envelope.command[field];
      assert.throws(() => decodeTeamEventJson(JSON.stringify(missing)), TeamExecutionContractError);
      const nulled = structuredClone(row);
      nulled.envelope.command[field] = null;
      assert.throws(() => encodeTeamEventJson(nulled), TeamExecutionContractError);
    }
    const extra = structuredClone(row);
    extra.envelope.command.extra = false;
    assert.throws(() => encodeTeamEventJson(extra), TeamExecutionContractError);
    assert.deepEqual(encodeTeamEventJson(row), encodeTeamEventJson(original));
    assert.deepEqual(row, original);
  }
});

test("large input fails closed instead of unbounded parse; decoded -0 canonicalizes", () => {
  const row = fixture.events[0];
  assert.throws(() => decodeTeamEventJson(JSON.stringify(row) + " ".repeat(MAX_TEAM_EVENT_WIRE_BYTES)), TeamExecutionContractError);
  const negativeZero = JSON.stringify(row).replace('"expectedRevision":0', '"expectedRevision":-0');
  assert.equal(Object.is(decodeTeamEventJson(negativeZero).envelope.expectedRevision, 0), true);
});

test("event codec is static only: no self-review authorization or state synthesis", () => {
  const row = structuredClone(fixture.events.find((e) => e.envelope.command.type === "accept_result"));
  row.envelope.command.reviewerId = row.envelope.command.identity.workerId;
  assert.deepEqual(decodeTeamEventJson(JSON.stringify(row)), row, "the domain/replay, not static codec, decides validity of actual review");
});
