/**
 * Built-in extension: desktop control tools for the pi coding agent.
 *
 * Registers the desktop surface used by the `pi-desktop-control` built-in:
 *   desktop_screenshot — read-only screen capture (full display or a normalized region)
 *   desktop_click      — left/right single or left double click
 *   desktop_move       — move the pointer
 *   desktop_scroll     — scroll (optionally at a normalized position)
 *   desktop_type       — type text into the focused window
 *   desktop_key        — press a key chord
 *
 * Security model (server-side messages are English, see docs/i18n.md):
 * - Every execution re-reads `readDesktopControlSettings()`. `enabled: false`
 *   rejects every tool before any screen capture, driver creation or prompt.
 * - Input tools ask for confirmation through the existing extension UI pipe
 *   (`ctx.ui.confirm`). In `sensitive` mode clicks, typed text, non-safe keys
 *   and any step flagged by the core guard/cost checks need confirmation;
 *   `move`/`scroll` run directly. In `all` mode every input step needs
 *   confirmation. Model parameters can never approve themselves.
 * - Approval is fail-closed: no UI (`hasUI === false` or no confirm), a
 *   rejected/aborted prompt, a prompt that throws, or a timeout all stop the
 *   action without touching the input driver. This differs intentionally from
 *   pi-tool-approval's fail-open shell guard.
 * - Only one desktop action batch runs at a time; concurrent calls are
 *   rejected instead of queued. Inputs are never retried automatically.
 * - Validation, review/risk classification, target binding and execution are
 *   the core-engine implementation (`./actions`, `./guard`, `./target`,
 *   `./runner`); screen capture and input come from `./platform`. Typed text
 *   and screenshot data are never logged or written to disk by this module.
 */
import { Type } from "typebox";
import { defineTool, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  MAX_SCROLL,
  type DesktopStep,
  type InputDriver,
  type MouseButton,
  type ClickCount,
  type Region,
  type ScreenDriver,
} from "./actions";
import { cost, needsHand, needsReview } from "./guard";
import {
  createInputDriver as createPlatformInputDriver,
  createScreen as createPlatformScreen,
  fit,
  region as toRegionRect,
} from "./platform";
import { createRunner, supported, type Runner, type RunnerOptions } from "./runner";
import {
  readDesktopControlSettings,
  type DesktopControlApprovalMode,
  type DesktopControlSettings,
} from "./settings";
import { bindTarget, type BindTargetOptions, type RetargetError } from "./target";

export const DESKTOP_CONTROL_EXTENSION_NAME = "pi-desktop-control";

/** Default approval timeout: long enough to walk back to the dialog, bounded so a forgotten prompt stops. */
export const DESKTOP_CONFIRM_TIMEOUT_MS = 10 * 60_000;

/** Title shown on the confirmation card. */
export const DESKTOP_CONFIRM_TITLE = "Confirm desktop action";

export const DESKTOP_DISABLED_MESSAGE =
  "Desktop control is disabled. Turn it on in Settings › General › Desktop control, then try again.";

export const DESKTOP_PENDING_MESSAGE = "Paused · Another desktop action is pending.";

export const DESKTOP_NO_UI_MESSAGE =
  "Desktop control requires user confirmation, but no confirmation UI is available. The action was not executed.";

export const DESKTOP_APPROVAL_REJECTED_MESSAGE =
  "Action cancelled: the user did not approve this desktop action.";

export const DESKTOP_APPROVAL_TIMEOUT_MESSAGE =
  "Action cancelled: approval for the desktop action timed out.";

export const DESKTOP_APPROVAL_FAILED_MESSAGE =
  "Action cancelled: the desktop action could not be confirmed.";

export const DESKTOP_CANCELLED_MESSAGE = "Action cancelled: the request was aborted.";

type ToolContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

interface ToolTextResult {
  content: ToolContent[];
  details: unknown;
  isError?: boolean;
}

interface ConfirmUi {
  confirm?: (
    title: string,
    message: string,
    opts?: { timeout?: number; signal?: AbortSignal },
  ) => Promise<boolean>;
}

