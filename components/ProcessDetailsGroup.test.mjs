import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
const jiti=createJiti(import.meta.url,{jsx:{runtime:"automatic"},tsconfigPaths:true});
const React=await jiti.import("react");
const {renderToStaticMarkup}=await jiti.import("react-dom/server");
const {I18nProvider,useI18n}=await jiti.import("@/hooks/useI18n");
const {ProcessDetailsGroup}=await jiti.import("./ProcessDetailsGroup.tsx");
function render(props,locale="en") {
  function Fixture() {
    const {t}=useI18n();
    return React.createElement(ProcessDetailsGroup,{t,messageCount:4,toolCallCount:3,evidence:{failed:1,unconfirmed:1},...props},React.createElement("p",null,"Hidden detail body"));
  }
  return renderToStaticMarkup(React.createElement(I18nProvider,{initialLocale:locale},React.createElement(Fixture)));
}
test("historical process collapsed by default still exposes failure and missing receipt labels",()=>{
  const html=render({});
  assert.match(html,/aria-expanded="false"/);
  assert.match(html,/aria-label="Process details[^"]*Failed calls: 1[^"]*Unconfirmed results: 1/);
  assert.match(html,/class="independent-activity-failed">Failed calls: 1/);
  assert.match(html,/class="independent-activity-unconfirmed">Unconfirmed results: 1/);
  assert.doesNotMatch(html,/Hidden detail body/);
});
test("clear receipt summaries do not imply success, and reveal opens the same details",()=>{
  const html=render({evidence:{failed:0,unconfirmed:0},reveal:true});
  assert.match(html,/aria-expanded="true"/);
  assert.match(html,/aria-controls=/);
  assert.match(html,/Hidden detail body/);
  assert.match(html,/Show thinking/);
  assert.doesNotMatch(html,/independent-activity-evidence|success/i);
});
test("adverse evidence uses all three locales",()=>{
  for(const locale of ["en","zh-CN","zh-TW"]) {
    const html=render({},locale);
    assert.match(html,/class="independent-activity-failed">[^<]+</);
    assert.match(html,/class="independent-activity-unconfirmed">[^<]+</);
    assert.doesNotMatch(html,/chat\.activityFailedTools|chat\.activityUnconfirmedTools/);
  }
});
