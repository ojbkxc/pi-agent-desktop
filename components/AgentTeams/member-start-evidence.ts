/** Local browser safety journal: a scoped start with no exact receipt stays
 * held across navigation/reload. This is not a cross-device idempotency key. */
const PREFIX = "pi-team-member-start-v1:";
const LIMIT = 512;
function read(scope: string): string[] {
  const raw = localStorage.getItem(PREFIX + scope);
  if (raw === null) return [];
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed) || parsed.length > LIMIT || parsed.some(v => typeof v !== "string" || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(v))
    || new Set(parsed).size !== parsed.length) throw Error("Invalid member start evidence");
  return parsed;
}
export function readMemberStartEvidence(scope: string): string[] | null {
  try { return read(scope); } catch { return null; }
}
export function holdMemberStarts(scope: string, names: readonly string[]): boolean {
  try {
    names=names.map(name=>name.toLowerCase());
    if(!names.length || new Set(names).size!==names.length || names.some(n=>!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(n)))return false;
    const current = read(scope);
    if (names.some(n => current.includes(n)) || current.length + names.length > LIMIT) return false;
    localStorage.setItem(PREFIX + scope, JSON.stringify([...current, ...names]));
    return true;
  } catch { return false; }
}
export function confirmMemberStarts(scope: string, names: readonly string[]): void {
  try {
    names=names.map(name=>name.toLowerCase());
    const current = read(scope);
    localStorage.setItem(PREFIX + scope, JSON.stringify(current.filter(n => !names.includes(n))));
  } catch { /* retained lock is safer than removing evidence on a write error */ }
}
