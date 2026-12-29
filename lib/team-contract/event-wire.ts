/** Native team command/event wire v1, aligned with team_domain::wire.
 * Pure shape/identity validation: this module has no authority to execute,
 * replay, approve, dispatch, or mutate anything.
 */
import { TeamExecutionContractError, TEAM_EXECUTION_SCHEMA_VERSION, HOST_STATES, ACTIVITY_STATES } from "./worker-projection";
import type { HostState, ActivityState } from "./worker-projection";

export const MAX_SAFE_TEAM_REVISION = Number.MAX_SAFE_INTEGER;
export const MAX_TEAM_EVENT_WIRE_BYTES = 64 * 1024;
const MAX_ID_BYTES = 256;
const MAX_JSON_DEPTH = 32;
const DELIVERY_STATES = ["pending", "sent", "not_sent", "uncertain"] as const;
const RECONCILIATION_STATES = ["not_sent", "exited"] as const;
export type NativeDelivery = typeof DELIVERY_STATES[number];
export type NativeReconciliation = typeof RECONCILIATION_STATES[number];

export interface TeamAttemptRefV1 {
  taskId: string;
  assignmentId: string;
  attemptId: string;
  workerId: string;
}

export type TeamCommandV1 =
  | { type: "register_task"; taskId: string }
  | { type: "admit_attempt"; identity: TeamAttemptRefV1 }
  | { type: "record_delivery"; identity: TeamAttemptRefV1; delivery: NativeDelivery }
  | { type: "observe_host"; identity: TeamAttemptRefV1; host: HostState }
  | { type: "observe_activity"; identity: TeamAttemptRefV1; activity: ActivityState }
  | { type: "report_result"; identity: TeamAttemptRefV1; resultId: string }
  | { type: "accept_result"; identity: TeamAttemptRefV1; resultId: string; reviewerId: string }
  | { type: "reject_result"; identity: TeamAttemptRefV1; resultId: string; reviewerId: string }
  | { type: "request_cancel"; identity: TeamAttemptRefV1 }
  | { type: "reconcile_attempt"; identity: TeamAttemptRefV1; disposition: NativeReconciliation };

export interface TeamEnvelopeV1 {
  schemaVersion: typeof TEAM_EXECUTION_SCHEMA_VERSION;
  teamId: string;
  incarnationId: string;
  expectedRevision: number;
  commandId: string;
  command: TeamCommandV1;
}

export interface TeamEventV1 {
  revision: number;
  envelope: TeamEnvelopeV1;
}

function invalid(field: string, reason: string): never {
  throw new TeamExecutionContractError(`${field}: ${reason}`);
}

function wellFormedUnicode(value: string): boolean {
  // JS strings may contain isolated UTF-16 surrogates; Rust String cannot.
  for (const char of value) {
    const code = char.codePointAt(0)!;
    if (code >= 0xd800 && code <= 0xdfff) return false;
  }
  return true;
}

/**
 * JSON.parse alone silently overwrites duplicate keys (including escape-equivalent
 * keys), losing evidence before the shape decoder can check it. Scan the original
 * token stream with one Set per object, including nested identity/envelope fields.
 * JSON.parse still provides value semantics; no partial/normalized text is let
 * through. This bounded scanner rejects malformed syntax, lone surrogates and
 * duplicated names before decoding. Do not use JSON.parse + object validator for
 * untrusted raw wire data.
 */