/** Minimal context shape used for fail-closed UI checks (tests inject this). */
export interface DesktopApprovalContextLike {
  hasUI?: boolean;
  ui?: ConfirmUi;
}

export interface DesktopControlLock {
  busy: boolean;
}

const DEFAULT_DESKTOP_LOCK: DesktopControlLock = { busy: false };

export const MAX_RETARGET_ATTEMPTS = 5;

export interface DesktopControlExtensionOptions {
  /** Re-read on every tool execution; defaults to `readDesktopControlSettings`. */
  readSettings?: () => DesktopControlSettings;
  /** Lazy screen factory; defaults to the platform adapter. */
  createScreen?: () => ScreenDriver;
  /** Lazy input driver factory; defaults to the platform adapter. */
  createInputDriver?: () => InputDriver;
  /** Platform passed to target/runner/risk checks; defaults to `process.platform`. */
  platform?: string;
  /** Approval timeout in ms; tests shorten it. */
  confirmTimeoutMs?: number;
  /** Shared concurrency lock across sessions; defaults to the process-wide lock. */
  lock?: DesktopControlLock;
  /** Timing overrides forwarded to `bindTarget`/`ready` (tests). */
  bindOptions?: Pick<BindTargetOptions, "patience" | "interval" | "now" | "delay">;
  /** Overrides forwarded to `createRunner` (tests). */
  runnerOptions?: Omit<RunnerOptions, "driver" | "screen" | "platform">;
}

