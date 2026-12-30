import assert from "node:assert/strict";
import test from "node:test";
import {createJiti} from "jiti";
const {filterSidebarConversationFamilies}=await createJiti(import.meta.url,{tsconfigPaths:true}).import("./sidebar-conversation-search.ts");
const session=(id,name,cwd,extra={})=>({id,name,firstMessage:name,path:"",cwd,created:"2026-01-01",modified:"2026-01-01",messageCount:1,...extra});
const root=session("alpha","Review the invoice","D:/client-a/project/dev",{projectRoot:"D:/client-a/project",worktreeBranch:"release"});
const worker=session("worker","Private worker transcript","D:/elsewhere/sandbox",{projectRoot:"D:/elsewhere",relation:{kind:"subagent",parentSessionId:root.id}});
const side=session("side","Private side chat","D:/client-a/project/dev",{projectRoot:root.projectRoot,relation:{kind:"side",parentSessionId:worker.id}});
const beta=session("beta","Review the invoice","D:/client-b/project/dev",{projectRoot:"D:/client-b/project",worktreeBranch:"feature"});
const chat=session("chat","Review the invoice","/private/chat",{workspaceKind:"chat",projectRoot:"/private/chat",worktreeBranch:"private-branch"});
const legacy=session("legacy","Legacy chat","/private/chat");
const orphan=session("orphan","Orphan worker","D:/orphan",{relation:{kind:"subagent",parentSessionId:"missing"}});
const sessions=[worker,beta,side,root,chat,legacy,orphan];
const isChat=s=>s.workspaceKind==="chat"||s.cwd==="/private/chat";
const ids=q=>filterSidebarConversationFamilies(sessions,q,isChat).map(s=>s.id);

test("title and project/worktree query resolves visible roots, keeping all real descendants intact",()=>{
 assert.deepEqual(ids("invoice CLIENT-A release"),["worker","side","alpha"]);
 assert.deepEqual(ids("Ｄ:\\client-a\\project"),["worker","side","alpha"]);
 assert.deepEqual(ids("client-b feature"),["beta"]);
 assert.deepEqual(ids("Review the invoice"),["worker","beta","side","alpha","chat"]);
 assert.equal(filterSidebarConversationFamilies(sessions," ",isChat),sessions,"empty search preserves inventory exactly");
});
test("hidden workers, orphaned members, and private chat paths are not local title or project hits",()=>{
 for(const query of ["Private worker transcript","Private side chat","elsewhere","orphan","/private/chat","private-branch"]){assert.deepEqual(ids(query),[],query);}
 assert.deepEqual(ids("Legacy chat"),["legacy"]);
 assert.deepEqual(ids("invoice client-b release"),[],"terms cannot span two different root conversations");
});
