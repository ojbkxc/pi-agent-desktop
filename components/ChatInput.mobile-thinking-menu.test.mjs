import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./ChatInput.tsx", import.meta.url), "utf8");

test("uses the viewport-fitted reasoning menu with narrow alignment", () => {
  assert.match(
    source,
    /thinkingDropdownOpen[\s\S]*?composerControlPopupStyle\(thinkingDropdownRef\.current, 304, isNarrow\)/,
  );
});