function toolError(text: string): ToolTextResult {
  return { content: [{ type: "text", text }], details: undefined, isError: true };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAbortLike(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (error instanceof Error && error.name === "AbortError") return true;
  return /aborted|cancelled/i.test(errorMessage(error));
}

const percent = (value: number): string => `${(value / 10).toFixed(1)}%`;

const RISK_TEXT: Record<string, string> = {
  pay: "could pay money or place an order",
  delete: "could delete or overwrite data",
  run: "could run a command",
  send: "could send or publish something",
  move: "could move or rename data",
  agree: "could grant permission or agree to something",
  record: "could record the screen",
  unknown: "unknown target or destination",
};

/**
 * Whether one step needs confirmation under the current approval mode.
 *
 * `all`: every input step. `sensitive`: the core review predicate (clicks,
 * typing, non-safe keys) plus anything the cost/guard check raises the hand
 * for (for example a declared effect on move/scroll).
 */
export function stepNeedsApproval(
  step: DesktopStep,
  mode: DesktopControlApprovalMode,
  platform: string = process.platform,
): boolean {
  if (mode === "all") return true;
  if (needsReview(step)) return true;
  return needsHand(step, cost(step, { platform }));
}

function riskDescription(step: DesktopStep, platform: string): string {
  const kind = cost(step, { platform });
  if (kind) return `${kind} — ${RISK_TEXT[kind] ?? "requires attention"}`;
  return needsReview(step) ? "requires review" : "no elevated risk detected";
}

/** One human-readable line describing a step for the confirmation card. */
export function describeStep(step: DesktopStep, platform: string = process.platform): string {
  const position =
    step.x != null && step.y != null
      ? ` at (${step.x}, ${step.y}) = ${percent(step.x)}, ${percent(step.y)}`
      : "";
  const risk = `target risk: ${riskDescription(step, platform)}`;
  switch (step.action) {
    case "move":
      return `- move pointer${position} [${risk}]`;
    case "click":
      return `- left click (1 click)${position} [${risk}]`;
    case "double_click":
      return `- left double-click (2 clicks)${position} [${risk}]`;
    case "right_click":
      return `- right click (1 click)${position} [${risk}]`;
    case "scroll":
      return `- scroll by dy=${step.dy ?? 0}${position} [${risk}]`;
    case "type":
      return `- type text ${JSON.stringify(step.text ?? "")} [${risk}]`;
    case "press":
      return `- press key ${JSON.stringify(step.text ?? "")} [${risk}]`;
  }
}

/** Build the confirmation message; text and chords are JSON-quoted/escaped. */
export function buildApprovalMessage(
  steps: readonly DesktopStep[],
  mode: DesktopControlApprovalMode,
  platform: string = process.platform,
): string {
  const lines = [
    `The agent wants to perform a desktop action on this computer (approval mode: ${mode}).`,
    ...steps.map((step) => describeStep(step, platform)),
  ];
  if (mode === "all") {
    lines.push('Approval mode "all" requires confirmation for every input action.');
  }
  lines.push("Approve only if you expect this action to run on this computer.");
  return lines.join("\n");
}

function describeSuccess(step: DesktopStep): string {
  const position =
    step.x != null && step.y != null
      ? ` at (${step.x}, ${step.y}) (${percent(step.x)}, ${percent(step.y)})`
      : "";
  switch (step.action) {
    case "move":
      return `Pointer moved${position}.`;
    case "click":
      return `Left click sent${position}.`;
    case "double_click":
      return `Left double-click sent${position}.`;
    case "right_click":
      return `Right click sent${position}.`;
    case "scroll":
      return `Scroll sent (dy=${step.dy ?? 0})${position}.`;
    case "type":
      return `Typed ${step.text?.length ?? 0} characters.`;
    case "press":
      return `Key pressed: ${step.text ?? ""}.`;
  }
}

type ApprovalOutcome = { approved: true } | { approved: false; reason: string };

/**
 * Ask the user through the existing extension UI. Fail-closed in every path:
 * no UI, non-true answer, thrown error, timeout and abort all deny the action.
 */
async function approveWithUi(
  ctx: unknown,
  message: string,
  confirmTimeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<ApprovalOutcome> {
  const context = ctx as DesktopApprovalContextLike | undefined;
  const ui = context?.ui;
  if (context?.hasUI === false || !ui || typeof ui.confirm !== "function") {
    return { approved: false, reason: DESKTOP_NO_UI_MESSAGE };
  }
  if (signal?.aborted) return { approved: false, reason: DESKTOP_CANCELLED_MESSAGE };

  const controller = new AbortController();
  let rejectAbort: (() => void) | undefined;
  const onAbort = (): void => {
    controller.abort();
    rejectAbort?.();
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  let confirmPromise: Promise<boolean>;
  try {
    confirmPromise = Promise.resolve(
      ui.confirm(DESKTOP_CONFIRM_TITLE, message, {
        // The host closes its own dialog slightly later; our local timer wins.
        timeout: confirmTimeoutMs + 1000,
        signal: controller.signal,
      }),
    );
    // Guard against late rejections after a timeout or abort wins the race.
    void confirmPromise.catch(() => {});
  } catch {
    signal?.removeEventListener("abort", onAbort);
    return { approved: false, reason: DESKTOP_APPROVAL_FAILED_MESSAGE };
  }

  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const guard = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      reject(new Error("approval-timeout"));
    }, confirmTimeoutMs);
    rejectAbort = () => reject(new Error("approval-aborted"));
    if (signal?.aborted) rejectAbort();
  });

  let confirmed: boolean;
  try {
    confirmed = await Promise.race([confirmPromise, guard]);
  } catch {
    if (timedOut) return { approved: false, reason: DESKTOP_APPROVAL_TIMEOUT_MESSAGE };
    if (signal?.aborted) return { approved: false, reason: DESKTOP_CANCELLED_MESSAGE };
    return { approved: false, reason: DESKTOP_APPROVAL_FAILED_MESSAGE };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    rejectAbort = undefined;
    signal?.removeEventListener("abort", onAbort);
  }
  if (timedOut) return { approved: false, reason: DESKTOP_APPROVAL_TIMEOUT_MESSAGE };
  if (signal?.aborted) return { approved: false, reason: DESKTOP_CANCELLED_MESSAGE };
  if (confirmed !== true) return { approved: false, reason: DESKTOP_APPROVAL_REJECTED_MESSAGE };
  return { approved: true };
}

const REGION_FIELDS = new Set(["x", "y", "w", "h"]);

