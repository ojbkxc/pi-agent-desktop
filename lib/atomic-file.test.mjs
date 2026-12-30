import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const { writePrivateFileAtomicSync } = await import("./atomic-file.ts");

function createTempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-atomic-file-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test("atomically replaces a file with restrictive permissions", (t) => {
  const root = createTempRoot(t);
  const destination = path.join(root, "models.json");
  fs.writeFileSync(destination, "old", { mode: 0o644 });

  writePrivateFileAtomicSync(destination, "new");

  assert.equal(fs.readFileSync(destination, "utf8"), "new");
  assert.deepEqual(fs.readdirSync(root), ["models.json"]);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(destination).mode & 0o777, 0o600);
  }
});

test("keeps the destination and removes the temporary file when replacement fails", (t) => {
  const root = createTempRoot(t);
  const destination = path.join(root, "models.json");
  fs.mkdirSync(destination);

  assert.throws(() => writePrivateFileAtomicSync(destination, "new"));
  assert.equal(fs.statSync(destination).isDirectory(), true);
  assert.deepEqual(fs.readdirSync(root), ["models.json"]);
});

test("replaceFileAtomicSync keeps the permission bits of the file it replaces", { skip: process.platform === "win32" && "POSIX modes" }, async (t) => {
  const { replaceFileAtomicSync } = await import("./atomic-file.ts");
  const root = createTempRoot(t);
  const destination = path.join(root, "session.jsonl");
  fs.writeFileSync(destination, "old\n");
  fs.chmodSync(destination, 0o640);

  replaceFileAtomicSync(destination, "new\n");

  assert.equal(fs.readFileSync(destination, "utf8"), "new\n");
  assert.equal(fs.statSync(destination).mode & 0o777, 0o640);
  assert.deepEqual(fs.readdirSync(root), ["session.jsonl"]);
});

test("replaceFileAtomicSync applies an explicit mode", { skip: process.platform === "win32" && "POSIX modes" }, async (t) => {
  const { replaceFileAtomicSync } = await import("./atomic-file.ts");
  const root = createTempRoot(t);
  const destination = path.join(root, "settings.json");
  fs.writeFileSync(destination, "{}", { mode: 0o644 });

  replaceFileAtomicSync(destination, "{\"a\":1}", { mode: 0o600 });

  assert.equal(fs.statSync(destination).mode & 0o777, 0o600);
});

test("replaceFileAtomicSync replaces a symlinked file at its target and keeps the link", async (t) => {
  const { fileSymlinkSkip } = await import("../scripts/test-platform.mjs");
  if (fileSymlinkSkip) return t.skip(fileSymlinkSkip);
  const { replaceFileAtomicSync } = await import("./atomic-file.ts");
  const root = createTempRoot(t);
  fs.mkdirSync(path.join(root, "dotfiles"));
  const target = path.join(root, "dotfiles", "settings.json");
  const link = path.join(root, "settings.json");
  fs.writeFileSync(target, "old");
  fs.symlinkSync(target, link, "file");

  replaceFileAtomicSync(link, "new");

  assert.ok(fs.lstatSync(link).isSymbolicLink(), "a dotfiles link stays a link");
  assert.equal(fs.readFileSync(target, "utf8"), "new");
  assert.deepEqual(fs.readdirSync(path.join(root, "dotfiles")), ["settings.json"]);
});

test("replaceFileAtomicSync leaves the old text when the write fails", async (t) => {
  const { replaceFileAtomicSync } = await import("./atomic-file.ts");
  const root = createTempRoot(t);
  const destination = path.join(root, "SKILL.md");
  fs.writeFileSync(destination, "old");

  // A value writeFileSync rejects stands in for ENOSPC: the replacement fails before the rename.
  assert.throws(() => replaceFileAtomicSync(destination, Symbol("unwritable")));

  assert.equal(fs.readFileSync(destination, "utf8"), "old");
  assert.deepEqual(fs.readdirSync(root), ["SKILL.md"]);
});

test("replaceFileAtomicBytesSync swaps a destination atomically", async (t) => {
  const { replaceFileAtomicBytesSync } = await import("./atomic-file.ts");
  const root = createTempRoot(t);
  const destination = path.join(root, "picked.bin");
  fs.writeFileSync(destination, "old-bytes");

  replaceFileAtomicBytesSync(destination, Buffer.from("new-bytes"));
  assert.equal(fs.readFileSync(destination, "utf8"), "new-bytes");

  // Text contents and a destination that does not exist yet both work.
  replaceFileAtomicBytesSync(destination, "text-bytes");
  assert.equal(fs.readFileSync(destination, "utf8"), "text-bytes");
  replaceFileAtomicBytesSync(path.join(root, "new.bin"), Buffer.alloc(3));
  assert.deepEqual(fs.readdirSync(root).sort(), ["new.bin", "picked.bin"]);
});

test("replaceFileAtomicBytesSync keeps the old file when the swap fails", async (t) => {
  const { replaceFileAtomicBytesSync } = await import("./atomic-file.ts");
  const root = createTempRoot(t);
  const destination = path.join(root, "picked.bin");
  fs.writeFileSync(destination, "old-bytes");

  // A value writeFileSync rejects stands in for ENOSPC: the swap fails, the
  // temp is cleaned up and the old bytes survive untouched.
  assert.throws(() => replaceFileAtomicBytesSync(destination, Symbol("unwritable")));

  assert.equal(fs.readFileSync(destination, "utf8"), "old-bytes");
  assert.deepEqual(fs.readdirSync(root), ["picked.bin"]);
});

