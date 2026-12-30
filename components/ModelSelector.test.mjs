import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./ModelSelector.tsx", import.meta.url), "utf8");

test("desktop filter focus is deferred until the real portal mounts; touch never gets text autofocus", () => {
  assert.match(source, /if\(showFilter&&!isMobile&&!openedByTouch\)\{filterRef.current\?\.focus/);
  assert.doesNotMatch(source, /\bautoFocus\s*=/);
});

test("portals the fixed popup out of the settings dialog", () => {
  // The Settings surface keeps a transform from its entry animation (`both`), so a
  // fixed popup rendered inside it is offset by the dialog corner and clipped by
  // its overflow — only when reduced motion is off. The popup lays itself out with
  // viewport coordinates and therefore has to live on <body>.
  assert.match(source, /import \{ createPortal \} from "react-dom";/);
  assert.match(source, /return createPortal\(/);
  assert.match(source, /document\.body,\r?\n\s*\);\r?\n\s*\}\)\(\)\}/);
});

test("groups show the provider's display name and the filter matches it, its id and provider/model (M4)", async () => {
  const { createJiti } = await import("jiti");
  const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
  const { filterModelOptions } = await jiti.import("./ModelSelector.tsx");
  const options = [
    { provider: "zai-coding-cn", providerName: "Z.AI Coding CN", modelId: "glm-5.3", name: "GLM-5.3" },
    { provider: "deepseek", providerName: "DeepSeek", modelId: "deepseek-v4-pro", name: "DeepSeek V4 Pro" },
    { provider: "aliyun-bailian", modelId: "qwen3.7-plus", name: "Qwen 3.7 Plus" },
  ];
  const ids = (query) => filterModelOptions(options, query).map((option) => option.modelId);
  assert.deepEqual(ids("z.ai coding"), ["glm-5.3"]);
  assert.deepEqual(ids("zai-coding-cn"), ["glm-5.3"]);
  assert.deepEqual(ids("aliyun-bailian/qwen"), ["qwen3.7-plus"]);
  assert.deepEqual(ids("deepseek"), ["deepseek-v4-pro"]);
  assert.match(source, /label: option\.providerName \|\| option\.provider/);
  assert.match(source, /\{group\.label\}/);
  assert.doesNotMatch(source, /textTransform: "uppercase"/);
});

test("actual keyboard opening and focus restoration are scoped to the real option portal",()=>{
  assert.match(source,/event.key==="ArrowDown"\|\|event.key==="ArrowUp"/);
  assert.match(source,/querySelectorAll<HTMLButtonElement>\('\[role="option"\]:not\(:disabled\)'\)/);
  assert.match(source,/if\(showFilter&&!isMobile&&!openedByTouch\)\{filterRef.current\?\.focus/);
  assert.match(source,/event.key==="Escape"\)\{[\s\S]*?event.preventDefault\(\);event.stopPropagation\(\);close\(true\)/);
  assert.match(source,/if\(locked\|\|!trigger\|\|trigger.disabled\)return;[\s\S]*?trigger.focus\(\{preventScroll:true\}\)/);
  assert.match(source,/onChange\(option.provider, option.modelId\)/);
  assert.match(source,/onSetDefault\?\.\(option.provider, option.modelId\)/);
});

test("fixed model menu observes live anchor and visual viewport instead of frozen click coordinates",()=>{
  assert.match(source,/readModelSelectorGeometry\(trigger\)/);
  assert.match(source,/visual\?\.addEventListener\("resize",sync\)/);
  assert.match(source,/visual\?\.addEventListener\("scroll",sync\)/);
  assert.match(source,/observer\?\.observe\(trigger\)/);
  assert.match(source,/fitModelSelectorMenu\(geometry, placement, isMobile\)/);
  assert.doesNotMatch(source,/const \[anchorRect,/);
});


test("a duplicate friendly model name keeps a distinct current provider/model label",()=>{
 assert.match(source,/peersOf\(currentOption\)/);
 assert.match(source,/peer.provider!==currentOption.provider/);
 assert.match(source,/return `\$\{rowLabel\(currentOption\)\} · \$\{provider\}`/);
 assert.match(source,/\{currentDisplayName\}<\/span>/);
});
