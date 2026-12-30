import assert from "node:assert/strict";
import test from "node:test";
import {readFile} from "node:fs/promises";
import {createJiti} from "jiti";
const jiti=createJiti(import.meta.url,{jsx:{runtime:"automatic"},tsconfigPaths:true});
const React=await jiti.import("react");
const {renderToStaticMarkup}=await jiti.import("react-dom/server");
const {I18nProvider}=await jiti.import("@/hooks/useI18n");
const {TeamWorkspaceNavigation}=await jiti.import("./TeamWorkspaceLayout.tsx");
const source=await readFile(new URL("./TeamWorkspaceLayout.tsx",import.meta.url),"utf8");
const css=await readFile(new URL("../../app/native-theme.css",import.meta.url),"utf8");
const sections=[{id:"overview",label:"Overview"},{id:"tasks",label:"Tasks",count:4},{id:"members",label:"Members",count:7},{id:"activity",label:"Activity"},{id:"settings",label:"Settings"}];
function render(locale,disabled=false){return renderToStaticMarkup(React.createElement(I18nProvider,{initialLocale:locale},React.createElement(TeamWorkspaceNavigation,{scope:"fixture",sections,communicationOpen:false,communicationDisabled:disabled,messageCount:3,onCommunication(){}})))}

test("communication is a pinned sibling, not a clipped section chip; preserves its translated name while compact",()=>{
 for(const [locale,label] of [["en","Communication"],["zh-CN","通信流"],["zh-TW","通訊流"]]){
  const html=render(locale);
  assert.match(html,new RegExp(`</button></div><button[^>]*aria-label="${label}"[^>]*data-testid="agent-teams-workspace-communication"`));
  assert.equal((html.match(/data-team-workspace-link=/g)||[]).length,5);
  assert.match(html,/data-team-workspace-link="overview"|aria-current="location"/);
 }
 assert.match(render("en",true),/aria-pressed="false" disabled="" data-testid="agent-teams-workspace-communication"/);
 assert.match(css,/\.agent-teams-workspace-nav-scroll\s*\{[^}]*flex: 1 1 0%/);
 assert.match(css,/@container team-workspace-nav \(max-width: 500px\) \{[^}]*\}[^}]*\.agent-teams-workspace-communication-label \{ display: none; \}/);
});
test("current-link reveal is horizontal only, does not steal focus, and keyboard movement is not activation",()=>{
 const reveal=source.slice(source.indexOf("function revealWorkspaceLink"),source.indexOf("export function TeamWorkspaceNavigation"));
 assert.match(reveal,/scroller.scrollBy\(\{ left: delta, behavior: "auto" \}\)/);
 assert.doesNotMatch(reveal,/scrollIntoView|\.focus\(/);
 assert.match(source,/scroller.contains\(focused\) && focused !== link\) return/);
 assert.match(source,/scrollerRef.current.scrollLeft = 0;\s*setActive\("overview"\)/);
 const keys=source.slice(source.indexOf("const handleNavigationKey"),source.indexOf("const navigate ="));
 assert.match(keys,/isImeComposing\(event\)/);
 assert.match(keys,/\.agent-teams-workspace-link:not\(:disabled\)/);
 assert.match(keys,/next\?\.focus\(\{ preventScroll: true \}\)/);
 assert.doesNotMatch(keys,/\.click\(|navigate\(|onCommunication\(/);
});


test("deferred sticky navigation alignment never overwrites newer scroll intent",()=>{
  const navigate=source.slice(source.indexOf("const navigate ="));
  assert.match(navigate,/const firstAlignedOffset = container.scrollTop;/);
  assert.match(navigate,/Math.abs\(container.scrollTop - firstAlignedOffset\) > 1[\s\S]*?requestedSection.current = null;[\s\S]*?return;[\s\S]*?align\(\);/);
});


test("focus-only arrows cancel a pending sticky alignment before moving focus",()=>{
 const keys=source.slice(source.indexOf("const handleNavigationKey"),source.indexOf("const navigate ="));
 assert.match(keys,/if \(alignFrame.current\) \{\s*window.cancelAnimationFrame\(alignFrame.current\);\s*alignFrame.current = 0;\s*\}[\s\S]*next\?\.focus\(\{ preventScroll: true \}\)/);
});

test("single pinned return action has translated name and stays outside section keyboard/scroll navigation",()=>{
 for(const [locale,label] of [["en","Back to session"],["zh-CN","返回会话"],["zh-TW","返回會話"]]){
  const html=renderToStaticMarkup(React.createElement(I18nProvider,{initialLocale:locale},React.createElement(TeamWorkspaceNavigation,{
   scope:"fixture",sections,communicationOpen:false,communicationDisabled:false,messageCount:0,onCommunication(){},
   returnAction:{onReturn(){},buttonRef:()=>{},onFocus(){},onBlur(){}}
  })));
  assert.equal((html.match(/data-testid="agent-teams-return"/g)||[]).length,1);
  assert.match(html,new RegExp('data-testid="agent-teams-return" class="agent-teams-workspace-return" aria-label="'+label+'"[^>]*>[\\s\\S]*?</button><div class="agent-teams-workspace-nav-scroll"'));
  assert.equal((html.match(/data-team-workspace-link=/g)||[]).length,5);
 }
 assert.match(source,/onClick=\{action\.onReturn\}/);
 assert.match(css,/@container team-workspace-nav \(max-width: 650px\) \{[^}]*44px/);
});
