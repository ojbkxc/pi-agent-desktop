import assert from "node:assert/strict";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const storage = new Map();
globalThis.window = {
  localStorage: {
    get length() { return storage.size; },
    key(index) { return [...storage.keys()][index] ?? null; },
    getItem(key) { return storage.get(key) ?? null; },
    setItem(key, value) { storage.set(key, value); },
    removeItem(key) { storage.delete(key); },
  },
};

const { clearDraft, getDraft, restoreDraftSubmission, setDraft } = await createJiti(import.meta.url, { tsconfigPaths: true })
  .import("./draft-store.ts");

after(() => {
  delete globalThis.window;
});

test("the persistence cap keeps the most recently edited drafts", async () => {
  for (let index = 0; index < 41; index++) {
    setDraft(`session-${index}`, { value: `draft-${index}`, images: [] });
  }
  setDraft("session-0", { value: "edited-most-recently", images: [] });

  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(storage.size, 40);
  const reloaded = await newTab();
  assert.equal(reloaded.getDraft("session-0")?.value, "edited-most-recently");
  assert.equal(reloaded.getDraft("session-1"), null);
});

const file = (id, name, text) => ({ id, name, size: text.length, text });

test("attached files belong to the draft they were attached in and never reach storage", async () => {
  setDraft("chat-a", { value: "", images: [], files: [file("f1", "notes.md", "SECRET A")] });
  assert.equal(getDraft("chat-b"), null);
  assert.deepEqual(getDraft("chat-a").files.map((f) => f.name), ["notes.md"]);
  // A draft holding only a file is not empty.
  setDraft("chat-a", { value: "", images: [], files: [file("f1", "notes.md", "SECRET A")] });
  assert.ok(getDraft("chat-a"));
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal([...storage.values()].some(raw => raw.includes("SECRET A")), false);
  clearDraft("chat-a");
  assert.equal(getDraft("chat-a"), null);
});

test("a submission restored with file markup comes back as attachments, not text", () => {
  const message = 'look\n\n<attached_file name="a.txt">\nBODY\n</attached_file>';
  const restored = restoreDraftSubmission("chat-r", message);
  assert.equal(restored.value, "look");
  assert.deepEqual(restored.files.map((f) => [f.name, f.text]), [["a.txt", "BODY"]]);
  clearDraft("chat-r");
});

const newTab = () => createJiti(import.meta.url, { moduleCache: false }).import("./draft-store.ts");
const afterSave = () => new Promise(resolve => setTimeout(resolve, 300));

test("tabs can save and clear different sessions without overwriting one another", async () => {
  const a = await newTab();
  const b = await newTab();
  a.getDraft("a");
  b.getDraft("b");
  a.setDraft("a", { value: "first", images: [] });
  await afterSave();
  b.setDraft("b", { value: "second", images: [] });
  await afterSave();
  const refreshed = await newTab();
  assert.equal(refreshed.getDraft("a")?.value, "first");
  assert.equal(refreshed.getDraft("b")?.value, "second");
  a.clearDraft("a");
  await afterSave();
  const remaining = await newTab();
  assert.equal(remaining.getDraft("a"), null);
  assert.equal(remaining.getDraft("b")?.value, "second");
});

test("upgrade restores old drafts and keeps a newer per-session copy", async () => {
  const existing = await newTab();
  existing.setDraft("upgraded", { value: "newer", images: [] });
  await afterSave();
  const image = { data: "YWJj", mimeType: "image/png" };
  storage.set("pi-chat-drafts-v1", JSON.stringify({
    legacy: { value: "old", images: [image] },
    upgraded: { value: "stale", images: [] },
  }));
  const tab = await newTab();
  assert.deepEqual(tab.getDraft("legacy"), { value: "old", images: [image] });
  assert.equal(tab.getDraft("upgraded")?.value, "newer");
  assert.equal(storage.has("pi-chat-drafts-v1"), false);
});

test("a failed migration leaves legacy drafts readable and retries on the next save", async (t) => {
  const raw = JSON.stringify({ retained: { value: "original", images: [] } });
  storage.set("pi-chat-drafts-v1", raw);
  const write = t.mock.method(window.localStorage, "setItem", () => { throw new Error("quota"); });
  const tab = await newTab();
  assert.equal(tab.getDraft("retained")?.value, "original");
  assert.equal(storage.get("pi-chat-drafts-v1"), raw);
  write.mock.restore();
  tab.setDraft("retained", { value: "edited", images: [] });
  await afterSave();
  assert.equal(storage.has("pi-chat-drafts-v1"), false);
  assert.equal((await newTab()).getDraft("retained")?.value, "edited");
});

