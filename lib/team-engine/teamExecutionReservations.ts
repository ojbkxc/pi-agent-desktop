/**
 * Process-local effect admission and bounded drain. The persistent execution
 * gate remains the authority: a reservation never authorizes an operation.
 * Each caller checks it twice, once before registration and immediately
 * before invoking the effect. A controller closes persistent admission first,
 * then drains this team's earlier reservations and reconciles actual activity.
 *
 * This is deliberately not a scheduler, mutex around host awaits, distributed
 * lock, or proof that a settled host request stopped a worker.
 */
import { resolve } from "node:path";

type ReservationOutcome = "not-started" | "settled" | "uncertain";
type Reservation = { done: Promise<ReservationOutcome>; outcome?: ReservationOutcome };
type TeamAdmission = {
  epoch: symbol;
  checking: number;
  draining: number;
  active: Set<Reservation>;
};

// Next can evaluate this module in separate server chunks. Share one in-process
// registry across them; another process still needs its own external fence.
const registrySymbol = Symbol.for("pi-web.team-execution-reservations.v1");
const globals = globalThis as typeof globalThis & { [registrySymbol]?: Map<string, TeamAdmission> };
const registry = globals[registrySymbol] ??= new Map<string, TeamAdmission>();
function keyFor(teamDir: string) {
  if (!teamDir) throw Error("Team execution reservation requires the team directory");
  const key = resolve(teamDir);
  return process.platform === "win32" ? key.toLowerCase() : key;
}
function stateFor(key: string) {
  let state = registry.get(key);
  if (!state) {
    state = { epoch: Symbol(), checking: 0, draining: 0, active: new Set() };
    registry.set(key, state);
  }
  return state;
}
function retireEmpty(key: string, state: TeamAdmission) {
  if (state.checking === 0 && state.draining === 0 && state.active.size === 0 && registry.get(key) === state) {
    registry.delete(key);
  }
}
export class TeamExecutionReservationClosed extends Error {
  constructor() {
    super("团队执行代际已变化，未发出此次操作。");
    this.name = "TeamExecutionReservationClosed";
  }
}

/** gate → register → gate → invoke. A closed epoch cannot be resurrected by
 * a delayed gate result, even when a new pause/resume cycle already finished. */
export async function withTeamExecutionReservation<T>(
  teamDir: string,
  assertAllowed: () => Promise<void>,
  // A multi-stage effect may recheck its still-live epoch immediately
  // before a later external call or durable commit. Single-stage callers
  // continue to ignore this argument.
  effect: (assertEffectEpoch:()=>void) => Promise<T> | T,
): Promise<T> {
  const key = keyFor(teamDir);
  const state = stateFor(key), epoch = state.epoch;
  const checkEpoch = () => {
    if (state.epoch !== epoch || registry.get(key) !== state) throw new TeamExecutionReservationClosed();
  };
  state.checking++;
  let reservation: Reservation | undefined;
  let finish: ((outcome: ReservationOutcome) => void) | undefined;
  let started = false;
  let effectLive=false;
  const assertEffectEpoch=()=>{
    if(!effectLive)throw new TeamExecutionReservationClosed();
    checkEpoch();
  };
  let outcome: ReservationOutcome = "not-started";
  try {
    await assertAllowed();
    checkEpoch();
    const signal = Promise.withResolvers<ReservationOutcome>();
    reservation = { done: signal.promise };
    finish = signal.resolve;
    state.active.add(reservation);
    // Registration is synchronous. No controller can drain between the
    // final epoch check and synchronous invocation of the effect.
    await assertAllowed();
    checkEpoch();
    started = true;
    effectLive=true;
    const result = await effect(assertEffectEpoch);
    outcome = "settled";
    return result;
  } catch (error) {
    if (started) outcome = "uncertain";
    throw error;
  } finally {
    effectLive=false;
    if (reservation) {
      reservation.outcome = outcome;
      finish!(outcome);
      state.active.delete(reservation);
    }
    state.checking--;
    retireEmpty(key, state);
  }
}

export interface TeamExecutionDrainResult {
  drained: boolean;
  pending: number;
  uncertain: number;
}

/** Call only AFTER closing the persistent gate and before collecting final
 * worker activity. New attempts still read that gate. Invalidate even checks
 * which have not registered yet; wait only for the already registered set.
 * A timeout never cancels an underlying host operation or authorizes retry. */
export async function drainTeamExecutionReservations(
  teamDir: string,
  timeoutMs: number,
): Promise<TeamExecutionDrainResult> {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > 60_000) {
    throw Error("Team execution drain requires a bounded timeout (0–60000ms)");
  }
  const key = keyFor(teamDir);
  const state = stateFor(key);
  state.epoch = Symbol();
  state.draining++;
  const admitted = [...state.active];
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (admitted.some(item => item.outcome === undefined) && timeoutMs > 0) {
      await Promise.race([
        Promise.all(admitted.map(item => item.done)),
        new Promise<void>(resolve => { timer = setTimeout(resolve, timeoutMs); }),
      ]);
    }
    const pending = admitted.filter(item => item.outcome === undefined).length;
    const uncertain = admitted.filter(item => item.outcome === "uncertain").length;
    return { drained: pending === 0 && uncertain === 0, pending, uncertain };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    state.draining--;
    retireEmpty(key, state);
  }
}
