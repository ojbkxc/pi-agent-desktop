import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { asSessionHistoryEntries, buildSessionContext, sliceActiveBranch } =
  await createJiti(import.meta.url).import("./session-history-projection.ts");

const timestamp = "2026-01-01T00:00:00.000Z";
const message = (id, parentId, role = "user") => ({
  type: "message", id, parentId, timestamp, message: { role, content: id },
});

test("application history adapter preserves unknown entry payload and ancestry without mutating input", () => {
  const data = [
    message("root", null),
    { type: "future_extension_entry", id: "opaque", parentId: "root", timestamp, extensionData: { opaque: [42] } },
    { type: "custom_message", id: "custom", parentId: "opaque", timestamp, customType: "test", display: true, content: "extension", details: { preserved: true } },
    message("answer", "custom", "assistant"),
    message("other-branch", "root"),
  ];
  const prior = structuredClone(data);
  const history = asSessionHistoryEntries(data);
  assert.equal(history[1], data[1], "the adapter does not rewrite unknown entry kinds");
  const newest = buildSessionContext(history, "answer", { tail: 1 });
  const older = buildSessionContext(history, newest.oldestEntryId, { tail: 1, excludeLeaf: true });
  assert.deepEqual(newest.entryIds, ["answer"]);
  assert.deepEqual(older.entryIds, ["root", "custom"]);
  assert.deepEqual(older.messages[1].details, { preserved: true });
  assert.equal(older.hasMore, false);
  assert.deepEqual(data, prior);
});

test("corrupt graph rejects cycles across pages, inactive branches and duplicate ids", () => {
  const cycle = [message("a", "b"), message("b", "a")];
  assert.throws(() => asSessionHistoryEntries(cycle), /Cyclic session history/);
  assert.throws(() => buildSessionContext(cycle, "b", { tail: 1 }), /Cyclic session history/);
  assert.throws(() => sliceActiveBranch(cycle, "b", 1, true), /Cyclic session history/);
  assert.throws(() => asSessionHistoryEntries([message("root", null), ...cycle]), /Cyclic session history/);
  assert.throws(() => asSessionHistoryEntries([message("a", null), message("a", null)]), /Invalid session history entry identity/);
  assert.throws(() => buildSessionContext([message("a", null), message("a", null)], "a"), /Invalid session history entry identity/);
  assert.throws(() => asSessionHistoryEntries([message("a", "a")]), /Cyclic session history/);
});

test("dangling parent cannot claim another loadable page", () => {
  const history = asSessionHistoryEntries([message("available", "missing")]);
  const context = buildSessionContext(history, "available", { tail: 1 });
  assert.deepEqual(context.entryIds, ["available"]);
  assert.equal(context.oldestEntryId, "available");
  assert.equal(context.hasMore, false);
});
