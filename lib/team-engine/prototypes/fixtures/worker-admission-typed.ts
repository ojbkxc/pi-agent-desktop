/** Typed fixture helpers: exact admission target, no worker invoke function. */
import type {AdmissionSnapshot,AdmissionToken,AdmissionWorkerTarget} from "../durable-admission";
import type {WorkerAdmissionQuery,WorkerAdmissionView} from "../worker-admission-view";

export const fixtureWorker={workerId:"worker-alpha",sessionId:"session-1",generation:1} satisfies AdmissionWorkerTarget;
export function exactWorkerQuery(snapshot:AdmissionSnapshot,token:AdmissionToken):WorkerAdmissionQuery{
  if(!token.workerTarget)throw Error("Fixture requires scoped token");
  return {schemaVersion:1,teamId:snapshot.teamId,incarnationId:snapshot.incarnationId,
    observedEpoch:snapshot.epoch,observedRevision:snapshot.revision,intentEpoch:token.epoch,
    operationId:token.operationId,reservationId:token.reservationId,workerTarget:token.workerTarget};
}
export function describeFixtureAction(view:WorkerAdmissionView):"inspect"|"wait-or-reconcile"|"reconcile"|"read-receipt"|"blocked"{
  switch(view.status){
    case "rejected":return "blocked";
    case "reconcile-only":return view.nextAction;
    case "started":return view.nextAction;
    case "unknown":return view.nextAction;
    case "settled":return view.nextAction;
    default:{const exhaustive:never=view;return exhaustive;}
  }
}
