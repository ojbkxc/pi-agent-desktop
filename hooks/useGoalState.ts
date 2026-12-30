"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { GoalState } from "@/lib/goal/goal-types";

/**
 * `/goal` 目标进度条的数据源：按会话 id 拉 `GET /api/goals/<session>`，**只在
 * `status === "active"` 时每 2 秒轮询**（paused / completed / cleared 停止，保留最后一次
 * 快照，避免条在暂停瞬间闪没）。形状对齐 `hooks/useTeamPlan.ts`。
 *
 * - 页面不可见（`document.visibilityState !== "visible"`）时暂停，切回前台立即补拉；
 * - `sessionId` 为 null 时**零请求**；
 * - 该会话没有目标（`{ goal: null }`）时停止轮询、快照置空；由 `refreshKey`（会话消息数）
 *   触发下一次拉取，使随后新建的目标及时出现；
 * - 快照清空**只发生在 `sessionId` 变化时**：`refreshKey` 只补拉、保留旧快照直到新响应
 *   落地，否则每发/收一条消息 `/goal` 条都会整体卸载再挂回（头部跳动）。
 *
 * 不 import 任何含 node:fs 的模块：只依赖纯类型。
 */

/** 轮询节奏（活跃期）。 */
export const GOAL_POLL_MS = 2000;

// ChatWindow can remount while its previous explicit status write is still
// pending. Retain only a transient, per-session in-flight lock (not a goal
// cache); no old receipt is shared across mounted views or stored on disk.
const pendingGoalWrites = new Set<string>();
const pendingGoalListeners = new Set<(sessionId: string) => void>();
function notifyPendingGoalWrites(sessionId: string) {
  for (const notify of pendingGoalListeners) notify(sessionId);
}

export interface UseGoalStateResult {
  /** 当前目标；无目标时为 null。 */
  goal: GoalState | null;
  /** 拉取失败信息（网络 / 500）；成功或「无目标」时为 null。 */
  error: string | null;
  /** Current session mutation, including a previous visit still awaiting a receipt. */
  statusPending: boolean;
  /** A failed mutation from this exact visit only. */
  statusError: string | null;
  /** 主动补拉一次。 */
  refresh(): void;
  /**
   * 暂停 / 恢复（写 `PATCH /api/goals/<session>`），成功后立刻用返回的目标覆盖快照。
   *
   * 为什么放这里而不是组件里自己 fetch：轮询循环已经在管理「谁持有当前目标」，让按钮
   * 自己写另一份状态会出现「按钮说已暂停、轮询又把它读回 active」的抖动。写成功后
   * 同一次调用里把快照换成服务端返回的值，接着按新 status 决定是否继续轮询。
   */
  setStatus(status: "active" | "paused"): Promise<{ ok: boolean; error?: string }>;
}