function parseTeamWireJson(serialized: string): unknown {
  if (typeof serialized !== "string" || serialized.length > MAX_TEAM_EVENT_WIRE_BYTES
    || new TextEncoder().encode(serialized).byteLength > MAX_TEAM_EVENT_WIRE_BYTES) {
    return invalid("wire", "expected bounded JSON text");
  }
  let cursor = 0;
  const whitespace = () => {
    while (cursor < serialized.length && /[ \t\r\n]/u.test(serialized[cursor])) cursor++;
  };
  const fail = () => invalid("wire", "invalid or ambiguous JSON");
  function str(): string {
    if (serialized[cursor] !== '"') return fail();
    const start = cursor++;
    while (cursor < serialized.length) {
      const char = serialized[cursor++];
      if (char === "\\") {
        // Skip the escaped character; JSON.parse below checks its escape syntax.
        if (cursor >= serialized.length) return fail();
        cursor++;
      } else if (char === '"') {
        let value: string;
        try { value = JSON.parse(serialized.slice(start, cursor)) as string; }
        catch { return fail(); }
        if (!wellFormedUnicode(value)) return fail();
        return value;
      }
    }
    return fail();
  }
  const number = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
  function value(depth: number): void {
    if (depth > MAX_JSON_DEPTH) return fail();
    whitespace();
    const head = serialized[cursor];
    if (head === "{") {
      cursor++;
      const keys = new Set<string>();
      whitespace();
      if (serialized[cursor] === "}") { cursor++; return; }
      for (;;) {
        const key = str();
        if (keys.has(key)) return fail();
        keys.add(key);
        whitespace();
        if (serialized[cursor++] !== ":") return fail();
        value(depth + 1);
        whitespace();
        const separator = serialized[cursor++];
        if (separator === "}") return;
        if (separator !== ",") return fail();
        whitespace();
      }
    }
    if (head === "[") {
      cursor++;
      whitespace();
      if (serialized[cursor] === "]") { cursor++; return; }
      for (;;) {
        value(depth + 1);
        whitespace();
        const separator = serialized[cursor++];
        if (separator === "]") return;
        if (separator !== ",") return fail();
      }
    }
    if (head === '"') { str(); return; }
    for (const word of ["true", "false", "null"]) {
      if (serialized.startsWith(word, cursor)) { cursor += word.length; return; }
    }
    number.lastIndex = cursor;
    const matched = number.exec(serialized);
    if (!matched) return fail();
    cursor = number.lastIndex;
  }
  value(0);
  whitespace();
  if (cursor !== serialized.length) return fail();
  try {
    return JSON.parse(serialized);
  } catch {
    return fail();
  }
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return invalid(field, "expected object");
  return value as Record<string, unknown>;
}

function exact(raw: Record<string, unknown>, keys: readonly string[], field: string): void {
  if (Object.keys(raw).length !== keys.length || keys.some((key) => !Object.hasOwn(raw, key))) {
    return invalid(field, "unexpected or missing fields");
  }
}

function id(raw: unknown, field: string): string {
  // Match Rust valid_id: UTF-8 bytes (not JS code units), no Cc controls,
  // and no boundary Unicode White_Space or BOM.
  if (typeof raw !== "string" || !raw || raw.length > MAX_ID_BYTES || !wellFormedUnicode(raw)
    || new TextEncoder().encode(raw).byteLength > MAX_ID_BYTES
    || /\p{Cc}/u.test(raw)
    || /^[\p{White_Space}\uFEFF]|[\p{White_Space}\uFEFF]$/u.test(raw)) {
    return invalid(field, "invalid native identity");
  }
  return raw;
}

function revision(raw: unknown, field: string, mustAdvance = false): number {
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0
    || (mustAdvance && raw >= MAX_SAFE_TEAM_REVISION)) return invalid(field, "invalid native revision");
  // Rust u64 normalizes negative zero.
  return raw === 0 ? 0 : raw;
}

function literal<T extends string>(raw: unknown, choices: readonly T[], field: string): T {
  if (typeof raw !== "string" || !(choices as readonly string[]).includes(raw)) return invalid(field, "unsupported state");
  return raw as T;
}

function attempt(raw: unknown): TeamAttemptRefV1 {
  const obj = record(raw, "identity");
  exact(obj, ["taskId", "assignmentId", "attemptId", "workerId"], "identity");
  return {
    taskId: id(obj.taskId, "identity.taskId"),
    assignmentId: id(obj.assignmentId, "identity.assignmentId"),
    attemptId: id(obj.attemptId, "identity.attemptId"),
    workerId: id(obj.workerId, "identity.workerId"),
  };
}

