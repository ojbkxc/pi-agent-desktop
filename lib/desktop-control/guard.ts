// Adapted from Opensky's app/controls/guard.js and app/controls/cost.js
// (MIT License, Copyright (c) 2026 Saad Kamal and Opensky contributors).
// See ./NOTICE.md for attribution and the list of changes.
//
// Pure review-risk predicates:
// - guard.js: needsReview / safeKey / mutates / signature / repeats
// - cost.js:  cost / named / needsHand
//
// A model cannot lower its own approval level: the `effect` field may add a
// question but local facts (control name, focused app, pressed key) win.

/** Local facts plus the model's declared effect; unknown targets cost "unknown". */
export const effects = ["none", "pay", "delete", "run", "send", "move", "agree"] as const;
export type Effect = (typeof effects)[number];

export type NamedCost = "pay" | "delete" | "send" | "move" | "agree";
export type CostKind = NamedCost | "run" | "record" | "unknown";

export interface RiskStep {
  action: string;
  text?: string;
  effect?: string;
  x?: number;
  y?: number;
  dy?: number;
}

export interface ControlItem {
  name?: string | null;
  role?: string | null;
  x?: number;
  y?: number;
}

export interface FrontApp {
  id: string;
  name?: string | null;
}

export interface CostContext {
  item?: ControlItem | null;
  app?: FrontApp | null;
  platform?: string;
}

export interface StepTarget {
  window?: string;
  control?: { id?: string } | null;
}

export interface SignedItem {
  target?: StepTarget | null;
}

export type Signature = string | { action: string; x: number; y: number };

// A model cannot grant itself permission with a "confirmed" flag or a reply.
// Unknown targets get the same review as explicitly sensitive ones.
export const safeKey =
  /^(?:tab|shift\+tab|escape|left|right|up|down|home|end|pageup|pagedown|primary\+[lfta=\-1-9]|ctrl\+(?:shift\+)?tab)$/i;

export function needsReview(step: { action: string; text?: string }, _item?: ControlItem | null): boolean {
  // A control's name comes from the active app and cannot establish intent.
  if (step.action.includes("click")) return true;
  if (step.action === "press") return !safeKey.test(step.text ?? "");
  return ["record", "copy_region", "type"].includes(step.action);
}

export function mutates(step: { action: string }): boolean {
  return (
    step.action.includes("click") ||
    ["type", "press", "scroll", "open"].includes(step.action)
  );
}

export function signature(
  { action, x, y, dy, text }: RiskStep,
  item?: SignedItem | null,
): Signature {
  if (action.includes("click")) {
    if (!item) {
      return Number.isFinite(x) && Number.isFinite(y)
        ? { action, x: x as number, y: y as number }
        : JSON.stringify([action]);
    }
    return JSON.stringify([action, item.target?.window, item.target?.control?.id]);
  }
  if (action === "scroll") return JSON.stringify([action, dy]);
  return JSON.stringify([action, text]);
}

export function repeats(attempt: unknown, retry: unknown): boolean {
  if (!retry || typeof retry !== "object" || typeof attempt !== "object")
    return attempt === retry;
  const a = attempt as Partial<{ action: string; x: number; y: number }>;
  const r = retry as Partial<{ action: string; x: number; y: number }>;
  return (
    a.action === r.action &&
    Math.abs((a.x as number) - (r.x as number)) < 5 &&
    Math.abs((a.y as number) - (r.y as number)) < 5
  );
}

// ---------------------------------------------------------------------------
// Cost classification (from app/controls/cost.js)
// ---------------------------------------------------------------------------

// Decides whether a mistake would cost something. Local facts come first: the
// control's own name, the app in front and the key. A model can say that a step
// pays, sends or deletes, and that only ever adds a question. It can't remove one.
const declared = ["pay", "delete", "run", "send", "move", "agree"];
// The first match wins, so the most expensive reading is the one we ask about.
const order: CostKind[] = ["pay", "delete", "run", "send", "record", "move", "agree"];

