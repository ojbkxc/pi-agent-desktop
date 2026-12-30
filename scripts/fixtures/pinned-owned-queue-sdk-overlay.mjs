// Isolated experiment against the exact installed @earendil-works/pi-coding-agent 1.10.0.
// Never invoke this patch on shared node_modules or a production runtime.
import {createHash} from "node:crypto";
const sha=source=>createHash("sha256").update(source).digest("hex");
export const PINNED_AGENT_SESSION_SHA256="a0468f1cd0ac56c235df4b88d57771c24b44f0088aca2b4c5c1ba7ec1a30496f";
export const OVERLAY_AGENT_SESSION_SHA256="03f79588c97d096ff0c344f624c455d96bf302e5ce0c17de4bb3b2d9469ce81d";
export function patchOwnedQueueSdk(source){
 if(sha(source)!==PINNED_AGENT_SESSION_SHA256)throw Error("pinned overlay source digest mismatch");
 const once=(before,after)=>{const i=source.indexOf(before);if(i<0||source.indexOf(before,i+before.length)>=0)throw Error('pinned overlay anchor mismatch');source=source.slice(0,i)+after+source.slice(i+before.length);};
 const helpers=`
// PIXH experimental opt-in queue admission. Receipt describes this native append only.
function captureOwnedQueueAdmission(raw) {
    if (raw === undefined) return undefined;
    if (!raw || typeof raw.ticketId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(raw.ticketId) || typeof raw.proofSha256 !== "string" || !/^[a-f0-9]{64}$/.test(raw.proofSha256) || !(raw.signal instanceof AbortSignal) || typeof raw.authorize !== "function" || typeof raw.onReceipt !== "function") throw new Error("Invalid owned queue admission");
    return Object.freeze({ticketId:raw.ticketId,proofSha256:raw.proofSha256,signal:raw.signal,authorize:raw.authorize,onReceipt:raw.onReceipt});
}
function ownedQueueReceipt(admission, behavior, observation, reason) {
    return Object.freeze({ticketId:admission.ticketId,proofSha256:admission.proofSha256,behavior,observation,...(reason?{reason}:{})});
}
function notifyOwnedQueueReceipt(admission, receipt) {
    try { admission.onReceipt(receipt); } catch { /* observer failure cannot undo an actual append */ }
}
function rejectOwnedQueueAdmission(admission, behavior, reason) {
    const receipt=ownedQueueReceipt(admission,behavior,"not_queued",reason);
    notifyOwnedQueueReceipt(admission,receipt);
    throw Object.assign(new Error("Owned queue admission was not enqueued"),{code:"owned_queue_not_enqueued",queueAdmissionReceipt:receipt});
}
function prepareOwnedQueueImages(text, images, behavior, admission) {
    if (!admission) return images;
    if (admission.signal.aborted) rejectOwnedQueueAdmission(admission,behavior,"cancelled");
    const copied=Object.freeze((images??[]).map(image=>Object.freeze({type:image.type,data:image.data,mimeType:image.mimeType})));
    const prepared=Object.freeze({ticketId:admission.ticketId,proofSha256:admission.proofSha256,behavior,text,images:copied});
    let authorized=false;
    try { authorized=admission.authorize(prepared)===true; } catch { rejectOwnedQueueAdmission(admission,behavior,"guard_failed"); }
    if (admission.signal.aborted) rejectOwnedQueueAdmission(admission,behavior,"cancelled");
    if (!authorized) rejectOwnedQueueAdmission(admission,behavior,"guard_denied");
    return copied;
}
`;
 once('export class AgentSession {',helpers+'\nexport class AgentSession {');
 once('async _queueUserInput(text, images, behavior, source) {','async _queueUserInput(text, images, behavior, source, queueAdmission) {\n        if (queueAdmission?.signal.aborted) rejectOwnedQueueAdmission(queueAdmission,behavior,"cancelled");');
 once('await this._queueSteer(expandedText, processedInput.images);','await this._queueSteer(expandedText, processedInput.images, queueAdmission);');
 once('await this._queueFollowUp(expandedText, processedInput.images);','await this._queueFollowUp(expandedText, processedInput.images, queueAdmission);');
 once('return this._queueUserInput(text, images, "steer", options?.source ?? "interactive");','return this._queueUserInput(text, images, "steer", options?.source ?? "interactive", captureOwnedQueueAdmission(options?.queueAdmission));');
 once('return this._queueUserInput(text, images, "followUp", options?.source ?? "interactive");','return this._queueUserInput(text, images, "followUp", options?.source ?? "interactive", captureOwnedQueueAdmission(options?.queueAdmission));');
 once('async prompt(text, options) {\n        if (this._isEmittingAgentSettled)', 'async prompt(text, options) {\n        const queueAdmission=captureOwnedQueueAdmission(options?.queueAdmission);\n        if (queueAdmission) {\n            const behavior=options?.streamingBehavior;\n            if (behavior!=="steer" && behavior!=="followUp") throw Error("Owned queue admission requires streamingBehavior");\n            if (queueAdmission.signal.aborted) rejectOwnedQueueAdmission(queueAdmission,behavior,"cancelled");\n            if (this._isEmittingAgentSettled) rejectOwnedQueueAdmission(queueAdmission,behavior,"settling");\n            options={...options,queueAdmission};\n        }\n        if (this._isEmittingAgentSettled)');
 once('if (expandPromptTemplates && text.startsWith("/")) {\n            const handled = await this._tryExecuteExtensionCommand(text);','if (queueAdmission && expandPromptTemplates && text.startsWith("/")) this._throwIfExtensionCommand(text);\n        if (!queueAdmission && expandPromptTemplates && text.startsWith("/")) {\n            const handled = await this._tryExecuteExtensionCommand(text);');
 once('            await this._validateModelAndAuth();\n        }\n        finally {\n            this._promptPreflightCount--;','            if (queueAdmission) rejectOwnedQueueAdmission(queueAdmission,options.streamingBehavior,"not_streaming");\n            await this._validateModelAndAuth();\n        }\n        finally {\n            this._promptPreflightCount--;');
 once('await this._queueFollowUp(text, images);\n        }\n        else {\n            await this._queueSteer(text, images);','await this._queueFollowUp(text, images, options.queueAdmission);\n        }\n        else {\n            await this._queueSteer(text, images, options.queueAdmission);');
 for(const [name,behavior,array,native] of [['_queueSteer','steer','_steeringMessages','steer'],['_queueFollowUp','followUp','_followUpMessages','followUp']]){
  once('async '+name+'(text, images) {\n        this.'+array+'.push(text);\n        this._emitQueueUpdate();','async '+name+'(text, images, queueAdmission) {\n        images=prepareOwnedQueueImages(text,images,"'+behavior+'",queueAdmission);');
  once('        this.agent.'+native+'(message);\n    }\n    /**', '        this.agent.'+native+'(message);\n        this.'+array+'.push(text);\n        if (queueAdmission) notifyOwnedQueueReceipt(queueAdmission,ownedQueueReceipt(queueAdmission,"'+behavior+'","queued"));\n        this._emitQueueUpdate();\n    }\n    /**');
 }
 if(sha(source)!==OVERLAY_AGENT_SESSION_SHA256)throw Error("pinned overlay output digest mismatch");
 return source;
}
