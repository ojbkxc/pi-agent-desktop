import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

/**
 * 连点「批准」不能静默（团队计数审计 P3-3）。
 *
 * `mutationRef` 的单飞守卫是对的（防重复投递 → 防 lead 重复 spawn），但它只 `return` 一个
 * reason，而调用方 `void teamPlan.saveAndApprove(...)` 把返回值丢掉了 —— 用户连点第二下时
 * 界面既不报错、也不动，看着就是「点了没反应」。
 *
 * 修法：守卫命中时同时把原因写到 `approveError` 上，界面就有话可说（收缩态卡片也会显示）。
 */
const source = readFileSync(new URL("./useTeamPlan.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");

test("the single-flight guard surfaces its reason instead of only returning it", () => {
  const approve = source.slice(source.indexOf("const approve = useCallback"), source.indexOf("const save = useCallback"));
  const approveGuard = approve.slice(approve.indexOf("if (mutationRef.current) {"), approve.indexOf("const token = startMutation(current);"));
  assert.match(approveGuard, /setApproveError\(reason\)/, "the guard must be visible");
  assert.match(approveGuard, /return \{ ok: false, reason \}/, "…and still refuse the duplicate");
  const saveAndApprove = source.slice(source.indexOf("const saveAndApprove = useCallback"));
  const saveGuard = saveAndApprove.slice(saveAndApprove.indexOf("if (mutationRef.current) {"), saveAndApprove.indexOf("const hasEdits ="));
  assert.match(saveGuard, /setApproveError\(reason\)/, "saveAndApprove's guard too");
  assert.match(saveGuard, /return \{ ok: false, reason \}/);
});

test("the guard still refuses to fire a second approval (no duplicate spawn)", () => {
  const approve = source.slice(source.indexOf("const approve = useCallback"), source.indexOf("const save = useCallback"));
  const saveAndApprove = source.slice(source.indexOf("const saveAndApprove = useCallback"));
  for (const block of [approve, saveAndApprove]) {
    const at = block.indexOf("const token = startMutation(current);");
    const guardAt = block.indexOf("if (mutationRef.current) {");
    assert.ok(guardAt > 0 && guardAt < at, "the duplicate guard precedes ownership acquisition");
    assert.match(block.slice(guardAt, at), /return \{ ok: false, reason \}/);
  }
  assert.match(source, /mutationRef.current = token;/, "a new write claims one scoped token synchronously");
});
