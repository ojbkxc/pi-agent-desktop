"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { formatRelativeTime } from "@/lib/i18n/format";
import { isTerminalJobStatus, type BackgroundJob, type BackgroundJobStatus } from "@/lib/background-jobs/types";
import { createTasksPoller } from "./tasks-helpers";

// A running command's status changes faster than its 3s list did; a finished one
// stops polling until the next focus/visibility refresh.
const REFRESH_MS = 3000;

/**
 * Status → i18n key. A static map (not `t(\`…${status}\`)`) so the keys are read
 * as literals by lib/i18n/usage.test.mjs, and so registry.test.mjs sees them in
 * all three locales.
 */
export const BACKGROUND_JOB_STATUS_KEY: Record<BackgroundJobStatus, string> = {
  running: "tasks.background.status.running",
  completed: "tasks.background.status.completed",
  failed: "tasks.background.status.failed",
  stopped: "tasks.background.status.stopped",
  timedout: "tasks.background.status.timedout",
  interrupted: "tasks.background.status.interrupted",
};

/** One-line command preview: collapsed whitespace, truncated for the row. */
export function backgroundCommandPreview(command: string, limit = 120): string {
  const flat = command.replace(/\s+/g, " ").trim();
  if (flat.length <= limit) return flat;
  return `${flat.slice(0, Math.max(0, limit - 1))}…`;
}

/** Dot tone: running is live, failed/timed-out are errors, everything else is done. */
export function backgroundStatusTone(status: BackgroundJobStatus): "running" | "failed" | "done" {
  if (status === "running") return "running";
  if (status === "failed" || status === "timedout") return "failed";
  return "done";
}

type StopState = "pending" | "unknown";

// Exact, immutable job custody. A display label or a reused id alone is not
// evidence that a previous stop applies to the row now on screen.
export function backgroundJobKey(job: BackgroundJob): string {
  return JSON.stringify([job.id, job.sessionId, job.toolCallId, job.startedAt]);
}

export function isBackgroundJobProjection(value: unknown): value is BackgroundJob {
  if (!value || typeof value !== "object") return false;
  const job = value as Partial<BackgroundJob>;
  return job.version === 1 && [job.id, job.sessionId, job.toolCallId, job.startedAt].every(value => typeof value === "string" && value.length > 0)
    && typeof job.startedAt === "string" && Number.isFinite(Date.parse(job.startedAt))
    && typeof job.command === "string" && typeof job.label === "string"
    && typeof job.status === "string" && Object.hasOwn(BACKGROUND_JOB_STATUS_KEY, job.status)
    && (job.launchUnconfirmed === undefined || job.launchUnconfirmed === true)
    && (job.launchUnconfirmed === true || job.status === "running" || (typeof job.finishedAt === "string" && Number.isFinite(Date.parse(job.finishedAt))));
}

export function confirmedStopReceipt(value: unknown, job: BackgroundJob): BackgroundJob | null {
  if (!value || typeof value !== "object") return null;
  const receipt = (value as { job?: unknown }).job;
  return isBackgroundJobProjection(receipt) && backgroundJobKey(receipt) === backgroundJobKey(job)
    && receipt.launchUnconfirmed !== true && isTerminalJobStatus(receipt.status) ? receipt : null;
}

// An uncertain stop remains read-only across Tasks remounts and tab reloads.
// Only the opaque identity and a marker are retained, never commands/logs.
// A definitive terminal receipt for that exact job clears the marker. In the
// same browser runtime the lock also covers storage-unavailable contexts.
const stopLedger = new Map<string, StopState>();
const storageKey = (key: string) => `pixh-background-stop:${key}`;
function stopState(key: string): StopState | undefined {
  const state = stopLedger.get(key);
  if (state) return state;
  try { if (sessionStorage.getItem(storageKey(key)) === "1") return "unknown"; } catch { /* storage unavailable */ }
  return undefined;
}
function recordStop(key: string, state?: StopState) {
  if (state) stopLedger.set(key, state);
  else stopLedger.delete(key);
  try {
    if (state) sessionStorage.setItem(storageKey(key), "1");
    else sessionStorage.removeItem(storageKey(key));
  } catch { /* in-memory lock remains */ }
}

interface ListProps {
  jobs: BackgroundJob[];
  stopStates?: ReadonlyMap<string, StopState>;
  stale?: boolean;
  missingKeys?: ReadonlySet<string>;
  onStop: (job: BackgroundJob) => void;
  onRecheck?: () => void;
}

