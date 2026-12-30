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