// Words on buttons. Latin words need a boundary, so “Bookmarks” isn’t “Book”.
// Scripts without spaces match anywhere in the name.
const latin: Record<NamedCost, string[]> = {
  pay: [
    "pay(?:ment)?",
    "buy",
    "purchase",
    "check ?out",
    "subscribe",
    "donate",
    "transfer",
    "withdraw",
    "bid",
    "book(?: (?:now|it|this|room|flight|ticket|table).*)?",
    "reserve",
    "order(?: now)?$",
    "(?:place|complete|submit|confirm) (?:your |my |the )?(?:order|booking|payment|purchase)",
    "pagar",
    "comprar",
    "payer",
    "acheter",
    "commander",
    "bezahlen",
    "kaufen",
    "kostenpflichtig",
    "paga",
    "acquista",
    "betalen",
    "kopen",
    "оплатить",
    "купить",
    "zapłać",
    "kup",
  ],
  delete: [
    "delete",
    "remove",
    "erase",
    "trash",
    "discard",
    "uninstall",
    "wipe",
    "destroy",
    "don[’']?t save",
    "clear (?:all|history|data)",
    "empty (?:trash|bin|recycle bin)",
    "(?:close|deactivate) account",
    "reset (?:all|everything|settings|device|this pc)",
    "format (?:disk|drive|card)",
    "eliminar",
    "borrar",
    "supprimer",
    "effacer",
    "löschen",
    "entfernen",
    "excluir",
    "apagar",
    "elimina",
    "verwijderen",
    "удалить",
    "usuń",
  ],
  send: [
    "send",
    "post",
    "publish",
    "share",
    "submit",
    "tweet",
    "invite",
    "enviar",
    "publicar",
    "compartir",
    "compartilhar",
    "envoyer",
    "publier",
    "partager",
    "senden",
    "veröffentlichen",
    "teilen",
    "invia",
    "pubblica",
    "condividi",
    "verzenden",
    "delen",
    "отправить",
    "опубликовать",
    "wyślij",
  ],
  move: ["move", "rename", "new folder with selection", "replace"],
  agree: [
    "allow",
    "authori[sz]e",
    "approve",
    "grant",
    "install",
    "sign(?: (?:now|here|document))?$",
    "deploy",
    "merge",
    "i agree",
  ],
};

const unspaced: Record<NamedCost, RegExp> = {
  pay: /支付|付款|购买|購買|下单|下單|订购|訂購|結帳|结账|結賬|購入|注文|支払|予約する|결제|구매|주문|지불|ادفع|شراء|دفع|भुगतान|खरीद/u,
  delete:
    /删除|刪除|移除|清空|卸载|解除安裝|削除|消去|ゴミ箱|삭제|제거|비우기|حذف|हटाएं|मिटाएं/u,
  send: /发送|發送|傳送|发布|發佈|發布|分享|提交|送信|投稿|共有|公開|보내기|전송|게시|공유|제출|إرسال|نشر|مشاركة|भेजें|साझा/u,
  move: /移动|移動|重命名|重新命名|名前を変更|이동|이름 변경/u,
  agree:
    /授权|授權|允许|允許|批准|安装|安裝|許可|承認|インストール|허용|승인|설치/u,
};

const patterns: Array<[NamedCost, RegExp]> = (
  Object.entries(latin) as Array<[NamedCost, string[]]>
).map(([kind, words]) => [
  kind,
  RegExp("(?<![\\p{L}\\p{N}])(?:" + words.join("|") + ")(?![\\p{L}\\p{N}])", "iu"),
]);

// These look expensive but only open a page or sort a list.
const harmless =
  /^(?:orders|order (?:by|history)|posts$|bookings$|payments?$|shared|move (?:up|down))/i;

export function named(name: string | null | undefined): NamedCost | null {
  if (!name || harmless.test(name)) return null;
  for (const [kind, pattern] of patterns)
    if (pattern.test(name) || unspaced[kind]?.test(name)) return kind;
  return null;
}