/** Validate and normalize the optional screenshot region (normalized 0..1000 grid). */
export function validateRegionParam(value: unknown): Region | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) throw Error("Invalid region");
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!REGION_FIELDS.has(key)) throw Error(`Unknown region field: ${key}`);
  }
  for (const key of ["x", "y", "w", "h"]) {
    const v = record[key];
    if (typeof v !== "number" || !Number.isFinite(v)) throw Error("Invalid region");
  }
  const { x, y, w, h } = record as Record<"x" | "y" | "w" | "h", number>;
  if (w <= 0 || h <= 0) throw Error("Invalid region: width and height must be positive");
  if (x < 0 || y < 0 || x + w > 1000 || y + h > 1000) {
    throw Error("Invalid region: must stay within the 0..1000 grid");
  }
  return { x, y, w, h };
}

interface DecodedImage {
  mimeType: string;
  data: string;
  bytes: Buffer;
}

function decodeImageDataUrl(value: unknown): DecodedImage {
  if (typeof value !== "string") throw Error("Screen capture returned no image data.");
  const match = /^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/i.exec(value);
  if (!match) throw Error("Screen capture returned invalid image data.");
  const mimeType = match[1].toLowerCase();
  const data = match[2];
  const bytes = Buffer.from(data, "base64");
  if (!bytes.length) throw Error("Screen capture returned an empty image.");
  return { mimeType, data, bytes };
}

function pngDimensions(bytes: Buffer): { width: number; height: number } | null {
  if (bytes.length < 24) return null;
  if (bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) return null;
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  return width > 0 && height > 0 ? { width, height } : null;
}

function jpegDimensions(bytes: Buffer): { width: number; height: number } | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let i = 2;
  while (i + 1 < bytes.length) {
    if (bytes[i] !== 0xff) {
      i += 1;
      continue;
    }
    let marker = bytes[i + 1];
    while (marker === 0xff && i + 2 < bytes.length) {
      i += 1;
      marker = bytes[i + 1];
    }
    i += 2;
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (i + 1 >= bytes.length) break;
    const length = bytes.readUInt16BE(i);
    if (length < 2) break;
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof) {
      if (i + 7 >= bytes.length) break;
      const height = bytes.readUInt16BE(i + 3);
      const width = bytes.readUInt16BE(i + 5);
      if (width > 0 && height > 0) return { width, height };
      break;
    }
    i += length;
  }
  return null;
}

function imageDimensions(bytes: Buffer): { width: number; height: number } | null {
  return pngDimensions(bytes) ?? jpegDimensions(bytes);
}

type GeometryBounds = { width: number; height: number };

function fallbackDimensions(region: Region | undefined, bounds: GeometryBounds): GeometryBounds {
  if (region) {
    const rect = toRegionRect(region, bounds.width, bounds.height);
    return { width: rect.width, height: rect.height };
  }
  return fit(bounds.width, bounds.height);
}

