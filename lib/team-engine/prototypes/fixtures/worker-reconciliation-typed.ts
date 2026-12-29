/** Typechecked example for a read-only UI consumer, not a control adapter. */
import type {AdmissionSnapshot} from "../durable-admission";
import type {WorkerReconciliationReport} from "../worker-reconciliation";
import type {WorkerRecoverySummary,WorkerRecoverySummaryQuery} from "../worker-recovery-summary";

export function operatorLabel(report:WorkerReconciliationReport):"blocked"|"inspect"|"read-receipt"{
  switch(report.status){
    case "rejected":return "blocked";
    case "ambiguous":
    case "reconcile-only":return "inspect";
    case "correlated":return "read-receipt";
    default:{const exhaustive:never=report;return exhaustive;}
  }
}
export function summaryQuery(snapshot:AdmissionSnapshot,offset=0,limit=6):WorkerRecoverySummaryQuery{
  return {schemaVersion:1,teamId:snapshot.teamId,incarnationId:snapshot.incarnationId,
    observedEpoch:snapshot.epoch,observedRevision:snapshot.revision,offset,limit};
}
export function receiptProgress(summary:WorkerRecoverySummary):number|null{
  return summary.status==="ready"?summary.receiptProgress.percentage:null;
}