test("user-picked save destinations go through replaceFileAtomicBytesSync", () => {
  // The routes that overwrite a file the user picked (desktop save, upload
  // replace) used to destroy the previous file: desktop save wrote the
  // destination in place (a crash or full disk left a truncated half), and
  // upload replace deleted the old file before writing the new one. The
  // sentinel pins both layers: the helper must exist in this module — an
  // upstream merge can silently drop it, and the callers would then fall back
  // to plain writes — and each route must swap through it (or, for the upload
  // route, through upstream's replaceUploadFile staging swap, #1039) instead
  // of writing the destination directly. A fresh upload name is exempt: its
  // "wx" write fails on an existing file instead of overwriting it.
  const helper = fs.readFileSync(new URL("./atomic-file.ts", import.meta.url), "utf8");
  assert.match(helper, /export function replaceFileAtomicBytesSync\(/);

  const desktopSave = fs.readFileSync(new URL("../app/api/desktop/save/route.ts", import.meta.url), "utf8");
  assert.match(desktopSave, /replaceFileAtomicBytesSync\(/, "the desktop save route");
  assert.doesNotMatch(desktopSave, /\bwriteFileSync\(|\bcopyFileSync\(/, "the desktop save route");

  const filesRoute = fs.readFileSync(new URL("../app/api/files/[...path]/route.ts", import.meta.url), "utf8");
  assert.match(filesRoute, /replaceUploadFile\(/, "the files upload route");
  assert.match(filesRoute, /flag: "wx"/, "the files upload route keeps wx for fresh names");
  assert.doesNotMatch(filesRoute, /\bcopyFileSync\(|\bunlinkSync\(/, "the files upload route");
  for (const match of filesRoute.matchAll(/writeFileSync\(/g)) {
    const statement = filesRoute.slice(match.index, filesRoute.indexOf(");", match.index) + 1);
    assert.match(statement, /flag: "wx"/, "the files upload route");
  }
});

test("user files rewritten in place go through replaceFileAtomicSync", () => {
  // A truncating write of these loses a transcript, every setting, a skill or every
  // stored API key when the process dies or the disk fills mid-write.
  const sites = {
    "./global-settings-file.ts": /writeFileSync\(settingsPath, JSON\.stringify/,
    "./skill-control-runtime.ts": /\bwriteFileSync\(/,
    "./provider-credential-store.ts": /writeFileSync\(authPath, JSON\.stringify/,
  };
  for (const [file, inPlace] of Object.entries(sites)) {
    const source = fs.readFileSync(new URL(file, import.meta.url), "utf8");
    assert.doesNotMatch(source, inPlace, file);
    assert.match(source, /replaceFileAtomicSync\(/, file);
  }

  const skillsRoute = fs.readFileSync(new URL("../app/api/skills/route.ts", import.meta.url), "utf8");
  assert.match(skillsRoute, /skillControl\.toggle\(parsed\.value\)/, "the actual skill route uses its command adapter");
  assert.doesNotMatch(skillsRoute, /\bwriteFileSync\(|replaceFileAtomicSync\(/, "the transport must not write skill paths directly");
  const skillsAdapter = fs.readFileSync(new URL("./skill-control-runtime.ts", import.meta.url), "utf8");
  assert.match(skillsAdapter, /replaceFileAtomicSync\(observed\.realPath, updated\)/, "the verified target is replaced atomically");

  // The chat→project copy's prompt strip moved to lib/chat-continue.ts and now
  // streams (a chat transcript can be hundreds of MB), so it swaps through the
  // streamed form. The route must not reach either write path directly; the
  // sentinel follows the behaviour, not the file it used to live in.
  const continueRoute = fs.readFileSync(new URL("../app/api/sessions/[id]/continue-in-project/route.ts", import.meta.url), "utf8");
  assert.doesNotMatch(continueRoute, /writeFileSync\(/, "the continue-in-project route must not plain-write the copy");
  const continuationSdk = fs.readFileSync(new URL("./session-fork.ts", import.meta.url), "utf8");
  const stagedContinuation = continuationSdk.slice(continuationSdk.indexOf("export async function prepareChatProjectCopy"));
  assert.match(stagedContinuation, /SessionManager\.forkFrom\(snapshot, cwd, stagingDir\)/, "the SDK must read the private snapshot");
  assert.match(stagedContinuation, /forgetChatSystemPrompt\(copiedFile,/, "sanitize the copied prompt before publication");
  assert.match(stagedContinuation, /linkSync\(copiedFile, target\)/, "publish the completed copy atomically without overwrite");
  const continueHelper = fs.readFileSync(new URL("./chat-continue.ts", import.meta.url), "utf8");
  assert.doesNotMatch(continueHelper, /writeFileSync\(file,/, "the prompt strip must not buffer-write the transcript");
  assert.match(continueHelper, /replaceFileAtomicStream\(/, "the prompt strip must use the streamed atomic replacement");

  // The session DELETE's re-parent rewrite streams a sibling transcript line by
  // line (a sibling can be hundreds of MB), so it cannot buffer the whole file
  // through the string form. It has to go through this module's *streamed*
  // replacement instead, which carries the same guarantees: the swap is atomic,
  // the symlink's target is replaced (the link survives), the permission bits
  // are kept, an fsync runs before the swap and a failure unlinks the temp.
  const deleteRoute = fs.readFileSync(new URL("../app/api/sessions/[id]/route.ts", import.meta.url), "utf8");
  assert.doesNotMatch(deleteRoute, /writeFileSync\(/, "the sessions route must not plain-write a transcript");
  assert.match(
    deleteRoute,
    /replaceFileAtomicStream\(/,
    "the sessions route's re-parent rewrite must use the streamed atomic replacement",
  );
});