export function createDesktopControlExtension(
  options: DesktopControlExtensionOptions = {},
): (pi: ExtensionAPI) => void {
  const readSettings = options.readSettings ?? readDesktopControlSettings;
  const makeScreen =
    options.createScreen ?? (() => createPlatformScreen(options.platform ? { platform: options.platform as NodeJS.Platform } : {}));
  const makeDriver =
    options.createInputDriver ??
    (() => createPlatformInputDriver(options.platform ? { platform: options.platform as NodeJS.Platform } : {}));
  const platform = options.platform ?? process.platform;
  const confirmTimeoutMs = options.confirmTimeoutMs ?? DESKTOP_CONFIRM_TIMEOUT_MS;
  const lock = options.lock ?? DEFAULT_DESKTOP_LOCK;

  return (pi: ExtensionAPI) => {
    let screenInstance: ScreenDriver | undefined;
    let driverInstance: InputDriver | undefined;
    let runnerInstance: Runner | undefined;

    const readEffectiveSettings = (): DesktopControlSettings => {
      try {
        const stored = readSettings();
        return {
          enabled: stored?.enabled === true,
          approvalMode: stored?.approvalMode === "all" ? "all" : "sensitive",
        };
      } catch {
        // Unreadable settings fail closed: desktop control stays off.
        return { enabled: false, approvalMode: "sensitive" };
      }
    };

    const getScreen = (): ScreenDriver => {
      screenInstance ??= makeScreen();
      return screenInstance;
    };

    const getDriver = (): InputDriver => {
      driverInstance ??= makeDriver();
      return driverInstance;
    };

    const getRunner = (): Runner => {
      if (!runnerInstance) {
        runnerInstance = createRunner({
          driver: getDriver(),
          screen: getScreen(),
          platform,
          ...(options.runnerOptions ?? {}),
        });
      }
      return runnerInstance;
    };

    async function runScreenshot(
      params: { region?: unknown },
      signal: AbortSignal | undefined,
    ): Promise<ToolTextResult> {
      const settings = readEffectiveSettings();
      if (!settings.enabled) return toolError(DESKTOP_DISABLED_MESSAGE);
      if (signal?.aborted) return toolError(DESKTOP_CANCELLED_MESSAGE);
      if (lock.busy) return toolError(DESKTOP_PENDING_MESSAGE);
      lock.busy = true;
      try {
        const region = validateRegionParam(params.region);
        const screen = getScreen();
        let raw: string | undefined;
        if (region) {
          if (typeof screen.crop !== "function") throw Error("Screen driver cannot capture regions.");
          raw = await screen.crop(region, signal);
        } else {
          if (typeof screen.frame !== "function") throw Error("Screen driver cannot capture frames.");
          raw = await screen.frame(signal);
        }
        if (signal?.aborted) return toolError(DESKTOP_CANCELLED_MESSAGE);
        const decoded = decodeImageDataUrl(raw);
        let dimensions = imageDimensions(decoded.bytes);
        if (!dimensions) {
          const bounds = await screen.bounds();
          dimensions = fallbackDimensions(region, bounds);
        }
        const label = region
          ? `Screenshot of the region (${region.x}, ${region.y}, ${region.w}×${region.h} on the 0..1000 grid)`
          : "Screenshot of the primary display";
        return {
          content: [
            { type: "image", data: decoded.data, mimeType: decoded.mimeType },
            {
              type: "text",
              text: `${label}: ${dimensions.width}×${dimensions.height} px (${decoded.mimeType}). Positions for desktop_move/desktop_click/desktop_scroll/desktop_type use a 0..1000 grid over the primary display.`,
            },
          ],
          details: {
            kind: "pi-web-desktop-screenshot",
            width: dimensions.width,
            height: dimensions.height,
            mimeType: decoded.mimeType,
            region: region ?? null,
          },
        };
      } catch (error) {
        if (isAbortLike(error, signal)) return toolError(DESKTOP_CANCELLED_MESSAGE);
        return toolError(errorMessage(error));
      } finally {
        lock.busy = false;
      }
    }

    async function runInput(
      rawStep: DesktopStep,
      ctx: ExtensionContext,
      signal: AbortSignal | undefined,
    ): Promise<ToolTextResult> {
      const initialSettings = readEffectiveSettings();
      if (!initialSettings.enabled) return toolError(DESKTOP_DISABLED_MESSAGE);
      if (signal?.aborted) return toolError(DESKTOP_CANCELLED_MESSAGE);
      if (lock.busy) return toolError(DESKTOP_PENDING_MESSAGE);
      lock.busy = true;
      try {
        // Whole-batch validation before any target capture/prompt/input.
        let rest = supported([rawStep]);
        let retargetAttempts = 0;
        for (;;) {
          if (signal?.aborted) return toolError(DESKTOP_CANCELLED_MESSAGE);
          const settings = readEffectiveSettings();
          if (!settings.enabled) return toolError(DESKTOP_DISABLED_MESSAGE);
          const screen = getScreen();
          const review = rest.some((step) => stepNeedsApproval(step, settings.approvalMode, platform));
          const target = await bindTarget(rest, screen, {
            ...(options.bindOptions ?? {}),
            signal,
            review,
          });
          if (review) {
            const message = buildApprovalMessage(target.steps, settings.approvalMode, platform);
            const approval = await approveWithUi(ctx, message, confirmTimeoutMs, signal);
            if (!approval.approved) return toolError(approval.reason);
          }
          if (signal?.aborted) return toolError(DESKTOP_CANCELLED_MESSAGE);
          const latest = readEffectiveSettings();
          if (!latest.enabled) return toolError(DESKTOP_DISABLED_MESSAGE);
          if (!review && latest.approvalMode === "all") {
            continue;
          }
          try {
            // Only wait for focus/occlusion restoration after an approval prompt
            // actually took focus; unreviewed safe keys never left the target.
            if (review) await target.ready(options.bindOptions);
            // The input driver is only created once the action is approved.
            await getRunner().act(target.steps, {
              signal,
              verify: target.verify,
              bounds: target.bounds,
            });
            return { content: [{ type: "text", text: target.steps.map(describeSuccess).join("\n") }], details: undefined };
          } catch (error) {
            const retarget = (error as RetargetError | null | undefined)?.retarget;
            if (retarget && !signal?.aborted) {
              const index = target.steps.indexOf(retarget);
              if (index >= 0) {
                retargetAttempts += 1;
                if (retargetAttempts > MAX_RETARGET_ATTEMPTS) {
                  return toolError("Paused · The target kept changing. Stop and check the screen before trying again.");
                }
                // Re-bind and re-approve only the remaining steps; never replay completed clicks.
                rest = target.steps.slice(index);
                continue;
              }
            }
            throw error;
          }
        }
      } catch (error) {
        if (isAbortLike(error, signal)) return toolError(DESKTOP_CANCELLED_MESSAGE);
        return toolError(errorMessage(error));
      } finally {
        lock.busy = false;
      }
    }

    const positionX = Type.Number({
      description: "Horizontal position on the normalized 0..1000 grid of the primary display (0 = left edge).",
    });
    const positionY = Type.Number({
      description: "Vertical position on the normalized 0..1000 grid of the primary display (0 = top edge).",
    });
    const regionSchema = Type.Object({
      x: Type.Number({ description: "Left edge on the normalized 0..1000 grid." }),
      y: Type.Number({ description: "Top edge on the normalized 0..1000 grid." }),
      w: Type.Number({ description: "Region width on the normalized 0..1000 grid (positive; x + w <= 1000)." }),
      h: Type.Number({ description: "Region height on the normalized 0..1000 grid (positive; y + h <= 1000)." }),
    });

    pi.registerTool(defineTool({
      name: "desktop_screenshot",
      label: "Desktop screenshot",
      description:
        "Capture the primary display (or a normalized region) as an image to see what is currently on screen. Coordinates are a 0..1000 grid. Read-only: does not move the pointer or type, but requires desktop control to be enabled in Settings.",
      promptSnippet: "Screenshot the desktop (optional region on a 0..1000 grid)",
      executionMode: "sequential",
      parameters: Type.Object({
        region: Type.Optional(regionSchema),
      }),
      async execute(_toolCallId, params, signal) {
        return runScreenshot({ region: (params as { region?: unknown }).region }, signal);
      },
    }));

    pi.registerTool(defineTool({
      name: "desktop_click",
      label: "Desktop click",
      description:
        "Click at a normalized position (0..1000) on the primary display. Left or right button, 1 or 2 clicks. Requires desktop control to be enabled; depending on the approval setting the user may be asked to confirm before the click is sent.",
      promptSnippet: "Click the desktop at normalized x,y (0..1000)",
      executionMode: "sequential",
      parameters: Type.Object({
        x: positionX,
        y: positionY,
        button: Type.Optional(Type.Union([Type.Literal("left"), Type.Literal("right")], {
          description: "Mouse button: left (default) or right.",
        })),
        count: Type.Optional(Type.Union([Type.Literal(1), Type.Literal(2)], {
          description: "Number of clicks: 1 (default) or 2 (left button only).",
        })),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        try {
          const p = params as { x?: unknown; y?: unknown; button?: unknown; count?: unknown };
          const button: MouseButton = p.button === undefined ? "left" : (p.button as MouseButton);
          if (button !== "left" && button !== "right") throw Error("Invalid button");
          const count: ClickCount = p.count === undefined ? 1 : (p.count as ClickCount);
          if (count !== 1 && count !== 2) throw Error("Invalid click count");
          if (button === "right" && count === 2) throw Error("Right double-click is not supported.");
          const action =
            button === "right" ? "right_click" : count === 2 ? "double_click" : "click";
          const step: DesktopStep = {
            action,
            ...(Object.hasOwn(p, "x") ? { x: p.x as number } : {}),
            ...(Object.hasOwn(p, "y") ? { y: p.y as number } : {}),
          };
          return runInput(step, ctx, signal);
        } catch (error) {
          return toolError(errorMessage(error));
        }
      },
    }));

    pi.registerTool(defineTool({
      name: "desktop_move",
      label: "Desktop move pointer",
      description:
        "Move the mouse pointer to a normalized position (0..1000) on the primary display. Requires desktop control to be enabled; in the all-actions approval mode the user is asked to confirm.",
      promptSnippet: "Move the desktop pointer to normalized x,y (0..1000)",
      executionMode: "sequential",
      parameters: Type.Object({ x: positionX, y: positionY }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        try {
          const p = params as { x?: unknown; y?: unknown };
          const step: DesktopStep = {
            action: "move",
            ...(Object.hasOwn(p, "x") ? { x: p.x as number } : {}),
            ...(Object.hasOwn(p, "y") ? { y: p.y as number } : {}),
          };
          return runInput(step, ctx, signal);
        } catch (error) {
          return toolError(errorMessage(error));
        }
      },
    }));

    pi.registerTool(defineTool({
      name: "desktop_scroll",
      label: "Desktop scroll",
      description:
        "Scroll the mouse wheel at the current pointer position, or at a normalized x,y (0..1000) if given. Positive dy scrolls down, negative scrolls up. Requires desktop control to be enabled; in the all-actions approval mode the user is asked to confirm.",
      promptSnippet: "Scroll the desktop wheel at the pointer or normalized x,y",
      executionMode: "sequential",
      parameters: Type.Object({
        x: Type.Optional(positionX),
        y: Type.Optional(positionY),
        dy: Type.Number({
          description: `Vertical scroll amount: integer, positive scrolls down, negative scrolls up, magnitude at most ${MAX_SCROLL}.`,
        }),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        try {
          const p = params as { x?: unknown; y?: unknown; dy?: unknown };
          const hasPosition = Object.hasOwn(p, "x") || Object.hasOwn(p, "y");
          const step: DesktopStep = {
            action: "scroll",
            ...(hasPosition ? { x: p.x as number, y: p.y as number } : {}),
            dy: p.dy as number,
          };
          return runInput(step, ctx, signal);
        } catch (error) {
          return toolError(errorMessage(error));
        }
      },
    }));

    pi.registerTool(defineTool({
      name: "desktop_type",
      label: "Desktop type text",
      description:
        "Type text into the currently focused window. Requires desktop control to be enabled; depending on the approval setting the user may be asked to confirm before the text is sent.",
      promptSnippet: "Type text into the focused desktop window",
      executionMode: "sequential",
      parameters: Type.Object({
        text: Type.String({ description: "Text to type. Maximum 5000 characters; control characters other than tab/newline/return are rejected." }),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        try {
          const p = params as { text?: unknown };
          const step: DesktopStep = { action: "type", text: p.text as string };
          return runInput(step, ctx, signal);
        } catch (error) {
          return toolError(errorMessage(error));
        }
      },
    }));

    pi.registerTool(defineTool({
      name: "desktop_key",
      label: "Desktop key chord",
      description:
        "Press a key or key chord in the focused window, such as \"enter\", \"escape\", \"ctrl+c\" or \"primary+shift+t\". Requires desktop control to be enabled; safe navigation keys may run directly while other chords need confirmation depending on the approval setting.",
      promptSnippet: "Press a key chord on the desktop (e.g. enter, ctrl+c)",
      executionMode: "sequential",
      parameters: Type.Object({
        keys: Type.String({ description: "Key chord, e.g. enter, space, escape, ctrl+c, primary+l, alt+tab." }),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        try {
          const p = params as { keys?: unknown };
          const step: DesktopStep = { action: "press", text: p.keys as string };
          return runInput(step, ctx, signal);
        } catch (error) {
          return toolError(errorMessage(error));
        }
      },
    }));
  };
}

export { DESKTOP_CONTROL_EXTENSION_NAME as DESKTOP_CONTROL_BUILTIN_NAME };
