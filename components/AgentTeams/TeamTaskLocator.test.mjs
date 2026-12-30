import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import test from "node:test";
import {createJiti} from "jiti";
const jiti=createJiti(import.meta.url,{jsx:{runtime:"automatic"},tsconfigPaths:true});
const React=await jiti.import("react");
const {renderToStaticMarkup}=await jiti.import("react-dom/server");
const {I18nProvider}=await jiti.import("@/hooks/useI18n");
const {TeamTaskLocator,projectTaskLocator,matchTaskLocator}=await jiti.import("./TeamTaskLocator.tsx");
const ticket=(id,subject,rest={})=>({id,subject,description:"hidden-body-phrase",ownerId:null,status:"open",dependencies:[],assignments:[],...rest});
const snapshot={members:[{id:"mei",name:"Mei"},{id:"dup",name:"First"},{id:"dup",name:"Second"}],tickets:[
 ticket("task-alpha-child","Alpha followup",{dependencies:["task-alpha"]}),
 ticket("task-alpha","Alpha",{ownerId:"mei",assignments:[{assignee:"Worker 1",status:"running",result:"hidden-result-phrase"},{assignee:"Worker 1",status:"running"}]}),
 ticket("finished","Finished",{status:"ended"}),
 ticket("unknown-owner","Owner ambiguous",{ownerId:"dup"}),
 ticket("duplicate","One"),ticket("duplicate","Two"),ticket("","No identity"),
]};

test("locator projects only unambiguous snapshot task identities and canonical urgency",()=>{
 const {rows,unavailable}=projectTaskLocator(snapshot);
 assert.equal(unavailable,3);
 assert.deepEqual(rows.map(row=>[row.id,row.urgency]),[["task-alpha-child","blocked"],["task-alpha","running"],["finished","completed"],["unknown-owner","blocked"]]);
 assert.equal(rows.find(row=>row.id==="unknown-owner").owner,null);
 assert.deepEqual(rows.find(row=>row.id==="task-alpha").assignees,["Worker 1"]);
 assert.deepEqual(matchTaskLocator(rows,"#task-alpha").map(row=>row.id),["task-alpha","task-alpha-child"]);
 assert.deepEqual(matchTaskLocator(rows,"ALPHA Mei").map(row=>row.id),["task-alpha"]);
 assert.deepEqual(matchTaskLocator(rows,"Worker 1").map(row=>row.id),["task-alpha"]);
 assert.deepEqual(matchTaskLocator(rows,"hidden-body-phrase"),[]);
 assert.deepEqual(matchTaskLocator(rows,"hidden-result-phrase"),[]);
 assert.deepEqual(matchTaskLocator(rows,"duplicate"),[]);
 assert.deepEqual(matchTaskLocator(rows,"#"),[]);
});

test("the real locator has localized searchable names and explicit unavailable evidence",()=>{
 for(const [locale,label] of [["en","Find tasks"],["zh-CN","查找任务"],["zh-TW","尋找任務"]]){
  const html=renderToStaticMarkup(React.createElement(I18nProvider,{initialLocale:locale},React.createElement(TeamTaskLocator,{snapshot,disabled:false,onSelectTask(){}})));
  assert.match(html,new RegExp(`type="search"[^>]*aria-label="${label}"`));
  assert.match(html,/role="status"/);
  assert.doesNotMatch(html,/data-task-locator-result=/,"no giant duplicate task list before a query");
 }
 const disabled=renderToStaticMarkup(React.createElement(I18nProvider,{initialLocale:"en"},React.createElement(TeamTaskLocator,{snapshot,disabled:true,onSelectTask(){}})));
 assert.match(disabled,/type="search"[^>]*disabled=""/);
 assert.match(disabled,/Task search unavailable until the selected team is confirmed/);
});

test("the task locator opens through read-only exact snapshot navigation without filtering the canvas",async()=>{
 const source=await readFile(new URL("./AgentTeamsView.tsx",import.meta.url),"utf8");
 const locator=await readFile(new URL("./TeamTaskLocator.tsx",import.meta.url),"utf8");
 assert.match(source,/<TeamTaskLocator key=\{teamIdentity \?\? ""\} snapshot=\{snapshot\}[\s\S]*?disabled=\{!selectionCurrent \|\| snapshot.team.id !== selected\}[\s\S]*?onSelectTask=\{\(id,opener\)=>navigateEvidence\("task",id,true,opener\)\}/);
 assert.match(source,/<TaskBoardCanvas\s+snapshot=\{snapshot\}/);
 assert.match(source,/origin\?\.matches\("\[data-task-locator-result\]"\)[\s\S]*?data-team-task-locator-input/);
 assert.match(locator,/matches.slice\(0,limit\)/);
 assert.match(locator,/PAGE_SIZE = 12/);
 assert.doesNotMatch(locator,/\bfetch\(|\/api\//);
});
