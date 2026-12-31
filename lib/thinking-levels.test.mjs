import assert from "node:assert/strict";
import test from "node:test";
import {
  clampThinkingLevel as sdkClampThinkingLevel,
  getSupportedThinkingLevels as sdkGetSupportedThinkingLevels,
} from "@earendil-works/pi-ai";
import {
  clampThinkingLevel,
  EXTENDED_THINKING_LEVELS,
  supportedThinkingLevels,
} from "./thinking-levels.ts";

const MODELS = [
  { reasoning: false },
  { reasoning: true },
  { reasoning: true, thinkingLevelMap: { xhigh: "xhigh" } },
  { reasoning: true, thinkingLevelMap: { max: "max", off: null, minimal: null } },
  { reasoning: true, thinkingLevelMap: { off: null, minimal: null, low: null, high: null } },
  { reasoning: true, thinkingLevelMap: { low: null, medium: null, high: null, xhigh: "xh", max: "mx" } },
];

test("supportedThinkingLevels matches @earendil-works/pi-ai getSupportedThinkingLevels", () => {
  for (const model of MODELS) {
    assert.deepEqual(
      supportedThinkingLevels(model),
      sdkGetSupportedThinkingLevels(model),
      `mismatch for ${JSON.stringify(model)}`,
    );
  }
});

test("clampThinkingLevel matches @earendil-works/pi-ai clampThinkingLevel across all levels", () => {
  for (const model of MODELS) {
    for (const level of EXTENDED_THINKING_LEVELS) {
      assert.equal(
        clampThinkingLevel(model, level),
        sdkClampThinkingLevel(model, level),
        `mismatch for ${JSON.stringify(model)} level=${level}`,
      );
    }
  }
});
