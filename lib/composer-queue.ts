import { randomUUID } from "node:crypto";
import type { PendingComposerMessage } from "./composer-queue-types";

type QueueState = { items: PendingComposerMessage[]; paused: boolean; version: number };
// Survive wrapper idle eviction and Next hot reload, just like live sessions.
const registry = globalThis as typeof globalThis & { __piComposerQueues?: Map<string, QueueState> };
function stateFor(id: string): QueueState {
  const queues = registry.__piComposerQueues ??= new Map();
  let state = queues.get(id);
  if (!state) queues.set(id, state = { items: [], paused: false, version: 0 });
  state.version ??= 0;
  return state;
}

export function getPendingComposerMessages(sessionId: string): PendingComposerMessage[] {
  return registry.__piComposerQueues?.get(sessionId)?.items.map(item => ({ ...item })) ?? [];
}

/** Hold already-admitted input in a cold wrapper's outbox before policy changes.
 * Idempotent and non-delivering: a replacement cannot silently send these rows. */
export function holdPendingComposerInputForReview(sessionId: string): boolean {
  const state = registry.__piComposerQueues?.get(sessionId);
  if (!state?.items.length) return false;
  if (!state.paused || state.items.some(item => !item.reviewRequired)) {
    state.items = state.items.map((item): PendingComposerMessage => ({ ...item, reviewRequired: true }));
    state.paused = true;
    state.version = (state.version ?? 0) + 1;
  }
  return true;
}

export function getComposerQueueVersion(sessionId: string): number {
  return registry.__piComposerQueues?.get(sessionId)?.version ?? 0;
}

/**
 * Drop a session's outbox state entirely — for a session whose file was deleted
 * (DELETE /api/sessions/[id]) nothing will ever deliver or read it again, and
 * undelivered entries, image payloads included, would otherwise stay on
 * globalThis for the life of the process. Deliberately NOT called from
 * ComposerQueue.dispose(): the outbox must survive idle wrapper eviction
 * (docs/agents/fork-sessions.md), so only permanent destruction clears it.
 */
export function disposeComposerQueueState(sessionId: string): void {
  registry.__piComposerQueues?.delete(sessionId);
}

/** Editable outbox. Items enter the SDK only when claimed for delivery.
 * Never clear/rebuild SDK queues: that loses attachments and races its agent loop.
 */
export class ComposerQueue {
  private timer?: ReturnType<typeof setTimeout>;
  private disposed = false;
  private delivering = false;
  private readonly state: QueueState;

  constructor(sessionId: string, private readonly callbacks: {
    canDeliver: () => boolean;
    deliver: (item: PendingComposerMessage, steer: boolean) => Promise<unknown>;
    changed: (items: PendingComposerMessage[], version: number) => void;
    failed: (error: unknown) => void;
  }, storage: "shared" | "instance" = "shared") {
    this.state = storage === "instance" ? { items: [], paused: false, version: 0 } : stateFor(sessionId);
  }

  snapshot() { return this.state.items.map(item => ({ ...item })); }
  get version() { return this.state.version; }
  get deliveryInFlight() { return this.delivering; }

  /** Transfer already-admitted input custody, not new admission. Preserve every
   * accepted item (even if recovery exceeds the normal admission cap). No
   * callback or scheduling is allowed until the stale wrapper is disposed. */
  retainForExternalReload(parked: readonly Pick<PendingComposerMessage, "message" | "images">[]): void {
    if (!parked.length && !this.state.items.length) return;
    const ids = new Set(this.state.items.map(item => item.id));
    const recovered = parked.map((entry, index): PendingComposerMessage => {
      let id = `external-recovery:${this.state.version + 1}:${index}`;
      while (ids.has(id)) id += ":";
      ids.add(id);
      return { id, message: entry.message, ...(entry.images?.length ? { images: entry.images } : {}), reviewRequired: true };
    });
    const held = this.state.items.map((item): PendingComposerMessage => ({ ...item, reviewRequired: true }));
    this.state.items = [...held, ...recovered];
    this.state.paused = true;
    this.state.version++;
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
  }


  /** Recover a previously admitted input whose outcome could not be confirmed.
   * It is not new admission and must not be silently delivered. */
  retainForManualReview(entry: Pick<PendingComposerMessage, "message" | "images">): void {
    const ids = new Set(this.state.items.map(item => item.id));
    let id = `manual-recovery:${this.state.version + 1}`;
    while (ids.has(id)) id += ":";
    this.state.items.push({ id, message: entry.message, ...(entry.images?.length ? { images: entry.images } : {}), reviewRequired: true });
    this.changed();
  }

  enqueue(message: string, images?: PendingComposerMessage["images"], id = randomUUID()) {
    if (typeof message !== "string" || (!message.trim() && !images?.length)) throw new Error("Message is empty");
    if (this.state.items.length >= 100) throw new Error("Too many queued messages");
    const item = { id, message, ...(images?.length ? { images } : {}) };
    this.state.items.push(item);
    this.state.paused = false;
    this.changed();
    this.wake();
    return item;
  }

  take(id: string) {
    const index = this.state.items.findIndex(item => item.id === id);
    // Idle delivery, another window or a rapid second click may win the claim.
    // Missing is a normal no-op; never send or restore the original again.
    if (index < 0) return null;
    const [item] = this.state.items.splice(index, 1);
    this.changed();
    if (item.reviewRequired) this.wake();
    return item;
  }

  async sendNow(id: string) {
    if (this.state.items.some(item => item.id === id && item.reviewRequired)) {
      throw new Error("Review the recovered input before sending it.");
    }

    const item = this.take(id);
    if (!item) return;
    try {
      await this.callbacks.deliver(item, true);
    } catch (error) {
      this.state.items.unshift(item);
      this.pause();
      this.changed();
      throw error;
    }
  }

  pause() { this.state.paused = true; }

  wake() {
    if (this.disposed || this.timer || this.delivering || this.state.paused || !this.state.items.length || this.state.items[0].reviewRequired) return;
    // agent_settled is emitted before SDK idle flags and RPC admission settle.
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.drain();
    }, 0);
  }

  private async drain() {
    if (this.disposed || this.delivering || this.state.paused || !this.state.items.length || this.state.items[0].reviewRequired || !this.callbacks.canDeliver()) return;
    const item = this.take(this.state.items[0].id);
    if (!item) return;
    this.delivering = true;
    try {
      await this.callbacks.deliver(item, false);
    } catch (error) {
      this.state.items.unshift(item);
      this.pause();
      this.changed();
      this.callbacks.failed(error);
    } finally {
      this.delivering = false;
      this.wake();
    }
  }

  private changed() { this.state.version++; this.callbacks.changed(this.snapshot(), this.version); }

  dispose() {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
  }
}