export function useGoalState(sessionId: string | null, refreshKey: number = 0): UseGoalStateResult {
  const visit = useMemo(() => ({ sessionId }), [sessionId]);
  const readGeneration = useMemo(() => ({ visit, refreshKey }), [visit, refreshKey]);
  const currentVisit = useRef(visit);
  currentVisit.current = visit;
  const currentRead = useRef(readGeneration);
  currentRead.current = readGeneration;
  const [result, setResult] = useState<{ visit: typeof visit; goal: GoalState | null; error: string | null } | null>(null);
  const goal = result?.visit === visit ? result.goal : null;
  const error = result?.visit === visit ? result.error : null;
  const [mutationError, setMutationError] = useState<{ visit: typeof visit; message: string } | null>(null);
  const [pendingSessions, setPendingSessions] = useState<ReadonlySet<string>>(() => new Set(pendingGoalWrites));
  const [tick, setTick] = useState(0);
  const readEpoch = useRef(0);
  useEffect(() => {
    const notify = (changedSession: string) => {
      // Invalidate a read synchronously, even if React batches the pending
      // lock's entry and exit into one render for a very fast write.
      if (currentVisit.current.sessionId === changedSession) {
        readEpoch.current++;
        if (!pendingGoalWrites.has(changedSession)) setTick(value => value + 1);
      }
      setPendingSessions(new Set(pendingGoalWrites));
    };
    pendingGoalListeners.add(notify);
    setPendingSessions(new Set(pendingGoalWrites));
    return () => { pendingGoalListeners.delete(notify); };
  }, []);
  const statusPending = Boolean(sessionId && pendingSessions.has(sessionId));

  useEffect(() => {
    if (!sessionId || statusPending) return;

    let stopped = false;
    let loading = false;
    let request: AbortController | null = null;
    const epoch = readEpoch.current;
    const active = () => !stopped && currentRead.current === readGeneration && readEpoch.current === epoch && !pendingGoalWrites.has(sessionId);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const url = `/api/goals/${encodeURIComponent(sessionId)}`;
    const doc = typeof document === "undefined" ? null : document;

    const schedule = (delay: number): void => {
      if (!active()) return;
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => { void load(); }, delay);
    };

    async function load(): Promise<void> {
      if (!active() || loading) return;
      if (doc && doc.visibilityState !== "visible") return; // 不可见：暂停
      loading = true;
      const controller = new AbortController();
      request = controller;
      const failure = (message: string) => setResult(previous => ({ visit, goal: previous?.visit === visit ? previous.goal : null, error: message }));
      try {
        const response = await fetch(url, { cache: "no-store", signal: controller.signal });
        if (!active()) return;
        if (!response.ok) {
          failure(`HTTP ${response.status}`);
          schedule(GOAL_POLL_MS);
          return;
        }
        const data = (await response.json()) as { goal: GoalState | null };
        if (!active()) return;
        if (data.goal !== null && (!data.goal || data.goal.sessionId !== sessionId)) throw new Error("Invalid goal receipt");
        setResult({ visit, goal: data.goal, error: null });
        // 仅 active 继续 2s 轮询；paused / completed / cleared / 无目标都停止（保留快照）。
        if (data.goal?.status === "active") schedule(GOAL_POLL_MS);
      } catch (err) {
        if (!active()) return;
        failure(err instanceof Error ? err.message : String(err));
        schedule(GOAL_POLL_MS);
      } finally {
        loading = false;
        if (request === controller) request = null;
      }
    }

    const onVisibilityChange = (): void => {
      if (doc && doc.visibilityState === "visible") schedule(0);
    };

    doc?.addEventListener("visibilitychange", onVisibilityChange);
    void load();
    return () => {
      stopped = true;
      request?.abort();
      if (timer !== undefined) clearTimeout(timer);
      doc?.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [sessionId, visit, readGeneration, statusPending, tick]);

  const refresh = useCallback(() => setTick((value) => value + 1), []);

  const setStatus = useCallback(async (status: "active" | "paused") => {
    if (!sessionId || currentVisit.current !== visit || pendingGoalWrites.has(sessionId) || !goal || error || goal.status === status || (goal.status !== "active" && goal.status !== "paused")) {
      return { ok: false as const, error: "Goal is not ready for this action" };
    }
    pendingGoalWrites.add(sessionId);
    notifyPendingGoalWrites(sessionId);
    setMutationError(null);
    try {
      const response = await fetch(`/api/goals/${encodeURIComponent(sessionId)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status }),
      });
      const data = (await response.json().catch(() => ({}))) as { goal?: GoalState | null; error?: string };
      if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`);
      if (!data.goal || data.goal.sessionId !== sessionId || data.goal.status !== status || !Number.isFinite(data.goal.updatedAt)) throw new Error("Invalid goal receipt");
      // A receipt from an old visit is not the view of the current session—even
      // if the user has since reopened the same session. Re-read on return.
      if (currentVisit.current === visit) setResult({ visit, goal: data.goal, error: null });
      return { ok: true as const };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (currentVisit.current === visit) {
        setMutationError({ visit, message });
        setResult(previous => previous?.visit === visit ? { ...previous, error: message } : previous);
      }
      return { ok: false as const, error: message };
    } finally {
      pendingGoalWrites.delete(sessionId);
      notifyPendingGoalWrites(sessionId);
    }
  }, [sessionId, visit, goal, error]);

  return { goal, error, refresh, setStatus, statusPending, statusError: mutationError?.visit === visit ? mutationError.message : null };
}