function BackgroundJobRow({ job, state, stale, missing, onStop, onRecheck }: {
  job: BackgroundJob;
  state?: StopState;
  stale: boolean;
  missing: boolean;
  onStop: (job: BackgroundJob) => void;
  onRecheck?: () => void;
}) {
  const { t, locale } = useI18n();
  const launchUnknown = job.launchUnconfirmed === true;
  const terminal = !launchUnknown && isTerminalJobStatus(job.status);
  const stopUnknown = !terminal && state === "unknown";
  const pending = !terminal && state === "pending";
  const unknown = launchUnknown || stopUnknown || pending || stale || missing;
  const tone = unknown ? "attention" : backgroundStatusTone(job.status);
  const started = formatRelativeTime(new Date(job.startedAt), locale);
  const label = launchUnknown ? t("tasks.background.status.launchUnconfirmed")
    : stopUnknown ? t("tasks.background.status.stopUnconfirmed")
    : pending ? t("tasks.background.stopping") : t(BACKGROUND_JOB_STATUS_KEY[job.status]);
  const exit = !unknown && terminal && typeof job.exitCode === "number" ? ` · ${t("tasks.background.exit", { code: job.exitCode })}` : "";
  const canStop = !unknown && job.status === "running";
  const check = unknown && !pending && Boolean(onRecheck);
  const hasAction = canStop || pending || check;
  const row = useRef<HTMLLIElement>(null);
  const actionWasFocused = useRef(false);
  useLayoutEffect(() => {
    // A confirmed terminal receipt removes the Stop button. Restore focus to
    // this exact row only when the removed button actually had focus.
    if (!hasAction && actionWasFocused.current && document.activeElement === document.body) {
      row.current?.focus();
      actionWasFocused.current = false;
    }
  }, [hasAction]);
  return (
    <li ref={row} tabIndex={-1} data-background-job-id={job.id}>
      <div className="scheduled-card tasks-card tasks-background-card">
        <span className={`scheduled-status-dot tasks-dot--${tone}`} aria-hidden="true" />
        <span className="scheduled-card-main tasks-background-main">
          <span className="scheduled-card-name tasks-background-command" title={job.command}>
            {job.label ? `${job.label} — ${backgroundCommandPreview(job.command)}` : backgroundCommandPreview(job.command)}
          </span>
          <span className={`scheduled-hint tasks-status tasks-status--${tone}`} data-background-job-status>
            {label} · {started}{exit}
          </span>
          {(stale || missing) && <span className="scheduled-hint" data-background-job-stale>{t("tasks.background.lastKnown")}</span>}
          {(launchUnknown || stopUnknown) && <span className="tasks-background-unknown" role="status">
            {t("tasks.background.unknownHelp")} <code>{job.id}</code>
          </span>}
        </span>
        {hasAction && (
          <button type="button" className={`tasks-action ${check ? "tasks-background-recheck" : "tasks-background-stop"}`}
            aria-disabled={pending || undefined} aria-busy={pending || undefined}
            onFocus={() => { actionWasFocused.current = true; }}
            onBlur={(event) => { if (event.relatedTarget) actionWasFocused.current = false; }}
            onClick={() => { if (canStop) onStop(job); else if (check) onRecheck?.(); }}>
            {pending ? t("tasks.background.stopping") : check ? t("tasks.background.recheck") : t("tasks.background.stop")}
          </button>
        )}
      </div>
    </li>
  );
}

/** Presentational list: real server status, explicit uncertainty, no generic retry. */
export function BackgroundJobsList({ jobs, stopStates, stale = false, missingKeys, onStop, onRecheck }: ListProps) {
  const { t } = useI18n();
  return (
    <section className="tasks-section" aria-labelledby="tasks-background">
      <h3 id="tasks-background" className="tasks-section-title">
        {t("tasks.background.title")}<span className="tasks-section-count">{jobs.length}</span>
      </h3>
      <ul className="scheduled-list">
        {jobs.map(job => <BackgroundJobRow key={backgroundJobKey(job)} job={job} state={stopStates?.get(backgroundJobKey(job))}
          stale={stale} missing={Boolean(missingKeys?.has(backgroundJobKey(job)))} onStop={onStop} onRecheck={onRecheck} />)}
      </ul>
    </section>
  );
}

