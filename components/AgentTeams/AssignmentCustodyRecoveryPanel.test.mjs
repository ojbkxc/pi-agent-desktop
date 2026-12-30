import assert from "node:assert/strict";
import test from "node:test";
import {createJiti} from "jiti";
const {recoveryCandidateMatchesSnapshot}=await createJiti(import.meta.url,{jsx:{runtime:"automatic"},tsconfigPaths:true}).import("./AssignmentCustodyRecoveryPanel.tsx");
const at=1700000000000;
const candidate={ticketId:"ticket",assignmentId:"old",expectedUpdatedAt:at,subject:"Exact task",rowKey:"reassign:ticket:old:"+at,target:{name:"QA",memberId:"replacement-member",expectedSessionId:"replacement-session"}};
const row={id:"old",assignee:"QA",status:"pending",lastActivityAt:new Date(at).toISOString(),evidenceOrigin:"runtime"};
const ticket={id:"ticket",source:"runtime",subject:"Exact task",status:"open",assignments:[row]};
const member={id:"replacement-member",name:"QA",sessionId:"replacement-session",isLead:false,status:"idle"};

test("recovery requires exact current pending runtime assignment, revision, and member/session",()=>{
 assert.equal(recoveryCandidateMatchesSnapshot(candidate,ticket,[member]),true);
 assert.equal(recoveryCandidateMatchesSnapshot(candidate,{...ticket,source:"merged"},[member]),true);
 for(const over of [{ticketId:"other"},{assignmentId:"new"},{expectedUpdatedAt:at+1},{subject:"old subject"},
  {target:{...candidate.target,memberId:"retired-member"}},
  {target:{...candidate.target,expectedSessionId:"retired-session"}}]){
  assert.equal(recoveryCandidateMatchesSnapshot({...candidate,...over},ticket,[member]),false);
 }
 for(const over of [{id:"old2"},{assignee:"different"},{status:"running"},{status:"ended"},{lastActivityAt:null}]){
  assert.equal(recoveryCandidateMatchesSnapshot(candidate,{...ticket,assignments:[{...row,...over}]},[member]),false);
 }
 for(const over of [{status:"aborted"},{isLead:true},{sessionId:"another-session"},{name:"different"},{id:"another-id"}]){
  assert.equal(recoveryCandidateMatchesSnapshot(candidate,ticket,[{...member,...over}]),false);
 }
 assert.equal(recoveryCandidateMatchesSnapshot(candidate,{...ticket,source:"plan"},[member]),false);
 assert.equal(recoveryCandidateMatchesSnapshot(candidate,{...ticket,source:"merged",assignments:[{...row,evidenceOrigin:"plan"}]},[member]),false);
 assert.equal(recoveryCandidateMatchesSnapshot(candidate,{...ticket,assignments:[row,{...row,id:"parallel"}]},[member]),false);
 assert.equal(recoveryCandidateMatchesSnapshot(candidate,ticket,[member,{...member,id:"same-name-different-member"}]),false);
 assert.equal(recoveryCandidateMatchesSnapshot(candidate,ticket,[member,{...member,name:"different-name-same-id"}]),false);
});
