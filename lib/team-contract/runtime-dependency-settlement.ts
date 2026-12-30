/** Runtime dependency admission is closure, not acceptance or success.
 * Legacy tickets may have been closed while an assignment was still
 * pending/running. Preserve those records but never treat them as ready.
 * Pure so actual writers and read-only readiness projections agree. */
export function isRuntimeDependencySettled(ticket:unknown):boolean{
  if(!ticket||typeof ticket!=="object"||Array.isArray(ticket))return false;
  const row=ticket as {status?:unknown;assignments?:unknown};
  return row.status==="ended"&&Array.isArray(row.assignments)&&row.assignments.every(assignment=>
    !!assignment&&typeof assignment==="object"&&!Array.isArray(assignment)&&
    (assignment as {status?:unknown}).status==="ended");
}

/** A ticket's historical closure cannot release an explicitly running
 * assignment. Admission checks use the same recorded ownership irrespective
 * of ticket status; normal settled success/failure/cancellation are unaffected. */
export function hasRuntimeRunningAssignment(ticket:unknown,member:string):boolean{
  if(!ticket||typeof ticket!=="object"||Array.isArray(ticket))return false;
  const assignments=(ticket as {assignments?:unknown}).assignments;
  return Array.isArray(assignments)&&assignments.some(assignment=>{
    if(!assignment||typeof assignment!=="object"||Array.isArray(assignment))return false;
    const row=assignment as {assignee?:unknown;status?:unknown};
    return row.assignee===member&&row.status==="running";
  });
}
