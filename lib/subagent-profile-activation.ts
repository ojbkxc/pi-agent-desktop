import { isDeepStrictEqual } from "node:util";
import { parseFrontmatter } from "./frontmatter";

export class ProfileActivationError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409 = 409) {
    super(message);
  }
}

const OPEN = /^(?:\uFEFF)?---[ \t]*(\r\n|\n|\r)/;
const ENABLED_LINE = /^((?:enabled|"enabled"|'enabled')[ \t]*:[ \t]*)(?:true|false)([ \t]*(?:#[^\r\n]*)?)(?=\r\n|\n|\r|$)/gm;

/** Only the application-owned activation bit changes. All other source bytes,
 * including the authored prompt, tool grants/denials, and foreign YAML, stay.
 * Complex YAML that cannot be safely edited by a scalar replacement is refused.
 */
export function editProfileActivation(source: string, enabled: boolean): string {
  const opening = OPEN.exec(source);
  const before = parseFrontmatter(source);
  if (!opening) {
    // Plain Markdown has no disabled flag; leave an enabled no-op untouched.
    if (enabled) return source;
    const bom = source.startsWith("\uFEFF") ? "\uFEFF" : "";
    const newline = /\r\n|\n|\r/.exec(source)?.[0] ?? "\n";
    return `${bom}---${newline}enabled: false${newline}---${newline}${source.slice(bom.length)}`;
  }
  if (!before.data) throw new ProfileActivationError("Cannot edit agent profile: invalid frontmatter", 400);
  const current = typeof before.data.enabled === "boolean" ? before.data.enabled : true;
  if (current === enabled) return source;

  const closingPattern = /^---[ \t]*(?:(?:\r\n|\n|\r)|$)/gm;
  closingPattern.lastIndex = opening[0].length;
  const closing = closingPattern.exec(source);
  if (!closing) throw new ProfileActivationError("Cannot edit agent profile: invalid frontmatter", 400);
  const prefix = source.slice(0, opening[0].length);
  const yaml = source.slice(prefix.length, closing.index);
  const suffix = source.slice(closing.index);
  const lines = [...yaml.matchAll(ENABLED_LINE)];
  let next: string;
  if (lines.length === 1) {
    next = prefix + yaml.replace(ENABLED_LINE, (_line, start: string, end: string) => `${start}${enabled}${end}`) + suffix;
  } else if (!Object.hasOwn(before.data, "enabled") && !Object.hasOwn(before.data, "<<")) {
    // Do not add a new key to a root merge mapping: profile readers with
    // different YAML merge support could disagree on the inherited value.
    next = prefix + `enabled: ${enabled}${opening[1]}` + yaml + suffix;
  } else {
    throw new ProfileActivationError("Cannot edit agent profile: unsupported activation field");
  }
  const after = parseFrontmatter(next);
  if (!after.data || after.rest !== before.rest || after.data.enabled !== enabled) {
    throw new ProfileActivationError("Cannot edit agent profile: unsupported activation field");
  }
  const beforeOther = { ...before.data };
  const afterOther = { ...after.data };
  delete beforeOther.enabled;
  delete afterOther.enabled;
  if (!isDeepStrictEqual(beforeOther, afterOther)) {
    throw new ProfileActivationError("Cannot edit agent profile: would change other fields");
  }
  return next;
}
