import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true, jsx: { runtime: "automatic" } });
const { queryNativeV2ReceiptWithContext, NATIVE_V2_PROBE_ROOT } = await jiti.import("@/lib/team-contract/native-v2-probe.ts");
const { SyntheticV2ReplayEvidence } = await jiti.import("./SyntheticV2ReplayEvidence.tsx");
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");
const fixture = JSON.parse(await readFile(new URL("../../tests/fixtures/synthetic-v2-replay-receipts.json", import.meta.url), "utf8"));
const render = (result, checking = false) => renderToStaticMarkup(React.createElement(I18nProvider, {initialLocale:"en"},
  React.createElement(SyntheticV2ReplayEvidence,{receiptResult:result,checking})));
const context = handler => ({ desktop:true, href:NATIVE_V2_PROBE_ROOT, invoke:handler });
const probe = (index=2) => queryNativeV2ReceiptWithContext(context(async(_command,{serialized})=>({
  status:"reply",requestId:JSON.parse(serialized).requestId,serialized:fixture.cases[index].receiptJson,
})));

test("not requested, forged typed ready, unsupported and interrupted reads never render any synthetic success",async()=>{
 const values=[null,{status:"ready",receipt:JSON.parse(fixture.cases[2].receiptJson),counts:{accepted:4}},
  await queryNativeV2ReceiptWithContext({...context(async()=>{throw Error("not called")}),desktop:false}),
  await queryNativeV2ReceiptWithContext(context(async()=>{throw Error("private diagnostic")})),
  await probe(1),
  await queryNativeV2ReceiptWithContext(context(async()=>({status:"rejected",code:"scope_mismatch"})))];
 for(const value of values){
  const html=render(value);
  assert.match(html,/Development only · read-only/);
  assert.match(html,/data-testid="v2-unavailable"/);
  assert.doesNotMatch(html,/data-testid="v2-accepted"|data-task-state|private diagnostic|data-event-revision/);
 }
 assert.match(render(values.at(-1)),/does not match the independently pinned scope/);
});

test("native-consumer verified receipt displays accepted, rejected, dependency wait and journal events separately",async()=>{
 const result=await probe();
 assert.equal(result.status,"ready");
 const html=render(result);
 assert.match(html,/data-testid="v2-accepted">2\/4</);
 assert.match(html,/data-testid="v2-reported">0</);
 assert.match(html,/data-testid="v2-rejected">1</);
 assert.match(html,/data-testid="v2-occupied">0\/2</);
 assert.match(html,/data-testid="v2-revision">9</);
 assert.match(html,/fixture-v2-dag:task:c" data-task-state="pending"/);
 assert.match(html,/A dependency was rejected; downstream task remains pending/);
 assert.match(html,/data-event-revision="3"/);
 assert.match(html,/Reported result/);
 assert.match(html,/Accepted result/);
 assert.match(html,/Rejected result/);
 assert.match(html,new RegExp(fixture.planSha256));
 assert.match(html,new RegExp(fixture.cases[2].headSha256));
 assert.doesNotMatch(html,/<form|type="submit"|data-testid="runtime-pause"/);
 // A JSON copy of verified bytes is not a consumer-issued result.
 assert.doesNotMatch(render(JSON.parse(JSON.stringify(result))),/data-task-state/);
 assert.doesNotMatch(render(result,true),/data-task-state/);
});