test("unavailable tab storage keeps a parked draft in page memory without consuming old shared records", async (t) => {
  const tab=await newTab();
  const cwd="/legacy-parked-fixture";
  const oldKey="pi-chat-draft-v2:parked-new:"+cwd;
  const oldRaw=JSON.stringify({value:"unowned old draft",images:[],at:Date.now()});
  storage.set(oldKey,oldRaw);
  const key=tab.parkedNewSessionDraftKey(cwd);
  Object.defineProperty(window,"sessionStorage",{configurable:true,get(){throw new Error("blocked");}});
  t.after(()=>{delete window.sessionStorage;storage.delete(oldKey);});
  assert.equal(tab.getDraft(key),null);
  const current={value:"this tab only",images:[],files:[file("parked","fixture.txt","fixture")]};
  tab.setDraft("fresh-source",current);
  tab.rekeyDraft("fresh-source",key);
  tab.setDraft("unrelated-session",{value:"ordinary persistence still works",images:[]});
  await afterSave();
  assert.deepEqual(tab.getDraft(key),current);
  assert.equal(storage.get(oldKey),oldRaw,"shared legacy bytes remain untouched");
  assert.equal(storage.get("pi-chat-draft-v2:"+key),undefined,"blocked tab storage must not fall back to localStorage");
  assert.equal((await newTab()).getDraft("unrelated-session")?.value,"ordinary persistence still works");
  assert.equal((await newTab()).getDraft(key),null,"no claim of reload persistence when per-tab storage is unavailable");
  assert.deepEqual(tab.rekeyDraft(key,"fresh-return"),current,"returning in the current page retains its attachment");
  await afterSave();
});

test("parked tab storage uses its own bounded retention and leaves shared draft records alone", async (t) => {
  const tab=await newTab(), values=new Map();
  window.sessionStorage={
    get length(){return values.size;},key(i){return [...values.keys()][i]??null;},
    getItem:key=>values.get(key)??null,setItem:(key,value)=>values.set(key,value),removeItem:key=>values.delete(key),
  };
  t.after(()=>{delete window.sessionStorage;});
  const sharedBefore=new Map(storage);
  for(let i=0;i<41;i++)tab.setDraft(tab.parkedNewSessionDraftKey("/fixture/"+i),{value:"parked "+i,images:[]});
  await afterSave();
  assert.equal(values.size,40);
  const reloaded=await newTab();
  assert.equal(reloaded.getDraft(tab.parkedNewSessionDraftKey("/fixture/0")),null);
  assert.equal(reloaded.getDraft(tab.parkedNewSessionDraftKey("/fixture/40"))?.value,"parked 40");
  assert.deepEqual(storage,sharedBefore);
});

test("pagehide immediately after an edit or clear preserves the latest persisted draft state", async (t) => {
  // A same-tab reload can occur before the normal 250ms debounce.
  // The EventTarget here emits the actual browser lifecycle event.
  const oldWindow=globalThis.window;
  const events=new EventTarget();
  globalThis.window=Object.assign(events,{localStorage:oldWindow.localStorage});
  t.after(async()=>{await afterSave();globalThis.window=oldWindow;});
  const tab=await newTab();
  tab.setDraft("pagehide-edit",{value:"older saved text",images:[]});
  await afterSave();
  const latest={value:"latest unsent text",images:[{data:"YWJj",mimeType:"image/png"}],files:[file("fixture","fixture.txt","page memory only")]};
  tab.setDraft("pagehide-edit",latest);
  tab.setDraft("pagehide-cleared",{value:"old cleared text",images:[]});
  await afterSave();
  // New edit and clear have not crossed the debounce deadline.
  tab.setDraft("pagehide-edit",{...latest,value:"last keystroke before reload"});
  tab.clearDraft("pagehide-cleared");
  events.dispatchEvent(new Event("pagehide"));
  const reload=await newTab();
  assert.deepEqual(reload.getDraft("pagehide-edit"),{value:"last keystroke before reload",images:latest.images});
  assert.equal(reload.getDraft("pagehide-cleared"),null,"cleared composer must not resurrect after reload");
  assert.equal([...storage.values()].some(raw=>raw.includes("page memory only")),false);
  const write=t.mock.method(window.localStorage,"setItem");
  const remove=t.mock.method(window.localStorage,"removeItem");
  events.dispatchEvent(new Event("pagehide"));
  await afterSave();
  assert.equal(write.mock.callCount()+remove.mock.callCount(),0,"idle pagehide and cancelled debounce do not write");
  // The page may be restored from the back-forward cache instead of being
  // discarded. Its existing lifecycle listener must work for the next edit.
  tab.setDraft("pagehide-edit",{value:"after page restoration",images:[]});
  events.dispatchEvent(new Event("pagehide"));
  assert.equal((await newTab()).getDraft("pagehide-edit")?.value,"after page restoration");
});
