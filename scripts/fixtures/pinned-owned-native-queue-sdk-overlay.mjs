// Apply the second test-only overlay to the validated R34 disposable SDK output.
import {createHash} from 'node:crypto';
import {OVERLAY_AGENT_SESSION_SHA256} from './pinned-owned-queue-sdk-overlay.mjs';
export const OVERLAY_NATIVE_AGENT_SESSION_SHA256='3012e5881365d858c7df32953b8cd2e39aa5557bf75fb296b411082c73bbde8a';
export function patchOwnedNativeQueueSdk(source){
 if(createHash('sha256').update(source).digest('hex')!==OVERLAY_AGENT_SESSION_SHA256)throw Error('pinned native queue SDK source mismatch');
 const once=(before,after)=>{const i=source.indexOf(before);if(i<0||source.indexOf(before,i+before.length)>=0)throw Error('pinned native queue SDK anchor mismatch: '+before.slice(0,120));source=source.slice(0,i)+after+source.slice(i+before.length);};
 once('export class AgentSession {\n    agent;',`export class AgentSession {
    _ownedQueuePendingOperations=0;
    _ownedQueueProofRows=new Map();
    _ownedQueueCapture=undefined;
    _ownedQueueDisposed=false;
    agent;`);
 once('dispose() {\n        try {','dispose() {\n        this._ownedQueueDisposed=true;\n        try {');
 // Wrap actual async SDK entry points in source, count the whole operation.
 for(const [name,params,args] of [['prompt','text, options','text, options'],['_queueUserInput','text, images, behavior, source, queueAdmission','text, images, behavior, source, queueAdmission'],['sendCustomMessage','message, options','message, options'],['_startRun','trigger, onStarted','trigger, onStarted'],['bindExtensions','bindings','bindings'],['reload','options','options'],['compact','customInstructions','customInstructions'],['navigateTree','targetId, options = {}','targetId, options'],['setModel','model, options = {}','model, options'],['cycleModel','direction = "forward", options = {}','direction, options'],['executeBash','command, onChunk, options','command, onChunk, options']]){
  const original='async '+name+'('+params+') {';const renamed='_ownedCaptureOriginal'+name;
  once(original,'async '+name+'('+params+') {\n        return this._withOwnedQueueOperation(()=>this.'+renamed+'('+args+'));\n    }\n    async '+renamed+'('+params+') {');
 }
 once('clearQueue() {\n        const steering =','clearQueue() {\n        this._assertOwnedQueueSourceWritable();\n        const steering =');
 for(const [native,array,behavior] of [['steer','_steeringMessages','steer'],['followUp','_followUpMessages','followUp']]){
  once('        this.agent.'+native+'(message);\n        this.'+array+'.push(text);', '        const queueRowId=this.agent.'+native+'(message,queueAdmission?{ticketId:queueAdmission.ticketId,proofSha256:queueAdmission.proofSha256}:undefined);\n        this.'+array+'.push(text);\n        if(queueAdmission)this._ownedQueueProofRows.set(queueRowId,Object.freeze({ticketId:queueAdmission.ticketId,proofSha256:queueAdmission.proofSha256,behavior:"'+behavior+'",text,images:Object.freeze(message.content.slice(1).map(image=>Object.freeze({type:image.type,data:image.data,mimeType:image.mimeType}))),timestamp:message.timestamp}));');
 }
 once('    /** Number of pending messages (includes both steering and follow-up) */',`    _assertOwnedQueueSourceWritable(){if(this._ownedQueueDisposed||this.agent.ownedQueueFenced)throw Object.assign(new Error('Owned queue source is fenced'),{code:'owned_queue_fenced'});}
    async _withOwnedQueueOperation(operation){this._assertOwnedQueueSourceWritable();this._ownedQueuePendingOperations++;try{return await operation();}finally{this._ownedQueuePendingOperations--;}}
    _ownedQueuePendingCount(){return this._ownedQueuePendingOperations+this._promptPreflightCount+this._pendingNextTurnMessages.length+this._pendingCustomMessages.length+this._pendingBashMessages.length+this._deferredSettledActions.length+this._bashAbortControllers.size+Number(!!this._retryAbortController)+Number(!!this._compactionAbortController)+Number(!!this._autoCompactionAbortController)+Number(!!this._branchSummaryAbortController)+Number(this._isBeforeSettle)+Number(this._isEmittingAgentSettled);}
    _ownedQueueSourceBlocked(reason,opaqueCount=0,pendingCount=this._ownedQueuePendingCount()){return Object.freeze({status:'blocked',reason,opaqueCount,pendingCount});}
    _ownedQueueProofMatches(row){const proof=this._ownedQueueProofRows.get(row.queueRowId);return !!proof&&proof.ticketId===row.ticketId&&proof.proofSha256===row.proofSha256&&proof.behavior===row.behavior&&proof.text===row.text&&proof.timestamp===row.timestamp&&JSON.stringify(proof.images)===JSON.stringify(row.images);}
    _ownedQueueDisplayMatches(capture){return JSON.stringify(capture.steering.map(row=>row.text))===JSON.stringify(this._steeringMessages)&&JSON.stringify(capture.followUp.map(row=>row.text))===JSON.stringify(this._followUpMessages);}
    beginOwnedQueueCapture(){
        if(this._ownedQueueDisposed)return this._ownedQueueSourceBlocked('stale');
        if(this._ownedQueueCapture||this.agent.ownedQueueFenced)return this._ownedQueueSourceBlocked('fenced');
        const pending=this._ownedQueuePendingCount();
        if(!this.isIdle||this.isStreaming||this.isCompacting||this.isBashRunning)return this._ownedQueueSourceBlocked('active',0,pending);
        if(pending)return this._ownedQueueSourceBlocked('pending',0,pending);
        const capture=this.agent.beginOwnedQueueCapture();if(capture.status!=='captured')return capture;
        const rows=[...capture.steering,...capture.followUp];
        const unmapped=rows.filter(row=>!this._ownedQueueProofMatches(row)).length;
        if(unmapped||!this._ownedQueueDisplayMatches(capture)){this.agent.cancelOwnedQueueCapture(capture);return this._ownedQueueSourceBlocked('opaque',unmapped||1,0);}
        this._ownedQueueCapture=capture;return capture;
    }
    cancelOwnedQueueCapture(capture){
        if(this._ownedQueueDisposed||this._ownedQueueCapture!==capture)return this._ownedQueueSourceBlocked('stale');
        const result=this.agent.cancelOwnedQueueCapture(capture);if(result.status==='cancelled')this._ownedQueueCapture=undefined;return result;
    }
    inspectOwnedQueueRemovalReceipts(){
        if(this._ownedQueueDisposed)return this._ownedQueueSourceBlocked('stale');
        const pending=this._ownedQueuePendingCount();if(!this.isIdle||this.isStreaming||this.isCompacting||this.isBashRunning)return this._ownedQueueSourceBlocked('active',0,pending);if(pending)return this._ownedQueueSourceBlocked('pending',0,pending);
        const result=this.agent.inspectOwnedQueueRemovalReceipts();if(result.status!=='observed')return result;
        const unmapped=result.receipts.filter(row=>!this._ownedQueueProofMatches(row)).length;if(unmapped)return this._ownedQueueSourceBlocked('opaque',unmapped,0);
        const duplicates=Math.max(...['receiptId','queueRowId','ticketId','proofSha256'].map(key=>result.receipts.length-new Set(result.receipts.map(row=>row[key])).size));if(duplicates)return Object.freeze({...this._ownedQueueSourceBlocked('duplicate',0,0),duplicateCount:duplicates});
        return result;
    }
    compareRecallOwnedQueue(capture,queueRowIds){
        if(this._ownedQueueDisposed||this._ownedQueueCapture!==capture)return this._ownedQueueSourceBlocked('stale');
        const pending=this._ownedQueuePendingCount();if(!this.isIdle||this.isStreaming||this.isCompacting||this.isBashRunning)return this._ownedQueueSourceBlocked('active',0,pending);if(pending)return this._ownedQueueSourceBlocked('pending',0,pending);
        if(!this._ownedQueueDisplayMatches(capture)||[...capture.steering,...capture.followUp].some(row=>!this._ownedQueueProofMatches(row)))return this._ownedQueueSourceBlocked('stale');
        const result=this.agent.compareRecallOwnedQueue(capture,queueRowIds);if(result.status!=='recalled')return result;
        const ids=new Set(result.receipts.map(row=>row.queueRowId));
        if(ids.size!==queueRowIds.length||queueRowIds.some(id=>!ids.has(id))||result.receipts.some(row=>row.disposition!=='recalled'||!this._ownedQueueProofMatches(row)))return this._ownedQueueSourceBlocked('post_recall_unverified');
        // Exact identity, not text matching; preserve unrelated duplicate text while core is fenced.
        const steering=capture.steering.filter(row=>!ids.has(row.queueRowId)),followUp=capture.followUp.filter(row=>!ids.has(row.queueRowId));
        this._steeringMessages=steering.map(row=>row.text);this._followUpMessages=followUp.map(row=>row.text);
        const remaining=this.agent.inspectOwnedQueueRowIds(),remainingPending=this._ownedQueuePendingCount();
        if(remainingPending||JSON.stringify(remaining.steering)!==JSON.stringify(steering.map(row=>row.queueRowId))||JSON.stringify(remaining.followUp)!==JSON.stringify(followUp.map(row=>row.queueRowId)))return this._ownedQueueSourceBlocked('post_recall_unverified',0,remainingPending);
        const released=this.agent.finishOwnedQueueRecall(result);if(released.status!=='released')return this._ownedQueueSourceBlocked('post_recall_unverified');
        this._ownedQueueCapture=undefined;
        const receipt=Object.freeze({...result,remainingOpaque:0,remainingPending});
        try{this._emitQueueUpdate();}catch{/* exact recall occurred before observer */}
        return receipt;
    }
    compareExtractOwnedQueue(capture){
        if(this._ownedQueueDisposed||this._ownedQueueCapture!==capture)return this._ownedQueueSourceBlocked('stale');
        const pending=this._ownedQueuePendingCount();if(!this.isIdle||this.isStreaming||this.isCompacting||this.isBashRunning)return this._ownedQueueSourceBlocked('active',0,pending);if(pending)return this._ownedQueueSourceBlocked('pending',0,pending);
        if(!this._ownedQueueDisplayMatches(capture)||[...capture.steering,...capture.followUp].some(row=>!this._ownedQueueProofMatches(row)))return this._ownedQueueSourceBlocked('stale');
        const extracted=this.agent.compareExtractOwnedQueue(capture);if(extracted.status!=='extracted')return extracted;
        // No await or callbacks since core extraction. Remove display rows and proof mappings before publishing.
        this._steeringMessages=[];this._followUpMessages=[];
        for(const row of [...extracted.steering,...extracted.followUp])this._ownedQueueProofRows.delete(row.queueRowId);
        const remaining=this.agent.inspectOwnedQueueRowIds(),remainingPending=this._ownedQueuePendingCount();
        if(remaining.steering.length||remaining.followUp.length||remainingPending)return this._ownedQueueSourceBlocked('post_extract_unverified',remaining.steering.length+remaining.followUp.length,remainingPending);
        const result=Object.freeze({...extracted,remainingSteering:remaining.steering.length,remainingFollowUp:remaining.followUp.length,remainingOpaque:0,remainingPending});
        try{this._emitQueueUpdate();}catch{/* actual extraction occurred; observer error cannot counterfeit failure */}
        return result;
    }
    /** Number of pending messages (includes both steering and follow-up) */`);
 if(createHash('sha256').update(source).digest('hex')!==OVERLAY_NATIVE_AGENT_SESSION_SHA256)throw Error('native SDK output digest mismatch');
 return source;
}
