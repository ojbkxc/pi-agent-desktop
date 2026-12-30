/** A history page is a paired projection: never deduplicate ids independently
 * of message indices. Keep existing rows (and optimistic tail) untouched. */
export function uniqueHistoryPrefix<T>(
  loadedEntryIds: readonly string[],
  page: { messages: readonly T[]; entryIds: readonly string[] },
): { messages: T[]; entryIds: string[] } {
  if (page.messages.length !== page.entryIds.length) throw new Error("Invalid history page alignment");
  const loaded = new Set(loadedEntryIds);
  const seen = new Set<string>();
  const messages: T[] = [];
  const entryIds: string[] = [];
  let reachesLoaded = false;
  for (let i = 0; i < page.entryIds.length; i++) {
    const id = page.entryIds[i];
    if (typeof id !== "string" || !id || seen.has(id)) throw new Error("Invalid history page identity");
    seen.add(id);
    if (loaded.has(id)) {
      reachesLoaded = true;
      continue;
    }
    // An older page can overlap its newer boundary, never insert a new row
    // after that boundary. Fail closed on a contradictory branch/order.
    if (reachesLoaded) throw new Error("Invalid history page overlap order");
    messages.push(page.messages[i]);
    entryIds.push(id);
  }
  return { messages, entryIds };
}
