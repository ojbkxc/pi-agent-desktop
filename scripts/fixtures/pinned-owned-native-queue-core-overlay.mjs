// Test-only disposable patch against exact MIT-licensed Pi Agent Core source.
// Never modifies the shared dependency or production runtime.
import {createHash} from 'node:crypto';
export const OVERLAY_CORE_SHA256='fe7f14dc3c157330a6cc8a6c54d9d5e04c7c9df987746c95db7dd566afe9179e';
export const PINNED_CORE_SHA256='f45ae001e2b14fced8ae151f0a00303b5fbdb5fc4b25418d45de6a5546f48a8c';
export function patchOwnedNativeQueueCore(source){
 if(createHash('sha256').update(source).digest('hex')!==PINNED_CORE_SHA256)throw Error('pinned core source digest mismatch');
 const once=(before,after)=>{const i=source.indexOf(before);if(i<0||source.indexOf(before,i+before.length)>=0)throw Error('pinned core anchor mismatch');source=source.slice(0,i)+after+source.slice(i+before.length);};
 const begin=source.indexOf('class PendingMessageQueue {'),end=source.indexOf('/**\n * Stateful wrapper around the low-level agent loop.',begin);if(begin<0||end<0)throw Error('queue class anchor mismatch');
 source=source.slice(0,begin)+`// PIXH disposable fixture: per-enqueue row identity, shared mutation revision.
class PendingMessageQueue {
    rows=[];
    _mode;
    hooks;
    constructor(mode,hooks){this._mode=mode;this.hooks=hooks;}
    get mode(){return this._mode;}
    set mode(value){this.hooks.writable();if(value!==this._mode){this._mode=value;this.hooks.changed();}}
    enqueue(message,metadata){
        this.hooks.writable();
        const row={queueRowId:this.hooks.nextId(),message,metadata};
        this.rows.push(row);this.hooks.changed();return row.queueRowId;
    }
    hasItems(){return this.rows.length>0;}
    peekRows(){return this._mode==='all'?this.rows.slice():(this.rows[0]?[this.rows[0]]:[]);}
    peek(){return this.peekRows().map(row=>row.message);}
    drain(){this.hooks.writable();const drained=this.peekRows();if(drained.length){this.rows=this.rows.slice(drained.length);this.hooks.changed();}return drained.map(row=>row.message);}
    clear(){this.hooks.writable();if(this.rows.length){this.rows=[];this.hooks.changed();}}
    snapshotRows(){return this.rows.slice();}
    // Only called by Agent compare-extract after exact frozen capture validation.
    extractAll(){this.rows=[];}
}
function ownedQueueMetadata(metadata,behavior){
    if(!metadata||typeof metadata.ticketId!=='string'||!/^[A-Za-z0-9._:-]{1,128}$/.test(metadata.ticketId)||typeof metadata.proofSha256!=='string'||!/^[a-f0-9]{64}$/.test(metadata.proofSha256))return null;
    return Object.freeze({ticketId:metadata.ticketId,proofSha256:metadata.proofSha256,behavior});
}
function ownedQueueRow(row){
    const m=row.message,meta=row.metadata;
    if(!meta||m?.role!=='user'||!Number.isFinite(m.timestamp)||!Array.isArray(m.content)||m.content[0]?.type!=='text'||typeof m.content[0].text!=='string'||m.content.slice(1).some(image=>image?.type!=='image'||typeof image.data!=='string'||typeof image.mimeType!=='string'))return null;
    return Object.freeze({queueRowId:row.queueRowId,...meta,text:m.content[0].text,images:Object.freeze(m.content.slice(1).map(image=>Object.freeze({type:'image',data:image.data,mimeType:image.mimeType}))),timestamp:m.timestamp});
}
`+source.slice(end);
 once('export class Agent {\n    _state;',`export class Agent {
    _ownedQueueEpoch='fixture-queue-epoch-'+globalThis.crypto.randomUUID();
    _ownedQueueRevision=0;
    _ownedQueueSequence=0;
    _ownedQueueLease=undefined;
    _state;`);
 once('this.steeringQueue = new PendingMessageQueue(runtimeOptions.steeringMode ?? "one-at-a-time");\n        this.followUpQueue = new PendingMessageQueue(runtimeOptions.followUpMode ?? "one-at-a-time");',`const queueHooks={writable:()=>this._assertOwnedQueueWritable(),changed:()=>{this._ownedQueueRevision++;},nextId:()=> 'fixture-queue-row-'+this._ownedQueueEpoch.slice('fixture-queue-epoch-'.length)+'-'+(++this._ownedQueueSequence)};
        this.steeringQueue = new PendingMessageQueue(runtimeOptions.steeringMode ?? "one-at-a-time",queueHooks);
        this.followUpQueue = new PendingMessageQueue(runtimeOptions.followUpMode ?? "one-at-a-time",queueHooks);`);
 once('steer(message) {\n        this.steeringQueue.enqueue(message);','steer(message,metadata) {\n        const owned=ownedQueueMetadata(metadata,"steer");const id=this.steeringQueue.enqueue(message,owned);return owned?id:undefined;');
 once('followUp(message) {\n        this.followUpQueue.enqueue(message);','followUp(message,metadata) {\n        const owned=ownedQueueMetadata(metadata,"followUp");const id=this.followUpQueue.enqueue(message,owned);return owned?id:undefined;');
 for(const start of ['reset() {','async prompt(input, images) {','async continue() {','async runWithLifecycle(executor) {'])once(start,start+'\n        this._assertOwnedQueueWritable();');
 once('    /** Active abort signal for the current run, if any. */',`    get ownedQueueFenced(){return !!this._ownedQueueLease;}
    _assertOwnedQueueWritable(){if(this._ownedQueueLease)throw Object.assign(new Error('Owned queue source is fenced'),{code:'owned_queue_fenced'});}
    // Identity-only diagnostic even for opaque rows; no raw custom content.
    inspectOwnedQueueRowIds(){return Object.freeze({epoch:this._ownedQueueEpoch,revision:this._ownedQueueRevision,steering:Object.freeze(this.steeringQueue.snapshotRows().map(row=>row.queueRowId)),followUp:Object.freeze(this.followUpQueue.snapshotRows().map(row=>row.queueRowId))});}
    _ownedQueueRows(){const steering=this.steeringQueue.snapshotRows().map(ownedQueueRow),followUp=this.followUpQueue.snapshotRows().map(ownedQueueRow);return{steering,followUp,opaqueCount:[...steering,...followUp].filter(row=>row===null).length};}
    _ownedQueueBlocked(reason,opaqueCount=0,pendingCount=0){return Object.freeze({status:'blocked',reason,opaqueCount,pendingCount});}
    beginOwnedQueueCapture(){
        if(this._ownedQueueLease)return this._ownedQueueBlocked('fenced');
        if(this.activeRun)return this._ownedQueueBlocked('active');
        const rows=this._ownedQueueRows();if(rows.opaqueCount)return this._ownedQueueBlocked('opaque',rows.opaqueCount);
        const capture=Object.freeze({status:'captured',captureId:'fixture-capture-'+globalThis.crypto.randomUUID(),epoch:this._ownedQueueEpoch,revision:this._ownedQueueRevision,complete:true,fenced:true,idle:true,opaqueCount:0,pendingCount:0,steeringMode:this.steeringMode,followUpMode:this.followUpMode,steering:Object.freeze(rows.steering),followUp:Object.freeze(rows.followUp)});
        this._ownedQueueLease={capture,extracted:false};return capture;
    }
    cancelOwnedQueueCapture(capture){
        if(!this._ownedQueueLease||this._ownedQueueLease.extracted||this._ownedQueueLease.capture!==capture||capture.epoch!==this._ownedQueueEpoch||capture.revision!==this._ownedQueueRevision||capture.steeringMode!==this.steeringMode||capture.followUpMode!==this.followUpMode)return this._ownedQueueBlocked('stale');
        const rows=this._ownedQueueRows();if(rows.opaqueCount||JSON.stringify(rows.steering)!==JSON.stringify(capture.steering)||JSON.stringify(rows.followUp)!==JSON.stringify(capture.followUp))return this._ownedQueueBlocked('stale',rows.opaqueCount);
        this._ownedQueueLease=undefined;this._ownedQueueRevision++;return Object.freeze({status:'cancelled',epoch:this._ownedQueueEpoch,revision:this._ownedQueueRevision});
    }
    compareExtractOwnedQueue(capture){
        const lease=this._ownedQueueLease;
        if(!lease||lease.extracted||lease.capture!==capture||capture.epoch!==this._ownedQueueEpoch||capture.revision!==this._ownedQueueRevision||capture.steeringMode!==this.steeringMode||capture.followUpMode!==this.followUpMode)return this._ownedQueueBlocked('stale');
        if(this.activeRun)return this._ownedQueueBlocked('active');
        const rows=this._ownedQueueRows();if(rows.opaqueCount||JSON.stringify(rows.steering)!==JSON.stringify(capture.steering)||JSON.stringify(rows.followUp)!==JSON.stringify(capture.followUp))return this._ownedQueueBlocked('stale',rows.opaqueCount);
        // Atomic two-mode removal: no callback or await; old source stays fenced.
        this.steeringQueue.extractAll();this.followUpQueue.extractAll();this._ownedQueueRevision++;lease.extracted=true;
        return Object.freeze({status:'extracted',captureId:capture.captureId,receiptId:'fixture-extract-'+globalThis.crypto.randomUUID(),epoch:this._ownedQueueEpoch,previousRevision:capture.revision,revision:this._ownedQueueRevision,complete:true,fenced:true,idle:true,steering:capture.steering,followUp:capture.followUp,remainingCount:0});
    }
    /** Active abort signal for the current run, if any. */`);
 if(createHash('sha256').update(source).digest('hex')!==OVERLAY_CORE_SHA256)throw Error('patched core output digest mismatch');
 return source;
}