export function BackgroundJobsSection() {
  const { t } = useI18n();
  const [jobs, setJobs] = useState<BackgroundJob[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [stopStates, setStopStates] = useState<ReadonlyMap<string, StopState>>(new Map());
  const [missingKeys, setMissingKeys] = useState<ReadonlySet<string>>(new Set());
  const latest = useRef<BackgroundJob[]>([]);
  const fresh = useRef(false);
  const requestVersion = useRef(0);
  const mounted = useRef(false);
  const confirmed = useRef(new Set<string>());
  // A cleanup invalidates all reads owned by that mounting, including the
  // most recent one (not only the read that existed at effect setup).
  const invalidateReads = useCallback(() => { requestVersion.current++; }, []);
  const readStates = useCallback(() => {
    const states = new Map<string, StopState>();
    for (const job of latest.current) {
      const key = backgroundJobKey(job);
      if (!job.launchUnconfirmed && isTerminalJobStatus(job.status)) {
        if (stopState(key)) confirmed.current.add(key);
        recordStop(key);
      }
      const state = stopState(key);
      if (state) states.set(key, state);
    }
    setStopStates(states);
  }, []);

  const load = useCallback(async () => {
    const version = ++requestVersion.current;
    try {
      const response = await fetch("/api/background-jobs", { cache: "no-store" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = (await response.json()) as { jobs?: unknown };
      if (!Array.isArray(data.jobs) || !data.jobs.every(isBackgroundJobProjection) || new Set(data.jobs.map(job => job.id)).size !== data.jobs.length) throw new Error("Invalid background jobs snapshot");
      const list: BackgroundJob[] = data.jobs;
      if (!mounted.current || version !== requestVersion.current) return { live: latest.current.some(job => job.status === "running") };
      // A previously verified terminal receipt must not be regressed to an
      // inconsistent running record under the same immutable identity.
      if (list.some(job => confirmed.current.has(backgroundJobKey(job)) && (job.launchUnconfirmed || !isTerminalJobStatus(job.status)))) throw new Error("Contradictory background job receipt");
      const knownById = new Map(latest.current.map(job => [job.id, backgroundJobKey(job)]));
      if (list.some(job => knownById.has(job.id) && knownById.get(job.id) !== backgroundJobKey(job))) throw new Error("Background job identity changed");
      const keys = new Set(list.map(backgroundJobKey));
      const retained = latest.current.filter(job => !keys.has(backgroundJobKey(job)) && (job.launchUnconfirmed || stopState(backgroundJobKey(job))));
      // Retain unresolved evidence even if a list response omits it. An omitted
      // record is not a terminal receipt; no synthetic status or Stop action.
      latest.current = [...list, ...retained];
      setMissingKeys(new Set(retained.map(backgroundJobKey)));
      fresh.current = true;
      setJobs(latest.current);
      setFailed(false);
      readStates();
      return { live: latest.current.some(job => job.status === "running" || job.launchUnconfirmed) };
    } catch (error) {
      if (mounted.current && version === requestVersion.current) { fresh.current = false; setFailed(true); }
      throw error;
    }
  }, [readStates]);

  useEffect(() => {
    mounted.current = true;
    const poller = createTasksPoller({
      intervalMs: REFRESH_MS,
      isVisible: () => document.visibilityState === "visible",
      setTimer: (fn, ms) => setTimeout(fn, ms),
      clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
      load,
    });
    const refresh = () => void poller.onVisibilityChange();
    void poller.start();
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      mounted.current = false;
      invalidateReads();
      poller.stop();
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [load, invalidateReads]);

  const recheck = () => { void load().catch(() => {}); };
  const stopJob = async (requested: BackgroundJob) => {
    const id = requested.id;
    const job = latest.current.find(candidate => backgroundJobKey(candidate) === backgroundJobKey(requested));
    if (!fresh.current || !job || job.status !== "running" || job.launchUnconfirmed) return;
    const key = backgroundJobKey(job);
    if (stopState(key)) return;
    recordStop(key, "pending");
    readStates();
    // Prevent a GET that began before the stop from replacing newer evidence.
    requestVersion.current++;
    try {
      const response = await fetch(`/api/background-jobs?id=${encodeURIComponent(id)}`, { method: "POST" });
      const receipt = response.ok ? confirmedStopReceipt(await response.json(), job) : null;
      // A 409 is not a terminal receipt: the backend also uses 409 for an
      // unknown outcome. Network/format errors are likewise not success.
      if (!receipt) throw new Error("Unconfirmed stop receipt");
      if (mounted.current) {
        recordStop(key);
        invalidateReads();
        confirmed.current.add(key);
        latest.current = latest.current.map(candidate => backgroundJobKey(candidate) === key ? receipt : candidate);
        setJobs(latest.current);
        readStates();
      } else if (stopState(key)) {
        // Another mounting must verify its own list/readback. Do not unlock
        // it merely because this unmounted caller received an old receipt.
        recordStop(key, "unknown");
      }
    } catch {
      if (stopState(key)) recordStop(key, "unknown");
      if (mounted.current) readStates();
    } finally {
      if (mounted.current) recheck();
    }
  };

  if ((jobs === null || jobs.length === 0) && !failed) return null;
  return (
    <div className="tasks-background">
      {failed && <p className="scheduled-error" role="alert">{t("tasks.background.loadFailed")}</p>}
      {jobs && jobs.length > 0 && <BackgroundJobsList jobs={jobs} stopStates={stopStates} stale={failed} missingKeys={missingKeys}
        onStop={(job) => void stopJob(job)} onRecheck={recheck} />}
    </div>
  );
}