// Matched against a Mac bundle ID or a Windows program name.
const terminals =
  /terminal|iterm|warp|ghostty|kitty|alacritty|wezterm|hyper|tabby|rio\b|^(?:cmd|powershell|pwsh|conhost|wsl|bash|putty|mintty|openconsole)(?:\.exe)?$|vscode|^code(?: - insiders)?(?:\.exe)?$|cursor|todesktop|windsurf|vscodium|zed|jetbrains|idea64|pycharm|webstorm/i;
const messengers =
  /mobilesms|whatsapp|telegram|signal|slack|discord|teams|messenger|wechat|xinwechat|line\b|kakao|viber|skype|zoom|lark|feishu|dingtalk/i;
const mail = /apple\.mail|outlook|thunderbird|spark|airmail|olk(?:\.exe)?$/i;
const files = /apple\.finder|^explorer(?:\.exe)?$/i;

const editing =
  /^(?:shift\+)?(?:tab|escape|left|right|up|down|home|end|pageup|pagedown|backspace|[a-z0-9,./=[\]-])$/i;
const commands =
  /^(?:primary|ctrl|alt|shift)(?:\+(?:primary|ctrl|alt|shift))?\+(?:tab|left|right|up|down|home|end|pageup|pagedown|[a-z0-9,./=[\]-])$/i;

// Return and Space press whatever is focused, so they need to know where.
function submits(step: RiskStep, app: FrontApp | null | undefined): CostKind | null {
  if (!app) return "unknown";
  if (terminals.test(app.id)) return "run";
  if (messengers.test(app.id)) return "send";
  return step.effect === "none" ? null : "unknown";
}

function key(
  step: RiskStep,
  app: FrontApp | null | undefined,
  platform: string,
): CostKind | null {
  const chord = (step.text ?? "").toLowerCase();
  if (chord === "enter" || chord === "space") return submits(step, app);
  if (chord === "shift+enter") return null;
  if (/\+enter$/.test(chord)) return "send";
  if (/(?:^|\+)(?:delete|backspace)$/.test(chord)) {
    if (chord === "backspace") return null;
    if (
      chord === "delete" &&
      (platform === "darwin" || (app && !files.test(app.id)))
    )
      return null;
    return "delete";
  }
  if (mail.test(app?.id ?? "") && chord === "primary+shift+d") return "send";
  if (chord === "primary+alt+v") return "move";
  // A pasted line break runs the command in front of it.
  if (
    (!app || terminals.test(app.id)) &&
    /^(?:primary|ctrl)\+(?:shift\+)?v$/.test(chord)
  )
    return app ? "run" : "unknown";
  return editing.test(chord) || commands.test(chord) ? null : "unknown";
}

/** Returns why this step could cost something, or null if it couldn't. */
export function cost(
  step: RiskStep,
  { item, app, platform = process.platform }: CostContext = {},
): CostKind | null {
  const found: Array<CostKind | null> = [];
  const { action } = step;
  if (action === "record") found.push("record");
  if (step.effect && declared.includes(step.effect)) found.push(step.effect as CostKind);
  if (action === "click" || action === "double_click") {
    const kind = named(item?.name);
    if (kind) found.push(kind);
    // Nothing on this computer or in the request says what this click does.
    else if (!item && step.effect !== "none") found.push("unknown");
  }
  if (action === "press") found.push(key(step, app, platform));
  if (action === "type" && /[\r\n]/.test(step.text ?? "")) found.push(submits(step, app));
  return (
    order.find((kind) => found.includes(kind)) ||
    (found.includes("unknown") ? "unknown" : null)
  );
}

// A video playing on this computer could say “Allow”. Money, deletion and
// terminal commands need a hand, and so does a click nobody can name.
export function needsHand(
  step: { action: string },
  kind: CostKind | null | undefined,
  item?: ControlItem | null,
): boolean {
  return (
    (kind != null && ["pay", "delete", "run", "unknown"].includes(kind)) ||
    (step.action.includes("click") && !item)
  );
}
