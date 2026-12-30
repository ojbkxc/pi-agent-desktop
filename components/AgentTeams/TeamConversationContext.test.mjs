import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import test from "node:test";
import {createJiti} from "jiti";
const {teamForRecordedCreation,teamOpeningIdentity,matchesTeamOpeningIdentity,teamOpeningIdentityForSession}=await createJiti(import.meta.url,{jsx:{runtime:"automatic"},tsconfigPaths:true}).import("./TeamConversationContext.tsx");
const snapshot={team:{id:"dir",name:"Team",incarnationId:"first",leadSessionId:"session",createdAt:new Date(1500).toISOString()},members:[],tickets:[]};
const navigation={sessionId:"session",snapshot,error:null};
const record={sessionId:"session",requestedTeamName:"Team",callTimestamp:1000,resultTimestamp:2000,hasResult:true};
test("same name in a historical tool result does not identify a new or foreign team",()=>{
 assert.equal(teamForRecordedCreation(navigation,record),snapshot);
 for(const over of [{sessionId:"other"},{requestedTeamName:"Old team"},{hasResult:false},{isError:true},
  {callTimestamp:1600},{resultTimestamp:1400},{resultTimestamp:undefined},{callTimestamp:NaN}]){
  assert.equal(teamForRecordedCreation(navigation,{...record,...over}),null);
 }
 for(const over of [{leadSessionId:"other"},{name:"Other team"},{createdAt:new Date(3000).toISOString()},
  {leadSessionId:"unknown-session"},{createdAt:"invalid"},{incarnationId:""}]){
  assert.equal(teamForRecordedCreation({...navigation,snapshot:{...snapshot,team:{...snapshot.team,...over}}},record),null);
 }
 assert.equal(teamForRecordedCreation({...navigation,error:"HTTP 503"},record),null);
 assert.equal(teamForRecordedCreation({...navigation,sessionId:"other"},record),null);
 assert.equal(teamForRecordedCreation(null,record),null);
});
test("opening identity distinguishes a same-name replacement by exact incarnation, source lead and creation",()=>{
 const identity=teamOpeningIdentity(snapshot);
 assert.equal(matchesTeamOpeningIdentity(snapshot,identity),true);
 for(const over of [{id:"different"},{incarnationId:"replacement"},{leadSessionId:"other"},{createdAt:new Date(1600).toISOString()}]){
  assert.equal(matchesTeamOpeningIdentity({...snapshot,team:{...snapshot.team,...over}},identity),false);
 }
});
test("real message/workbench wiring has no full-page historical navigation or per-card lookup",async()=>{
 const messages=await readFile(new URL("../MessageView.tsx",import.meta.url),"utf8");
 const card=await readFile(new URL("./AgentTeamInlineCard.tsx",import.meta.url),"utf8");
 const shell=await readFile(new URL("../AppShell.tsx",import.meta.url),"utf8");
 const workbench=await readFile(new URL("./AgentTeamsView.tsx",import.meta.url),"utf8");
 assert.doesNotMatch(messages,/function openTeamsWorkspace|onOpen=\{sessionId \? openTeamsWorkspace/);
 assert.match(messages,/requestedTeamName=\{typeof tc\.input\?\.team_name/);
 assert.match(messages,/callTimestamp=\{assistantTimestamp\}[\s\S]*?resultTimestamp=\{result\?\.timestamp\}/);
 assert.doesNotMatch(card,/fetch\(|window\.location|\.assign\(/);
 assert.match(card,/navigation\.openTeam\(identity,event\.currentTarget\)/);
 assert.match(shell,/<TeamConversationContext\.Provider value=\{teamConversationNavigation\}>[\s\S]*?<ChatWindow/);
 assert.match(shell,/handleOpenTeamWorkbench\(identity\.teamId,trigger,identity\)/);
 assert.match(workbench,/const snapshot = openingMismatch\?null:observedSnapshot;/);
});

test("header opening binds the exact lead or unique member conversation, not a foreign or ambiguous session",()=>{
 const identity=teamOpeningIdentity(snapshot);
 assert.deepEqual(teamOpeningIdentityForSession(snapshot,"session"),identity);
 assert.equal(teamOpeningIdentityForSession(snapshot,"foreign"),null);
 assert.equal(teamOpeningIdentityForSession({...snapshot,members:[{sessionId:"unknown-session",isLead:false}]},"unknown-session"),null);
 const member={name:"QA",id:"qa",sessionId:"member-session",isLead:false};
 const members={...snapshot,members:[member]};
 assert.deepEqual(teamOpeningIdentityForSession(members,"member-session"),identity);
 assert.equal(teamOpeningIdentityForSession({...members,members:[member,{...member,id:"replacement"}]},"member-session"),null);
 assert.equal(teamOpeningIdentityForSession({...members,members:[{...member,isLead:true}]},"member-session"),null);
 assert.equal(teamOpeningIdentityForSession({...snapshot,team:{...snapshot.team,leadSessionId:"unknown-session"}},"session"),null);
});
