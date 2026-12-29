import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { AgentEventLog, parseResumePoint } = await jiti.import("./agent-event-log.ts");

const delta = { type: "message_update", message: { role: "assistant", content: [] }, assistantMessageEvent: { type: "text_delta", delta: "x" } };
const end = (id) => ({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: id }] } });

test("numbers every event but keeps only what a reconnecting page cannot rebuild", () => {
  const log = new AgentEventLog();
  assert.equal(log.append({ type: "agent_start" }), 1);
  assert.equal(log.append(delta), 2);
  assert.equal(log.append({ type: "tool_execution_update", toolCallId: "c", toolName: "bash", partialResult: {} }), 3);
  assert.equal(log.append(end("a")), 4);
  assert.equal(log.lastSeq, 4);
  assert.deepEqual(log.since(log.epoch, 0).map((entry) => entry.seq), [1, 4]);
  assert.deepEqual(log.since(log.epoch, 1).map((entry) => entry.seq), [4]);
  assert.deepEqual(log.since(log.epoch, 4), []);
});

test("refuses a point it cannot answer for: another epoch, a future number, or one past what it dropped", () => {
  const log = new AgentEventLog(3, Number.MAX_SAFE_INTEGER);
  for (let index = 0; index < 5; index += 1) log.append(end(String(index)));
  assert.equal(log.since("00000000-0000-4000-8000-000000000000", 4), null);
  assert.equal(log.since(log.epoch, 6), null);
  assert.equal(log.since(log.epoch, -1), null);
  // Events 1 and 2 were dropped to stay within three: a page at 1 missed event 2 for good.
  assert.equal(log.since(log.epoch, 1), null);
  assert.deepEqual(log.since(log.epoch, 2).map((entry) => entry.seq), [3, 4, 5]);
});

test("a byte cap drops the oldest events and marks the gap", () => {
  const log = new AgentEventLog(1_000, 400);
  log.append(end("x".repeat(150)));
  log.append(end("y".repeat(150)));
  log.append(end("z".repeat(150)));
  assert.equal(log.since(log.epoch, 0), null);
  assert.deepEqual(log.since(log.epoch, 2).map((entry) => entry.seq), [3]);
});

test("two logs never share an epoch", () => {
  assert.notEqual(new AgentEventLog().epoch, new AgentEventLog().epoch);
});

test("parses only a well-formed resume point", () => {
  const epoch = "44444444-4444-4444-8444-444444444444";
  assert.deepEqual(parseResumePoint(`${epoch}:12`), { epoch, seq: 12 });
  assert.equal(parseResumePoint(null), null);
  assert.equal(parseResumePoint(`${epoch}`), null);
  assert.equal(parseResumePoint(`${epoch}:-1`), null);
  assert.equal(parseResumePoint(`nope:1`), null);
  assert.equal(parseResumePoint(`${epoch}:1234567890123456`), null);
});

test("the 4 MiB log limit measures serialized UTF-8, not UTF-16 code units",()=>{
  const sample=end("汉".repeat(80)+"🙂");
  const wire=JSON.stringify(sample);
  assert.ok(Buffer.byteLength(wire,"utf8")>wire.length);
  // One CJK record fits. Two UTF-16 lengths would fit, but two encoded
  // records exceed the real byte budget and the earlier replay must be refused.
  const budget=Buffer.byteLength(wire,"utf8")+20;
  assert.ok(wire.length*2<budget);
  const log=new AgentEventLog(1000,budget);
  log.append(sample);log.append(sample);
  assert.equal(log.since(log.epoch,0),null);
  assert.deepEqual(log.since(log.epoch,1).map(item=>item.seq),[2]);
});

test("unknown future delta types are retained instead of assumed rebuildable",()=>{
  const log=new AgentEventLog();
  const unknown={type:"message_update",assistantMessageEvent:{type:"future_delta",opaque:"retain"}};
  const seq=log.append(unknown);
  assert.deepEqual(log.since(log.epoch,0),[{seq,event:unknown}]);
});
