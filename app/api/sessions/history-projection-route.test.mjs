import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

// Isolate all incidental settings/catalog reads as well as the JSONL inputs.
const isolatedHome = await mkdtemp(join(tmpdir(), "pi-history-home-"));
process.env.PI_AGENT_HOME = isolatedHome;
process.env.PI_CODING_AGENT_DIR = join(isolatedHome, "agent");
after(async () => rm(isolatedHome, { recursive: true, force: true }));

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true, moduleCache: false,
});
const { GET: getReference } = await jiti.import("./[id]/reference/route.ts");
const { GET: getContext } = await jiti.import("./[id]/context/route.ts");
const { cacheSessionPath, invalidateSessionPathCache, invalidateSessionManagerCache } =
  await jiti.import("../../../lib/session-reader.ts");

const timestamp = "2026-01-01T00:00:00.000Z";
async function fixture(t, id, version, entries, { malformed = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "pi-history-route-"));
  const path = join(dir, "session.jsonl");
  const parts = [
    JSON.stringify({ type: "session", version, id, timestamp, cwd: dir }),
    ...(malformed ? ['{"type":"message","message":{"role":"user","content":"torn"'] : []),
    ...entries.map((entry) => JSON.stringify({ timestamp, ...entry })),
  ];
  const source = Buffer.from(parts.join("\n") + "\n");
  await writeFile(path, source);
  cacheSessionPath(id, path);
  t.after(async () => {
    invalidateSessionPathCache(id);
    invalidateSessionManagerCache(path);
    await rm(dir, { recursive: true, force: true });
  });
  return { source, path };
}
const user = (id, parentId, content) => ({ type: "message", id, parentId, message: { role: "user", content } });
const params = (id) => ({ params: Promise.resolve({ id }) });
const request = (id, path) => new Request(`http://localhost/api/sessions/${id}/${path}`);

test("reference and paginated history actual routes never migrate legacy bytes on read", async (t) => {
  const id = "01a20ab5-38e4-745c-810b-015748c11edc";
  const { source, path } = await fixture(t, id, 2, [user("root", null, "old"), user("new", "root", "recent")], { malformed: true });
  const ref = await getReference(request(id, "reference"), params(id));
  assert.equal(ref.status, 200);
  const { reference } = await ref.json();
  assert.match(reference, /old/);
  assert.match(reference, /recent/);
  assert.deepEqual(await readFile(path), source);
  const recent = await getContext(request(id, "context?tail=1"), params(id));
  assert.equal(recent.status, 200);
  const page = await recent.json();
  assert.deepEqual(page.context.entryIds, ["new"]);
  assert.equal(page.context.hasMore, true);
  const earlier = await getContext(request(id, "context?tail=1&before=new"), params(id));
  assert.equal(earlier.status, 200);
  assert.deepEqual((await earlier.json()).context.entryIds, ["root"]);
  assert.deepEqual(await readFile(path), source);
});

test("cached absent or foreign session file cannot manufacture a successful history", async (t) => {
  const id = "01a20ab5-38e4-745c-810b-015748c11edc";
  const foreignId = "01a20ab5-38e4-745c-810b-015748c11edd";
  const { path, source } = await fixture(t, foreignId, 3, [user("root", null, "foreign")]);
  cacheSessionPath(id, path);
  t.after(() => invalidateSessionPathCache(id));
  const foreign = await getContext(request(id, "context"), params(id));
  assert.equal(foreign.status, 404);
  const foreignRef = await getReference(request(id, "reference"), params(id));
  assert.equal(foreignRef.status, 404);
  assert.deepEqual(await readFile(path), source);
  await rm(path);
  const missing = await getContext(request(id, "context"), params(id));
  assert.equal(missing.status, 404);
  const missingRef = await getReference(request(id, "reference"), params(id));
  assert.equal(missingRef.status, 404);
  await assert.rejects(readFile(path), { code: "ENOENT" });
});

test("real context GET rejects a cyclic transcript instead of hanging or fabricating pagination", async (t) => {
  const id = "01a20ab5-38e4-745c-810b-015748c11ede";
  const { path, source } = await fixture(t, id, 3, [user("a", "b", "a"), user("b", "a", "b")]);
  const response = await getContext(request(id, "context?tail=1"), params(id));
  assert.equal(response.status, 500);
  assert.match((await response.json()).error, /Cyclic session history/);
  assert.deepEqual(await readFile(path), source);
});