function command(raw: unknown): TeamCommandV1 {
  const obj = record(raw, "command");
  const type = obj.type;
  switch (type) {
    case "register_task":
      exact(obj, ["type", "taskId"], "command");
      return { type, taskId: id(obj.taskId, "command.taskId") };
    case "admit_attempt":
    case "request_cancel":
      exact(obj, ["type", "identity"], "command");
      return { type, identity: attempt(obj.identity) };
    case "record_delivery":
      exact(obj, ["type", "identity", "delivery"], "command");
      return { type, identity: attempt(obj.identity), delivery: literal(obj.delivery, DELIVERY_STATES, "command.delivery") };
    case "observe_host":
      exact(obj, ["type", "identity", "host"], "command");
      return { type, identity: attempt(obj.identity), host: literal(obj.host, HOST_STATES, "command.host") };
    case "observe_activity":
      exact(obj, ["type", "identity", "activity"], "command");
      return { type, identity: attempt(obj.identity), activity: literal(obj.activity, ACTIVITY_STATES, "command.activity") };
    case "report_result":
      exact(obj, ["type", "identity", "resultId"], "command");
      return { type, identity: attempt(obj.identity), resultId: id(obj.resultId, "command.resultId") };
    case "accept_result":
    case "reject_result":
      exact(obj, ["type", "identity", "resultId", "reviewerId"], "command");
      return { type, identity: attempt(obj.identity), resultId: id(obj.resultId, "command.resultId"), reviewerId: id(obj.reviewerId, "command.reviewerId") };
    case "reconcile_attempt":
      exact(obj, ["type", "identity", "disposition"], "command");
      return { type, identity: attempt(obj.identity), disposition: literal(obj.disposition, RECONCILIATION_STATES, "command.disposition") };
    default:
      return invalid("command.type", "unsupported command");
  }
}

function envelope(raw: unknown): TeamEnvelopeV1 {
  const obj = record(raw, "envelope");
  exact(obj, ["schemaVersion", "teamId", "incarnationId", "expectedRevision", "commandId", "command"], "envelope");
  if (obj.schemaVersion !== TEAM_EXECUTION_SCHEMA_VERSION) return invalid("envelope.schemaVersion", "unsupported version");
  return {
    schemaVersion: TEAM_EXECUTION_SCHEMA_VERSION,
    teamId: id(obj.teamId, "envelope.teamId"),
    incarnationId: id(obj.incarnationId, "envelope.incarnationId"),
    expectedRevision: revision(obj.expectedRevision, "envelope.expectedRevision", true),
    commandId: id(obj.commandId, "envelope.commandId"),
    command: command(obj.command),
  };
}

function event(raw: unknown): TeamEventV1 {
  const obj = record(raw, "event");
  exact(obj, ["revision", "envelope"], "event");
  const result = { revision: revision(obj.revision, "event.revision"), envelope: envelope(obj.envelope) };
  if (result.revision !== result.envelope.expectedRevision + 1) {
    return invalid("event.revision", "must equal expectedRevision plus one");
  }
  return result;
}

/** Validate raw JSON with duplicate-field and malformed-Unicode rejection. */
export function decodeTeamEnvelopeJson(serialized: string): TeamEnvelopeV1 {
  return envelope(parseTeamWireJson(serialized));
}
export function decodeTeamEventJson(serialized: string): TeamEventV1 {
  return event(parseTeamWireJson(serialized));
}

/** Encode validated application values, never treat them as authorization.
 * Raw JSON must use the strict decode functions instead of this path.
 */
export function encodeTeamEnvelopeJson(value: TeamEnvelopeV1): string {
  return JSON.stringify(envelope(value));
}
export function encodeTeamEventJson(value: TeamEventV1): string {
  return JSON.stringify(event(value));
}
