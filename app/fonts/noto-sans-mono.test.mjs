import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("desktop and web can build the existing monospace fallback without a font CDN", async () => {
  const layout = await readFile(new URL("../layout.tsx", import.meta.url), "utf8");
  assert.match(layout, /import "\.\/fonts\/noto-sans-mono\.css"/);
  assert.doesNotMatch(layout, /next\/font\/google/);

  const stylesheet = await readFile(new URL("./noto-sans-mono.css", import.meta.url), "utf8");
  assert.match(stylesheet, /--font-noto-mono:\s*"Noto Sans Mono"/);
  const subsets = Array.from(stylesheet.matchAll(/url\(([^)]+)\)/g), ([, path]) => path);
  assert.equal(subsets.length, 7);
  for (const path of subsets) {
    assert.match(path, /^\.\/noto-sans-mono-[a-z-]+\.woff2$/);
    const bytes = await readFile(new URL(path, import.meta.url));
    assert.equal(bytes.toString("ascii", 0, 4), "wOF2");
  }

  const license = await readFile(new URL("../../public/licenses/noto-sans-mono-OFL.txt", import.meta.url), "utf8");
  assert.match(license, /SIL OPEN FONT LICENSE/);
});
