import { PNG } from "pngjs";
import { z } from "zod";
import type { ElementHandle, Page } from "puppeteer-core";

function resizePngBase64(b64: string, maxDim: number): { b64: string; width: number; height: number } {
  const src = PNG.sync.read(Buffer.from(b64, "base64"));
  const longest = Math.max(src.width, src.height);
  if (longest <= maxDim) return { b64, width: src.width, height: src.height };
  const scale = maxDim / longest;
  const dw = Math.max(1, Math.round(src.width * scale));
  const dh = Math.max(1, Math.round(src.height * scale));
  const dst = new PNG({ width: dw, height: dh });
  for (let y = 0; y < dh; y++) {
    const sy = Math.min(src.height - 1, Math.floor(y / scale));
    for (let x = 0; x < dw; x++) {
      const sx = Math.min(src.width - 1, Math.floor(x / scale));
      const si = (sy * src.width + sx) << 2;
      const di = (y * dw + x) << 2;
      dst.data[di] = src.data[si];
      dst.data[di + 1] = src.data[si + 1];
      dst.data[di + 2] = src.data[si + 2];
      dst.data[di + 3] = src.data[si + 3];
    }
  }
  return { b64: PNG.sync.write(dst).toString("base64"), width: dw, height: dh };
}

// Build a ToolResult from raw screenshot bytes: optionally write the
// full-resolution PNG to disk, optionally include the (downscaled) inline image.
function finalizeScreenshot(
  buf: Uint8Array,
  opts: { save_path?: string; return_inline: boolean; max_dim: number },
): { content: { type: "text" | "image"; text?: string; data?: string; mimeType?: string }[] } {
  const content: { type: "text" | "image"; text?: string; data?: string; mimeType?: string }[] = [];
  let saved_bytes: number | null = null;
  if (opts.save_path) {
    mkdirSync(dirname(opts.save_path), { recursive: true });
    writeFileSync(opts.save_path, buf);
    saved_bytes = buf.length;
  }
  if (opts.return_inline) {
    const { b64, width, height } = resizePngBase64(Buffer.from(buf).toString("base64"), opts.max_dim);
    content.push({ type: "image", data: b64, mimeType: "image/png" });
    // Surface the token cost so agents self-regulate: an inline image is re-read
    // from cache on EVERY subsequent turn, so a big capture compounds over a long
    // session (issue #50). Claude bills images at ~(w*h)/750 tokens.
    const tokens = Math.round((width * height) / 750);
    content.push({
      type: "text",
      text:
        `inline PNG ${width}x${height} ≈ ${tokens} image tokens — persists in context and is re-billed every following turn. ` +
        `To cut cost: use \`outline\` for structure/text; \`selector\`/\`clip\` to grab just the region you need; a smaller \`max_dim\`; ` +
        `or \`return_inline:false\` + \`save_path\` to archive without paying the per-turn image cost.`,
    });
  }
  if (opts.save_path) {
    content.push({ type: "text", text: `wrote ${saved_bytes} bytes to ${opts.save_path}` });
  } else if (!opts.return_inline) {
    // Edge case: no save_path AND return_inline=false. Tell the caller something happened.
    content.push({ type: "text", text: `screenshot taken (${buf.length} bytes); not returned (return_inline=false, no save_path)` });
  }
  return { content };
}

import {
  armNextDialog,
  claimActivePage,
  dialogsSince,
  getActivePage,
  getActivePageIfReady,
  getCdpPort,
  getUnresponsiveTabs,
  health,
  launchChrome,
  listPages,
  withTimeout,
  selectPage,
  selectPageByIndex,
  selectPageByUrlSubstring,
  setActivePage,
  targetIdFor,
  whoamiActiveTab,
} from "./browser.js";
import { listProfiles, openTab, profilesForPages, resolveProfile, type TabProfile } from "./profiles.js";
import { formatOwner, listFreshLocks } from "./tab-lock.js";
import {
  activateExtension,
  evalInBackground,
  extensionStorage,
  getExtensionErrors,
  getExtensionLogs,
  getManifest,
  listExtensions,
  loadUnpacked,
  openExtensionPage,
  reloadExtension,
  setExtensionEnabled,
  summarizeExtension,
  summarizeManifest,
} from "./extensions.js";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileFeedback } from "./feedback.js";
import {
  getRecentCalls,
  isRecording,
  recorderStatus,
  startRecording,
  stopRecording,
} from "./recorder.js";
import {
  findNode,
  findRoute,
  getMap,
  listOrigins,
  removeEdgesManual,
  renderMap,
  setEdgeManual,
  setNodeManual,
} from "./pagemap.js";

export type ToolResult = {
  content: { type: "text" | "image"; text?: string; data?: string; mimeType?: string }[];
  isError?: boolean;
};

const text = (s: string): ToolResult => ({ content: [{ type: "text", text: s }] });
const json = (o: unknown): ToolResult => text(JSON.stringify(o, null, 2));

export type Tool = {
  name: string;
  description: string;
  schema: z.ZodObject<z.ZodRawShape>;
  handler: (args: Record<string, unknown>) => Promise<ToolResult>;
};

async function withPage<T>(fn: (page: Page) => Promise<T>): Promise<T> {
  const page = await getActivePage();
  return fn(page);
}

// Returns toasts captured by the in-page MutationObserver since `since` (ms epoch).
// Waits `waitMs` first so observer mutations from the just-completed action have a chance to fire.
async function toastsSince(page: Page, since: number, waitMs: number): Promise<string[]> {
  if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
  return page.evaluate((cutoff: number) => {
    const w = window as unknown as { __mcp?: { toasts?: { ts: number; text: string }[] } };
    const arr = w.__mcp?.toasts || [];
    return arr.filter((t) => t.ts >= cutoff).map((t) => t.text);
  }, since);
}

function appendToasts(result: ToolResult, toasts: string[]): ToolResult {
  if (!toasts.length) return result;
  const block = `\n\nToasts:\n${toasts.map((t) => `  - ${t}`).join("\n")}`;
  return {
    ...result,
    content: [...result.content, { type: "text", text: block }],
  };
}

function appendDialogs(
  result: ToolResult,
  dialogs: { type: string; message: string; action: string; returned?: string }[],
): ToolResult {
  if (!dialogs.length) return result;
  const lines = dialogs.map((d) => {
    const ret = d.returned !== undefined ? ` → "${d.returned}"` : "";
    return `  - ${d.type}: "${d.message}" [${d.action}]${ret}`;
  });
  const block = `\n\nDialogs (auto-handled):\n${lines.join("\n")}`;
  return {
    ...result,
    content: [...result.content, { type: "text", text: block }],
  };
}

// Shared locator shape for click/fill. First populated wins.
const Locator = {
  ref: z.number().int().optional().describe("Ref number from the most recent outline() call"),
  text: z.string().optional().describe("Exact visible text of the element (button/link/menu item)"),
  label: z.string().optional().describe("The form-field label text (for inputs, comboboxes, switches)"),
  selector: z.string().optional().describe("CSS selector escape hatch"),
  within: z
    .union([z.string(), z.number().int()])
    .optional()
    .describe("Scope a text/label lookup to a container — a CSS selector or an outline ref. Disambiguates duplicate matches (e.g. the Cancel inside a dialog vs. the page header)."),
};

type LocatorArgs = {
  ref?: number;
  text?: string;
  label?: string;
  selector?: string;
  within?: string | number;
};

type Candidate = { ref: number | null; role: string; text: string; aria_label?: string; exact: boolean };

// Per-call ambiguity info, captured by resolveLocator and surfaced by the
// tool layer (issue #17). Only set when `text` resolved with >1 candidate.
let lastAmbiguity: { locator_text: string; candidates: Candidate[] } | null = null;

export function takeAmbiguity(): { locator_text: string; candidates: Candidate[] } | null {
  const a = lastAmbiguity;
  lastAmbiguity = null;
  return a;
}

async function resolveLocator(page: Page, loc: LocatorArgs): Promise<ElementHandle<Element>> {
  lastAmbiguity = null;
  if (loc.ref != null && isRecording()) {
    throw new Error(
      `ref=${loc.ref} can't be used while recording — refs are tied to a single outline() snapshot and won't survive replay. ` +
        `Target this element by text, label, or selector instead (those are stable across runs). ` +
        `Call outline() to see the element's text/label.`,
    );
  }
  if (loc.ref != null) {
    const h = await page.$(`[data-mcp-ref="${loc.ref}"]`);
    if (h) return h;
    throw new Error(`No element with ref=${loc.ref} (outline may be stale — call outline again).`);
  }
  if (loc.selector) {
    const h = await page.$(loc.selector);
    if (h) return h;
    throw new Error(`No element matches selector: ${loc.selector}`);
  }
  const within = loc.within ?? null;
  const scopeNote = within != null ? ` within ${typeof within === "number" ? `ref=${within}` : `"${within}"`}` : "";
  if (loc.text) {
    // Pull the full candidate list so we can surface ambiguity when N>1.
    const candidates = await page.evaluate(
      (t: string, s: string | number | null) => (window as unknown as { __mcp: { findAllByText(s: string, scope?: string | number | null): Candidate[] } }).__mcp.findAllByText(t, s),
      loc.text,
      within,
    );
    if (!candidates || candidates.length === 0) {
      throw new Error(`No interactive element with text: "${loc.text}"${scopeNote}`);
    }
    if (candidates.length > 1) {
      lastAmbiguity = { locator_text: loc.text, candidates };
    }
    // Use the canonical findByText so picking semantics stay identical to before.
    const h = await page.evaluateHandle(
      (t: string, s: string | number | null) => (window as unknown as { __mcp: { findByText(s: string, roleHint?: string, scope?: string | number | null): Element | null } }).__mcp.findByText(t, undefined, s),
      loc.text,
      within,
    );
    const el = h.asElement();
    if (el) return el as ElementHandle<Element>;
    throw new Error(`No interactive element with text: "${loc.text}"${scopeNote}`);
  }
  if (loc.label) {
    const h = await page.evaluateHandle(
      (t: string, s: string | number | null) => (window as unknown as { __mcp: { findByLabel(s: string, scope?: string | number | null): Element | null } }).__mcp.findByLabel(t, s),
      loc.label,
      within,
    );
    const el = h.asElement();
    if (el) return el as ElementHandle<Element>;
    throw new Error(`No form field with label: "${loc.label}"${scopeNote}`);
  }
  throw new Error("Provide one of: ref, text, label, or selector.");
}

// Resolve a locator, retrying briefly if it isn't found yet. SPAs frequently
// re-render between steps (a fill's blur revalidates the form, a menu animates
// open, a route hydrates), which momentarily detaches the target. A scripted
// flow runs steps back-to-back with no human pause, so without this a transient
// re-render turns into a hard "no element" failure. We poll until the element
// appears or `timeoutMs` elapses. Usage errors and the recording ref-guard are
// not retried — they won't fix themselves.
async function resolveLocatorRetrying(
  page: Page,
  loc: LocatorArgs,
  timeoutMs = 4000,
): Promise<ElementHandle<Element>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await resolveLocator(page, loc);
    } catch (e) {
      const msg = (e as Error).message || "";
      if (/while recording|Provide one of/.test(msg) || Date.now() >= deadline) throw e;
      await new Promise((r) => setTimeout(r, 150));
    }
  }
}

// A page condition, shared by `assert` (throws on false) and run_script
// `when`/`unless` step guards (skip on false/true). First populated field wins.
type ConditionArgs = {
  url_contains?: string;
  text_visible?: string;
  toast?: string;
  element?: LocatorArgs;
};

const ConditionShape = {
  url_contains: z.string().optional(),
  text_visible: z.string().optional(),
  toast: z.string().optional(),
  element: z
    .object({
      ref: z.number().int().optional(),
      text: z.string().optional(),
      label: z.string().optional(),
      selector: z.string().optional(),
    })
    .optional(),
};

// A single run_script step. `when`/`unless` gate execution; `params` placeholders
// in args are substituted before the step runs.
const StepShape = z.object({
  tool: z.string(),
  args: z.record(z.any()).optional(),
  skip: z.boolean().optional(),
  on_error: z.enum(["continue", "stop"]).optional(),
  when: z.object(ConditionShape).optional(),
  unless: z.object(ConditionShape).optional(),
});

type StepEntry = {
  tool: string;
  args?: Record<string, unknown>;
  skip?: boolean;
  on_error?: "continue" | "stop";
  when?: ConditionArgs;
  unless?: ConditionArgs;
};

// Substitute {{name}} placeholders in any string within a value, recursively.
// A whole-string "{{name}}" yields the raw param value (preserving type);
// embedded placeholders are stringified.
function substituteParams<T>(value: T, params: Record<string, unknown>): T {
  if (typeof value === "string") {
    const whole = value.match(/^\{\{\s*([\w.]+)\s*\}\}$/);
    if (whole && whole[1] in params) return params[whole[1]] as unknown as T;
    return value.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (m, k) =>
      k in params ? String(params[k]) : m,
    ) as unknown as T;
  }
  if (Array.isArray(value)) return value.map((v) => substituteParams(v, params)) as unknown as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = substituteParams(v, params);
    return out as T;
  }
  return value;
}

// Tools whose effect can ripple after they return (navigation, re-render,
// async data loads). After one of these runs inside a script we wait for the
// page to go quiet before the next step, so locators don't race the churn.
const MUTATING_TOOLS = new Set([
  "navigate", "go_back", "go_forward", "reload",
  "click", "fill", "fill_form", "type", "press", "select_option", "set_input_files", "hover",
]);

// Wait for the page to "settle" before the next scripted step:
//   1. network idle  — no in-flight fetch/XHR for a beat (SPA data loads)
//   2. DOM idle       — no mutations for a beat (route changes, render/animation)
//   3. (after a full navigation only) main-thread idle — no Long Tasks for a beat
//
// (3) is the generic, framework-agnostic fix for the hydration race: a freshly
// loaded SSR page paints buttons/links that LOOK ready but whose click handlers
// aren't bound yet, so the first click is a silent no-op. Hydration emits no
// network or DOM mutation (so 1 and 2 miss it) — but it runs as Long Tasks on
// the main thread. Once the main thread has been quiet (no longtask) for a beat,
// the heavy synchronous work, including hydration, is done. This needs no
// knowledge of React/Vue/etc. Everything here is fully bounded and swallows all
// errors (a navigation mid-settle is success, not failure).
async function settlePage(page: Page, opts?: { afterNav?: boolean }): Promise<void> {
  try {
    await page.waitForNetworkIdle({ idleTime: 350, timeout: 5000 });
  } catch { /* idle never reached within cap — proceed */ }
  try {
    await page.evaluate(
      (quiet: number, cap: number) =>
        new Promise<void>((resolve) => {
          let timer: ReturnType<typeof setTimeout>;
          const finish = () => {
            try { obs.disconnect(); } catch { /* ignore */ }
            resolve();
          };
          const obs = new MutationObserver(() => {
            clearTimeout(timer);
            timer = setTimeout(finish, quiet);
          });
          obs.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
          timer = setTimeout(finish, quiet);
          setTimeout(finish, cap); // hard cap so constant animations can't hang us
        }),
      350,
      4000,
    );
  } catch { /* context destroyed by navigation = settled enough */ }
  if (opts?.afterNav) {
    try {
      await page.evaluate(
        (quiet: number, cap: number) =>
          new Promise<void>((resolve) => {
            const start = Date.now();
            let lastBusy = Date.now();
            let po: PerformanceObserver | undefined;
            try {
              po = new PerformanceObserver((list) => {
                if (list.getEntries().length) lastBusy = Date.now();
              });
              // buffered:true surfaces long tasks that already ran (incl. the
              // initial hydration burst) before we started observing.
              po.observe({ type: "longtask", buffered: true } as PerformanceObserverInit);
            } catch {
              // longtask unsupported — fall back to a single idle tick.
              return resolve();
            }
            const tick = () => {
              if (Date.now() - lastBusy >= quiet || Date.now() - start > cap) {
                try { po && po.disconnect(); } catch { /* ignore */ }
                resolve();
              } else {
                setTimeout(tick, 50);
              }
            };
            setTimeout(tick, 50);
          }),
        450,
        4000,
      );
    } catch { /* ignore */ }
  }
}

// Evaluate a condition without throwing. Returns whether it holds plus a short
// description for reporting.
async function evalCondition(page: Page, cond: ConditionArgs): Promise<{ ok: boolean; detail: string }> {
  if (cond.url_contains != null) {
    return { ok: page.url().includes(cond.url_contains), detail: `url contains "${cond.url_contains}"` };
  }
  if (cond.text_visible != null) {
    const ok = await page.evaluate((needle: string) => document.body.innerText.includes(needle), cond.text_visible);
    return { ok, detail: `text "${cond.text_visible}" visible` };
  }
  if (cond.toast != null) {
    const ok = await page.evaluate((needle: string) => {
      const w = window as unknown as { __mcp: { toasts: { text: string }[] } };
      const q = needle.toLowerCase();
      return !!w.__mcp.toasts.find((x) => x.text.toLowerCase().includes(q));
    }, cond.toast);
    return { ok, detail: `toast "${cond.toast}" seen` };
  }
  if (cond.element != null) {
    try {
      await resolveLocator(page, cond.element);
      return { ok: true, detail: `element present` };
    } catch {
      return { ok: false, detail: `element present` };
    }
  }
  throw new Error("condition: provide one of url_contains / text_visible / toast / element");
}

function appendAmbiguity(result: ToolResult): ToolResult {
  const a = takeAmbiguity();
  if (!a) return result;
  const picked = a.candidates[0];
  const others = a.candidates.slice(1, 5);
  const otherLines = others.map((c) => `    - [${c.role}${c.exact ? "" : " contains"} ref=${c.ref ?? "?"}] "${c.text}"${c.aria_label ? ` aria="${c.aria_label}"` : ""}`);
  const moreCount = a.candidates.length - 1 - others.length;
  const more = moreCount > 0 ? `\n    … and ${moreCount} more` : "";
  const block = `\n\n[ambiguous] text="${a.locator_text}" matched ${a.candidates.length} interactive elements. Picked:\n    [${picked.role}${picked.exact ? "" : " contains"} ref=${picked.ref ?? "?"}] "${picked.text}"\n  Other candidates:\n${otherLines.join("\n")}${more}\n  → If this isn't what you wanted, target by ref (from outline) or by selector.`;
  return {
    ...result,
    content: [...result.content, { type: "text", text: block }],
  };
}

async function clickHandle(page: Page, h: ElementHandle<Element>) {
  await h.evaluate((el) => (el as HTMLElement).scrollIntoView({ block: "center", behavior: "instant" as ScrollBehavior }));
  // For standard activatable elements (buttons, links, menu items, form
  // controls), dispatch a real DOM click via el.click(). A synthesized CDP
  // coordinate click can silently fail to activate React/Radix handlers that
  // listen on pointer events or re-render mid-interaction — we saw sidebar
  // collapsibles toggle only intermittently with mouse.click(). el.click()
  // always fires the element's own activation path. It's scheduled in a
  // macrotask so this evaluate returns immediately: the handler runs
  // fire-and-forget and can't stall on puppeteer's protocolTimeout even when
  // onClick kicks off heavy synchronous work (the reason we avoid h.click()).
  const isActivatable = await h.evaluate((el) => {
    const e = el as HTMLElement;
    const tag = e.tagName.toLowerCase();
    const role = e.getAttribute("role") || "";
    const type = ((e as HTMLInputElement).type || "").toLowerCase();
    return (
      ["a", "button", "summary", "label"].includes(tag) ||
      (tag === "input" && ["submit", "button", "reset", "checkbox", "radio"].includes(type)) ||
      [
        "button", "link", "menuitem", "menuitemcheckbox", "menuitemradio",
        "tab", "option", "checkbox", "radio", "switch",
      ].includes(role)
    );
  });
  if (isActivatable) {
    // Dispatch a real DOM click and verify it had an effect, retrying if not.
    // Why: a synthesized click can land on an element whose handler isn't bound
    // yet (post-navigation hydration), producing a silent no-op — this is
    // non-deterministic, so a single attempt is unreliable. We retry ONLY when
    // the click produced no observable change. Crucially, a click that fired a
    // network request (or navigated, or mutated the DOM) is treated as having
    // worked and is never repeated — so non-idempotent actions like Save can't
    // double-submit.
    for (let attempt = 0; attempt < 3; attempt++) {
      const snap = await h
        .evaluate((el) => {
          const w = (window as unknown as { __mcp?: { network?: unknown[] } }).__mcp;
          const net = (w && w.network && w.network.length) || 0;
          (el as HTMLElement).click();
          return { net, url: location.href, els: document.getElementsByTagName("*").length };
        })
        .catch(() => null);
      if (!snap) return; // execution context gone = the click navigated = success
      await new Promise((r) => setTimeout(r, attempt === 0 ? 150 : 250));
      const changed = await page
        .evaluate((s: { net: number; url: string; els: number }) => {
          const w = (window as unknown as { __mcp?: { network?: unknown[] } }).__mcp;
          const net = (w && w.network && w.network.length) || 0;
          return net > s.net || location.href !== s.url || document.getElementsByTagName("*").length !== s.els;
        }, snap)
        .catch(() => true); // navigation destroyed context = changed = success
      if (changed) return;
    }
    return;
  }
  // Non-activatable target (cursor:pointer div, canvas region, etc.): fall back
  // to a real coordinate click via CDP — fire-and-forget at the protocol level,
  // so it doesn't wait on handler completion.
  const box = await h.boundingBox();
  if (!box) {
    await h.click();
    return;
  }
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.click(x, y);
}

async function fillHandle(page: Page, h: ElementHandle<Element>, value: string) {
  await h.evaluate((el) => (el as HTMLElement).scrollIntoView({ block: "center", behavior: "instant" as ScrollBehavior }));
  // For native inputs: focus, select all, type. For React-controlled inputs, we
  // need the native setter so React sees the change.
  await h.evaluate((el, v) => {
    const e = el as HTMLInputElement | HTMLTextAreaElement;
    const proto = e instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (setter) setter.call(e, v);
    else e.value = v;
    e.dispatchEvent(new Event("input", { bubbles: true }));
    e.dispatchEvent(new Event("change", { bubbles: true }));
    e.blur();
  }, value);
}

export const tools: Tool[] = [
  // ---- Page inspection ---------------------------------------------------
  {
    name: "outline",
    description:
      "Return a compact text outline of the active page's interactive elements (inputs with labels & values, buttons, links, headings) plus any captured toasts. Each element gets a ref number you can pass to click/fill. Prefer this over screenshot for navigation. " +
      "NOTE: refs are snapshot-scoped — a React/SPA re-render (which fires on most clicks, fills, and route changes) invalidates them, so a ref captured before an action may be stale after it. For elements that survive re-renders, prefer a stable locator (text/label, optionally with `within`); re-run outline() after any action that mutates the DOM.",
    schema: z.object({}),
    handler: async () =>
      withPage(async (p) => {
        const out = await p.evaluate(
          () => (window as unknown as { __mcp: { outline(): string } }).__mcp.outline(),
        );
        return text(out);
      }),
  },
  {
    name: "get_toasts",
    description:
      "Return toast / alert notifications captured since connection (includes messages that auto-dismiss). Set clear=true to empty the buffer after reading.",
    schema: z.object({ clear: z.boolean().default(false) }),
    handler: async (args) =>
      withPage(async (p) => {
        const { clear } = args as { clear: boolean };
        const toasts = await p.evaluate((shouldClear: boolean) => {
          const w = window as unknown as { __mcp: { toasts: { ts: number; text: string }[] } };
          const t = [...w.__mcp.toasts];
          if (shouldClear) w.__mcp.toasts.length = 0;
          return t;
        }, clear);
        return json(toasts);
      }),
  },
  {
    name: "wait_for_toast",
    description:
      "Block until a toast/alert containing the given text appears (case-insensitive substring). Useful for assertion-style waits after a submit.",
    schema: z.object({
      text: z.string().describe("Substring (case-insensitive) of the expected toast"),
      timeout_ms: z.number().int().min(0).default(10000),
    }),
    handler: async (args) =>
      withPage(async (p) => {
        const { text: t, timeout_ms } = args as { text: string; timeout_ms: number };
        const matched = await p.waitForFunction(
          (needle: string) => {
            const w = window as unknown as { __mcp: { toasts: { ts: number; text: string }[] } };
            const q = needle.toLowerCase();
            return w.__mcp.toasts.find((x) => x.text.toLowerCase().includes(q)) || null;
          },
          { timeout: timeout_ms, polling: 100 },
          t,
        );
        const val = await matched.jsonValue();
        return json(val);
      }),
  },
  {
    name: "get_console",
    description:
      "Return captured console messages (log/info/warn/error/debug + unhandled errors/rejections). Set clear=true to empty the buffer. Filter by level (comma-separated: 'error,warn').",
    schema: z.object({
      clear: z.boolean().default(false),
      level: z.string().optional(),
      limit: z.number().int().min(1).max(500).default(100),
    }),
    handler: async (args) =>
      withPage(async (p) => {
        const { clear, level, limit } = args as {
          clear: boolean;
          level?: string;
          limit: number;
        };
        const levels = level ? level.split(",").map((s) => s.trim()) : null;
        const entries = await p.evaluate(
          (shouldClear: boolean, allowed: string[] | null, lim: number) => {
            const w = window as unknown as {
              __mcp: { console: { ts: number; level: string; text: string }[] };
            };
            let list = [...w.__mcp.console];
            if (allowed) list = list.filter((e) => allowed.includes(e.level));
            list = list.slice(-lim);
            if (shouldClear) w.__mcp.console.length = 0;
            return list;
          },
          clear,
          levels,
          limit,
        );
        return json(entries);
      }),
  },
  {
    name: "get_network",
    description:
      "Return captured network requests (fetch + XHR) with url, method, status, duration. status=0 with opaque=true means a cross-origin response was blocked by CORS (request likely still succeeded). Set clear=true to empty the buffer. Use url_contains to filter. Set include_body=true to also return (truncated) request and response bodies — useful for reverse-engineering an app's API payloads.",
    schema: z.object({
      clear: z.boolean().default(false),
      url_contains: z.string().optional(),
      limit: z.number().int().min(1).max(500).default(50),
      include_body: z.boolean().default(false),
    }),
    handler: async (args) =>
      withPage(async (p) => {
        const { clear, url_contains, limit, include_body } = args as {
          clear: boolean;
          url_contains?: string;
          limit: number;
          include_body: boolean;
        };
        const entries = await p.evaluate(
          (shouldClear: boolean, filter: string | undefined, lim: number, withBody: boolean) => {
            const w = window as unknown as {
              __mcp: { network: { url: string; method: string; status: number | null; ms: number | null; kind: string; opaque?: boolean; req_body?: string | null; resp_body?: string | null }[] };
            };
            let list = [...w.__mcp.network];
            if (filter) list = list.filter((e) => String(e.url).includes(filter));
            list = list.slice(-lim);
            if (shouldClear) w.__mcp.network.length = 0;
            if (!withBody) {
              // Drop body fields by default to keep payloads small.
              return list.map(({ req_body, resp_body, ...rest }) => rest);
            }
            return list;
          },
          clear,
          url_contains,
          limit,
          include_body,
        );
        return json(entries);
      }),
  },
  {
    name: "describe",
    description:
      "Return detailed info about a single element: tag, role, label, text, bounding rect, attributes, and ancestor chain. " +
      "For non-standard/custom widgets (Radix/shadcn rows, styled-div checkboxes) it also reports `click_target` (the real clickable ancestor — often a wrapper, not the visible leaf — with a fresh ref), `state` (current toggle/selected value however it's encoded: aria-checked, Radix data-state, native checked, or a className/SVG heuristic), and a `recommend` string telling you exactly what to click. Use this when a click no-ops or a locator can't find a custom control.",
    schema: z.object(Locator),
    handler: async (args) =>
      withPage(async (p) => {
        const h = await resolveLocatorRetrying(p, args as LocatorArgs);
        const info = await h.evaluate((el) => {
          const w = window as unknown as {
            __mcp: { describeElement(e: Element): unknown };
          };
          return w.__mcp.describeElement(el);
        });
        return json(info);
      }),
  },

  // ---- Interaction -------------------------------------------------------
  {
    name: "click",
    description:
      "Click an element. Provide one of: ref (from outline), text (visible button/link text), label (form-field label), or selector (CSS fallback). Native JS dialogs (alert/confirm/prompt) are auto-accepted by default — set dialog_action=\"dismiss\" to cancel the next dialog instead, or prompt_text to supply a value to a prompt(). Captured dialogs are appended to the result. Set capture_toast=true to also bundle toasts.",
    schema: z.object({
      ...Locator,
      button: z.enum(["left", "right", "middle"]).default("left"),
      click_count: z.number().int().min(1).max(3).default(1),
      capture_toast: z.boolean().default(false),
      toast_wait_ms: z.number().int().min(0).max(10_000).default(600),
      dialog_action: z.enum(["accept", "dismiss"]).default("accept"),
      prompt_text: z.string().optional(),
    }),
    handler: async (args) =>
      withPage(async (p) => {
        const {
          button, click_count, capture_toast, toast_wait_ms,
          dialog_action, prompt_text, ...loc
        } = args as LocatorArgs & {
          button: "left" | "right" | "middle";
          click_count: number;
          capture_toast: boolean;
          toast_wait_ms: number;
          dialog_action: "accept" | "dismiss";
          prompt_text?: string;
        };
        const h = await resolveLocatorRetrying(p, loc);
        await h.evaluate((el) => (el as HTMLElement).scrollIntoView({ block: "center", behavior: "instant" as ScrollBehavior }));
        // Tag the element so the page-map can later tell whether it survived the
        // navigation (persistent chrome = global nav link) and, if the resulting
        // navigation is harvested by a later read-only call, still attribute it to
        // THIS click's locator. The marker lives on window, surviving SPA routes.
        const clickLoc: Record<string, string> = {};
        for (const k of ["text", "label", "selector"] as const) if (loc[k]) clickLoc[k] = loc[k] as string;
        await h.evaluate((el, locator) => {
          const w = window as unknown as { __mcp?: { __lastClicked?: Element; __lastClickedTs?: number; __lastClickedLoc?: unknown } };
          if (w.__mcp) { w.__mcp.__lastClicked = el; w.__mcp.__lastClickedTs = Date.now(); w.__mcp.__lastClickedLoc = locator; }
        }, clickLoc).catch(() => { /* best-effort */ });
        const watermark = Date.now();
        // Arm the dialog handler for whatever the click triggers. Default is
        // already "accept", so we only re-arm explicitly when the agent wants
        // dismiss or a specific prompt value.
        if (dialog_action === "dismiss" || prompt_text !== undefined) {
          armNextDialog(p, dialog_action, prompt_text);
        }
        if (button === "left" && click_count === 1) {
          // Default click: route through clickHandle, which dispatches a real
          // DOM activation and verifies/retries it. A synthesized coordinate
          // click intermittently fails to fire React/Radix handlers (esp. right
          // after navigation, before hydration binds them).
          await clickHandle(p, h);
        } else {
          // Right/middle/multi-click need true pointer semantics — use CDP
          // coordinate events (fire-and-forget; h.click() would wait on
          // Runtime.callFunctionOn and can time out on heavy handlers).
          const box = await h.boundingBox();
          if (box) {
            const x = box.x + box.width / 2;
            const y = box.y + box.height / 2;
            await p.mouse.click(x, y, { button, count: click_count });
          } else {
            await h.click({ button, count: click_count });
          }
        }
        // Brief wait so a sync confirm() the click triggered has time to fire
        // and be auto-handled before we sample dialogsSince.
        await new Promise((r) => setTimeout(r, 100));
        let result = text(`clicked (${loc.ref ? `ref=${loc.ref}` : loc.text ? `text="${loc.text}"` : loc.label ? `label="${loc.label}"` : loc.selector})`);
        result = appendAmbiguity(result);
        result = appendDialogs(result, dialogsSince(p, watermark));
        if (capture_toast) {
          const toasts = await toastsSince(p, watermark, toast_wait_ms);
          result = appendToasts(result, toasts);
        }
        return result;
      }),
  },
  {
    name: "fill",
    description:
      "Set the value of a form field. Provide one of: ref, label, or selector. Works with native inputs and React-controlled inputs. Set capture_toast=true to bundle any toast (e.g. validation error) that fires within toast_wait_ms.",
    schema: z.object({
      ...Locator,
      value: z.string(),
      capture_toast: z.boolean().default(false),
      toast_wait_ms: z.number().int().min(0).max(10_000).default(600),
    }),
    handler: async (args) =>
      withPage(async (p) => {
        const { value, capture_toast, toast_wait_ms, ...loc } = args as LocatorArgs & {
          value: string;
          capture_toast: boolean;
          toast_wait_ms: number;
        };
        const h = await resolveLocatorRetrying(p, loc);
        const watermark = Date.now();
        await fillHandle(p, h, value);
        let result = text(`filled (${loc.ref ? `ref=${loc.ref}` : loc.label ? `label="${loc.label}"` : loc.selector})`);
        result = appendAmbiguity(result);
        result = appendDialogs(result, dialogsSince(p, watermark));
        if (capture_toast) {
          const toasts = await toastsSince(p, watermark, toast_wait_ms);
          result = appendToasts(result, toasts);
        }
        return result;
      }),
  },
  {
    name: "set_input_files",
    description:
      "Attach files to an <input type=file> (visible or hidden). Wraps Puppeteer's elementHandle.uploadFile, which uses CDP's Page.setFileInputFiles — bypasses the browser restriction that prevents setting `value` programmatically. " +
      "Use this for end-to-end testing of upload flows (CSV/XLSX import, image upload, etc). Pass absolute paths.",
    schema: z.object({
      ...Locator,
      paths: z.array(z.string()).min(1).describe("Absolute paths to the files to attach."),
    }),
    handler: async (args) =>
      withPage(async (p) => {
        const { paths, ...loc } = args as LocatorArgs & { paths: string[] };
        // Verify the files exist on disk so the user gets a clear error
        // before CDP fails with a less obvious message.
        for (const fp of paths) {
          if (!existsSync(fp)) throw new Error(`set_input_files: file not found at ${fp} (must be an absolute path)`);
        }
        const h = await resolveLocatorRetrying(p, loc);
        const isFileInput = await h.evaluate((el) =>
          el.tagName === "INPUT" && (el as HTMLInputElement).type === "file",
        );
        if (!isFileInput) {
          throw new Error("set_input_files: resolved element is not an <input type=file>. Resolve the actual file input — many UIs hide it behind a styled button; use a selector like 'input[type=file]' to target it directly.");
        }
        await (h as ElementHandle<HTMLInputElement>).uploadFile(...paths);
        return text(`set ${paths.length} file${paths.length === 1 ? "" : "s"}: ${paths.join(", ")}`);
      }),
  },
  {
    name: "fill_form",
    description:
      "Batch-fill multiple form fields. Pass an array of {label|ref|selector, value}. Faster than issuing one fill call per field.",
    schema: z.object({
      fields: z
        .array(
          z.object({
            ref: z.number().int().optional(),
            label: z.string().optional(),
            selector: z.string().optional(),
            value: z.string(),
          }),
        )
        .min(1),
    }),
    handler: async (args) =>
      withPage(async (p) => {
        const { fields } = args as {
          fields: { ref?: number; label?: string; selector?: string; value: string }[];
        };
        const filled: string[] = [];
        for (const f of fields) {
          const h = await resolveLocatorRetrying(p, f);
          await fillHandle(p, h, f.value);
          filled.push(f.label || (f.ref ? `ref=${f.ref}` : f.selector || ""));
        }
        return text(`filled ${filled.length} field(s): ${filled.join(", ")}`);
      }),
  },
  {
    name: "select_option",
    description:
      "Pick an option in a custom (Radix/shadcn/etc.) combobox. Opens the trigger, waits for options, clicks the one whose text matches. Set capture_toast=true to bundle any toast triggered by the selection.",
    schema: z.object({
      ...Locator,
      option: z.string().describe("Text (or substring) of the option to pick"),
      capture_toast: z.boolean().default(false),
      toast_wait_ms: z.number().int().min(0).max(10_000).default(600),
    }),
    handler: async (args) =>
      withPage(async (p) => {
        const { option, capture_toast, toast_wait_ms, ...loc } = args as LocatorArgs & {
          option: string;
          capture_toast: boolean;
          toast_wait_ms: number;
        };
        const trigger = await resolveLocatorRetrying(p, loc);
        const watermark = Date.now();
        // Use the CDP fire-and-forget click (not trigger.click()): opening a
        // Radix/shadcn combobox can kick off a heavy React render whose
        // Runtime.callFunctionOn round-trip otherwise stalls to the 180s
        // protocolTimeout even though the trigger already opened (issue #41).
        await clickHandle(p, trigger);
        // Wait for an option to appear (Radix portal renders outside the trigger).
        await p.waitForFunction(
          () => document.querySelectorAll('[role="option"]').length > 0,
          { timeout: 5000 },
        );
        const picked = await p.evaluate((needle: string) => {
          const target = needle.trim().toLowerCase();
          const opts = [...document.querySelectorAll('[role="option"]')] as HTMLElement[];
          const hit =
            opts.find((o) => o.textContent?.trim().toLowerCase() === target) ||
            opts.find((o) => o.textContent?.toLowerCase().includes(target));
          if (!hit) return null;
          hit.scrollIntoView({ block: "center" });
          hit.click();
          return hit.textContent?.trim() || "";
        }, option);
        if (picked == null) {
          const visible = await p.evaluate(() =>
            [...document.querySelectorAll('[role="option"]')].map((o) => o.textContent?.trim()),
          );
          throw new Error(
            `No option matching "${option}". Visible options: ${JSON.stringify(visible)}`,
          );
        }
        let result = text(`picked "${picked}"`);
        await new Promise((r) => setTimeout(r, 100));
        result = appendDialogs(result, dialogsSince(p, watermark));
        if (capture_toast) {
          const toasts = await toastsSince(p, watermark, toast_wait_ms);
          result = appendToasts(result, toasts);
        }
        return result;
      }),
  },
  {
    name: "press",
    description: "Press a keyboard key (e.g. 'Enter', 'Tab', 'Escape', 'ArrowDown'). Set capture_toast=true to bundle any toast that fires (e.g. submit-on-Enter triggering a validation toast).",
    schema: z.object({
      key: z.string(),
      capture_toast: z.boolean().default(false),
      toast_wait_ms: z.number().int().min(0).max(10_000).default(600),
    }),
    handler: async (args) =>
      withPage(async (p) => {
        const { key, capture_toast, toast_wait_ms } = args as {
          key: string;
          capture_toast: boolean;
          toast_wait_ms: number;
        };
        const watermark = Date.now();
        await p.keyboard.press(key as Parameters<typeof p.keyboard.press>[0]);
        await new Promise((r) => setTimeout(r, 100));
        let result = text(`Pressed ${key}`);
        result = appendDialogs(result, dialogsSince(p, watermark));
        if (capture_toast) {
          const toasts = await toastsSince(p, watermark, toast_wait_ms);
          result = appendToasts(result, toasts);
        }
        return result;
      }),
  },
  {
    name: "type",
    description: "Type text into whatever is currently focused.",
    schema: z.object({ text: z.string(), delay_ms: z.number().int().min(0).default(0) }),
    handler: async (args) =>
      withPage(async (p) => {
        const { text: t, delay_ms } = args as { text: string; delay_ms: number };
        await p.keyboard.type(t, { delay: delay_ms });
        return text(`Typed ${t.length} chars`);
      }),
  },
  {
    name: "hover",
    description: "Hover the mouse over an element (locator shape).",
    schema: z.object(Locator),
    handler: async (args) =>
      withPage(async (p) => {
        const h = await resolveLocatorRetrying(p, args as LocatorArgs);
        await h.hover();
        return text(`hovered`);
      }),
  },
  {
    name: "scroll",
    description:
      "Scroll the page. Provide a locator (to scroll an element into view) or dx/dy (pixel delta). " +
      "A dx/dy scroll dispatches a real wheel event (via CDP) so pages with wheel listeners (scroll-jacking, carousels, lazy-loaders) observe it, then verifies the page actually moved and falls back to a programmatic scroll if not.",
    schema: z.object({
      ...Locator,
      dx: z.number().default(0),
      dy: z.number().default(0),
    }),
    handler: async (args) =>
      withPage(async (p) => {
        const a = args as LocatorArgs & { dx: number; dy: number };
        if (a.ref != null || a.text || a.label || a.selector) {
          const h = await resolveLocatorRetrying(p, a);
          await h.evaluate((el) => (el as HTMLElement).scrollIntoView({ block: "center", behavior: "instant" as ScrollBehavior }));
          return text("scrolled into view");
        }
        const before = await p.evaluate(() => ({ x: window.scrollX, y: window.scrollY }));
        // Dispatch a *real* wheel event through CDP so the page can observe it
        // (a programmatic window.scrollBy fires `scroll` but never `wheel`, so
        // wheel-driven UIs silently no-op — issue #49). The mouse is positioned
        // over the viewport centre so the event lands on the scrollable root.
        let usedWheel = false;
        try {
          const vp = await p.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }));
          await p.mouse.move(Math.round(vp.w / 2), Math.round(vp.h / 2));
          await p.mouse.wheel({ deltaX: a.dx, deltaY: a.dy });
          usedWheel = true;
        } catch { /* fall through to programmatic scroll */ }
        // Let the scroll settle before reading position: wheel scrolling is
        // applied on the compositor (and pages with scroll-behavior:smooth
        // animate over several frames), so scrollY doesn't update on the same
        // tick — reading synchronously would spuriously look like "no movement"
        // and trigger a needless fallback.
        await new Promise((r) => setTimeout(r, 120));
        const after = await p.evaluate(() => ({ x: window.scrollX, y: window.scrollY }));
        const moved = after.x !== before.x || after.y !== before.y;
        // If the wheel genuinely did nothing (or threw), fall back to the
        // reliable programmatic scroll so the call still works.
        if (!moved && (a.dx !== 0 || a.dy !== 0)) {
          await p.evaluate((x, y) => window.scrollBy(x, y), a.dx, a.dy);
          await new Promise((r) => setTimeout(r, 120));
          const final = await p.evaluate(() => ({ x: window.scrollX, y: window.scrollY }));
          return text(`scrolled by (${a.dx}, ${a.dy}) [wheel had no effect — used programmatic fallback; now at y=${Math.round(final.y)}]`);
        }
        return text(`scrolled by (${a.dx}, ${a.dy}) [${usedWheel ? "real wheel event" : "programmatic"}; now at y=${Math.round(after.y)}]`);
      }),
  },

  // ---- Navigation --------------------------------------------------------
  {
    name: "navigate",
    description: "Navigate the active tab to a URL. Set capture_toast=true to bundle any toast that fires after the page loads (default wait is longer here).",
    schema: z.object({
      url: z.string().url(),
      wait_until: z
        .enum(["load", "domcontentloaded", "networkidle0", "networkidle2"])
        .default("domcontentloaded"),
      capture_toast: z.boolean().default(false),
      toast_wait_ms: z.number().int().min(0).max(10_000).default(1000),
      timeout_ms: z
        .number()
        .int()
        .min(1000)
        .max(120_000)
        .default(30_000)
        .describe("Max wait for the navigation to reach wait_until before failing with a clear error"),
    }),
    handler: async (args) =>
      withPage(async (p) => {
        const { url, wait_until, capture_toast, toast_wait_ms, timeout_ms } = args as {
          url: string;
          wait_until: "load" | "domcontentloaded" | "networkidle0" | "networkidle2";
          capture_toast: boolean;
          toast_wait_ms: number;
          timeout_ms: number;
        };
        const watermark = Date.now();
        try {
          await p.goto(url, { waitUntil: wait_until, timeout: timeout_ms });
        } catch (e) {
          const msg = (e as Error).message || String(e);
          // Common on SPAs: the route change never fires the requested lifecycle
          // event, so goto blocks. Fail fast with an actionable hint (issue #39).
          if (/timeout|Navigation timeout/i.test(msg)) {
            throw new Error(
              `navigate to ${url} did not reach "${wait_until}" within ${timeout_ms}ms. ` +
                `If this is a client-routed SPA, try wait_until="load", or click the in-app link / ` +
                `use evaluate("location.href = '...'") instead. (${msg})`,
            );
          }
          throw e;
        }
        let result = text(`Navigated to ${p.url()}`);
        result = appendDialogs(result, dialogsSince(p, watermark));
        if (capture_toast) {
          const toasts = await toastsSince(p, watermark, toast_wait_ms);
          result = appendToasts(result, toasts);
        }
        return result;
      }),
  },
  {
    name: "go_back",
    description: "Go back in history on the active tab.",
    schema: z.object({}),
    handler: async () =>
      withPage(async (p) => {
        await p.goBack();
        return text(`At ${p.url()}`);
      }),
  },
  {
    name: "go_forward",
    description: "Go forward in history on the active tab.",
    schema: z.object({}),
    handler: async () =>
      withPage(async (p) => {
        await p.goForward();
        return text(`At ${p.url()}`);
      }),
  },
  {
    name: "reload",
    description: "Reload the active tab.",
    schema: z.object({}),
    handler: async () =>
      withPage(async (p) => {
        await p.reload();
        return text(`Reloaded ${p.url()}`);
      }),
  },
  {
    name: "wait_for_selector",
    description: "Wait until an element matching a selector appears (or becomes visible).",
    schema: z.object({
      selector: z.string(),
      visible: z.boolean().default(true),
      timeout_ms: z.number().int().min(0).default(15000),
    }),
    handler: async (args) =>
      withPage(async (p) => {
        const { selector, visible, timeout_ms } = args as {
          selector: string;
          visible: boolean;
          timeout_ms: number;
        };
        await p.waitForSelector(selector, { visible, timeout: timeout_ms });
        return text(`Found ${selector}`);
      }),
  },
  {
    name: "wait_for_navigation",
    description: "Wait for the next navigation on the active tab to finish.",
    schema: z.object({
      wait_until: z
        .enum(["load", "domcontentloaded", "networkidle0", "networkidle2"])
        .default("domcontentloaded"),
      timeout_ms: z.number().int().min(0).default(15000),
    }),
    handler: async (args) =>
      withPage(async (p) => {
        const { wait_until, timeout_ms } = args as {
          wait_until: "load" | "domcontentloaded" | "networkidle0" | "networkidle2";
          timeout_ms: number;
        };
        await p.waitForNavigation({ waitUntil: wait_until, timeout: timeout_ms });
        return text(`At ${p.url()}`);
      }),
  },
  {
    name: "wait_for",
    description:
      "Poll until a condition becomes true, then return the settled value. Use this instead of guessing setTimeout delays after a click/fill — DOM and React state reads right after an action return the PRE-update value (issue #43). Provide exactly ONE of: " +
      "`js` (a JS expression evaluated in the page; resolves when it returns truthy, and the value is returned), " +
      "`selector` (resolves when it exists and is visible), or " +
      "`text` (resolves when the substring appears in the page's visible text). " +
      "Set `gone: true` to instead wait for the selector/text to DISAPPEAR (e.g. a spinner). " +
      "Polls every `poll_ms` up to `timeout_ms`; errors on timeout.",
    schema: z.object({
      js: z.string().optional().describe("JS expression; truthy result ends the wait and is returned (e.g. \"document.querySelector('[data-x]')?.getAttribute('aria-checked')==='true'\")"),
      selector: z.string().optional().describe("Wait until this selector exists and is visible"),
      text: z.string().optional().describe("Wait until this substring is visible in the page text"),
      gone: z.boolean().default(false).describe("Invert: wait for the selector/text to disappear (ignored for `js`)"),
      timeout_ms: z.number().int().min(100).max(30_000).default(5000),
      poll_ms: z.number().int().min(50).max(2000).default(150),
    }),
    handler: async (args) =>
      withPage(async (p) => {
        const { js, selector, text: needle, gone, timeout_ms, poll_ms } = args as {
          js?: string; selector?: string; text?: string;
          gone: boolean; timeout_ms: number; poll_ms: number;
        };
        if ([js, selector, needle].filter((v) => v != null).length !== 1) {
          throw new Error("Provide exactly one of: js, selector, or text.");
        }
        const deadline = Date.now() + timeout_ms;
        const started = Date.now();
        // Returns { ok, value? }: ok means the wait is satisfied this tick.
        const probe = async (): Promise<{ ok: boolean; value?: unknown }> => {
          if (js != null) {
            // Evaluate the expression in page scope; swallow ReferenceErrors etc.
            // during the transient window before the target exists.
            const value = await p
              .evaluate((expr: string) => {
                try { return (0, eval)(expr) as unknown; } catch { return undefined; }
              }, js)
              .catch(() => undefined);
            return { ok: !!value, value };
          }
          if (selector != null) {
            const found = await p
              .evaluate((sel: string) => {
                const el = document.querySelector(sel);
                if (!el) return false;
                const r = el.getBoundingClientRect();
                if (r.width === 0 && r.height === 0) return false;
                const s = getComputedStyle(el);
                return !(s.visibility === "hidden" || s.display === "none" || s.opacity === "0");
              }, selector)
              .catch(() => false);
            return { ok: gone ? !found : found };
          }
          // text
          const present = await p
            .evaluate((t: string) => document.body.innerText.includes(t), needle as string)
            .catch(() => false);
          return { ok: gone ? !present : present };
        };
        for (;;) {
          const r = await probe();
          if (r.ok) {
            const ms = Date.now() - started;
            if (js != null) return json({ ok: true, waited_ms: ms, value: r.value });
            return text(`condition met after ${ms}ms`);
          }
          if (Date.now() >= deadline) {
            const what = js != null ? `js: ${js}` : selector != null ? `selector ${gone ? "still present" : "not visible"}: ${selector}` : `text ${gone ? "still present" : "not found"}: "${needle}"`;
            throw new Error(`wait_for timed out after ${timeout_ms}ms — ${what}`);
          }
          await new Promise((r) => setTimeout(r, poll_ms));
        }
      }),
  },

  // ---- Chrome lifecycle --------------------------------------------------
  {
    name: "launch_chrome",
    description:
      "Explicitly launch Chrome with remote debugging enabled, using a dedicated profile at ~/ChromeMCP-Profile. Normally not needed — the first tool call auto-spawns Chrome if the debug port isn't up. First run creates an empty profile; sign into the sites you want to drive, and the session persists. The window frame is tinted orange so it is not mistaken for the user's everyday Chrome (CHROME_MCP_THEME_COLOR=\"r,g,b\" / \"#rrggbb\" to change, \"off\" to disable).",
    schema: z.object({
      headless: z.boolean().default(false),
      load_extensions: z
        .array(z.string())
        .optional()
        .describe("Directories of unpacked extensions to load right after launch (each must contain manifest.json). Same as calling load_extension for each."),
    }),
    handler: async (args) => {
      const { headless, load_extensions } = args as { headless: boolean; load_extensions?: string[] };
      const r = await launchChrome({ headless });
      if (!load_extensions?.length) return json(r);
      const loaded = [];
      for (const dir of load_extensions) {
        try {
          loaded.push(await loadUnpacked(dir));
        } catch (err) {
          loaded.push({ path: dir, error: (err as Error).message });
        }
      }
      return json({ ...r, extensions: loaded });
    },
  },

  // ---- Extensions ----------------------------------------------------------
  {
    name: "load_extension",
    description:
      "Load an unpacked extension from a directory (the folder holding manifest.json — for a bundled extension, its build output). " +
      "Returns the extension id and a manifest summary. Loading the same path again reloads it under the same id. " +
      "Uses CDP Extensions.loadUnpacked, which needs Chrome started by chrome-mcp (launch_chrome adds --enable-unsafe-extension-debugging); " +
      "Google Chrome 137+ ignores --load-extension, so this is the only automated way in. " +
      "After loading: open_extension_page for the popup/options UI, extension_logs for service-worker output, extension_evaluate to call chrome.* APIs.",
    schema: z.object({ path: z.string().describe("Absolute or cwd-relative path to the extension directory") }),
    handler: async (args) => json(await loadUnpacked((args as { path: string }).path)),
  },
  {
    name: "list_extensions",
    description:
      "List installed extensions with id, name, version, enabled state, install location (UNPACKED / FROM_STORE), unpacked path, " +
      "whether the background service worker is currently running, open extension views, and manifest/runtime error counts. " +
      "Reads chrome://extensions' own data, so it sees disabled extensions and idle workers too. Set `all:true` to include Chrome's built-in component extensions.",
    schema: z.object({ all: z.boolean().default(false) }),
    handler: async (args) => {
      const { all } = args as { all: boolean };
      const list = (await listExtensions()).filter((e) => all || (e.location !== "COMPONENT" && e.type !== "THEME"));
      return json(list.map(summarizeExtension));
    },
  },
  {
    name: "reload_extension",
    description:
      "Reload an extension (same as the ↻ button on chrome://extensions). For unpacked extensions this picks up changed files and " +
      "returns the manifest/load error with a source excerpt if the reload fails — use it as the edit→reload→check loop. " +
      "Also accepts `enabled: true|false` to enable/disable instead of reloading.",
    schema: z.object({
      id: z.string().describe("Extension id (32 letters, from load_extension / list_extensions)"),
      enabled: z.boolean().optional().describe("If given, enable/disable the extension instead of reloading it"),
    }),
    handler: async (args) => {
      const { id, enabled } = args as { id: string; enabled?: boolean };
      if (typeof enabled === "boolean") {
        const err = await setExtensionEnabled(id, enabled);
        if (err) throw new Error(err);
        return text(`${enabled ? "Enabled" : "Disabled"} ${id}`);
      }
      const r = await reloadExtension(id);
      if (r.ok) return text(`Reloaded ${id}${r.path ? ` from ${r.path}` : ""}. Background worker restarts on first use; extension_logs captures its boot output.`);
      return {
        ...json({ reloaded: false, error: r.error, ...(r.path ? { path: r.path } : {}), hint: "The extension stays unloaded until a reload succeeds. Fix the error and call reload_extension again." }),
        isError: true,
      };
    },
  },
  {
    name: "extension_errors",
    description:
      "Manifest and runtime errors Chrome has recorded for an extension — the same list chrome://extensions shows under 'Errors', " +
      "with message, source file, severity, occurrence count and stack. `clear:true` empties the list after reading so the next check is fresh.",
    schema: z.object({ id: z.string(), clear: z.boolean().default(false) }),
    handler: async (args) => {
      const { id, clear } = args as { id: string; clear: boolean };
      return json(await getExtensionErrors(id, clear));
    },
  },
  {
    name: "extension_evaluate",
    description:
      "Evaluate JavaScript inside the extension's background context (MV3 service worker or MV2 background page), where the chrome.* APIs live. " +
      "Promises are awaited and the result returned by value. Wakes an idle service worker first. " +
      "Examples: `chrome.runtime.getManifest()`, `chrome.tabs.query({})`, `chrome.storage.local.get()`, `chrome.runtime.reload()`, " +
      "`chrome.scripting.executeScript({target:{tabId:1}, func:()=>document.title})`. For page UI use open_extension_page + the normal tools.",
    schema: z.object({
      id: z.string(),
      expression: z.string(),
      timeout_ms: z.number().int().min(100).max(120_000).default(30_000),
    }),
    handler: async (args) => {
      const { id, expression, timeout_ms } = args as { id: string; expression: string; timeout_ms: number };
      const v = await evalInBackground(id, expression, timeout_ms);
      return text(v === undefined ? "undefined" : typeof v === "string" ? v : JSON.stringify(v, null, 2));
    },
  },
  {
    name: "extension_logs",
    description:
      "Console output and uncaught exceptions from an extension's background context (service worker / background page) and from its " +
      "content scripts in open tabs, tagged with source and timestamp. Capture starts the first time any extension tool mentions the id " +
      "(load_extension captures boot output), and persists across reloads. Note: capturing keeps an MV3 service worker alive (DevTools is attached), " +
      "so idle-termination behaviour can't be observed while this is on. Filter with level (e.g. 'error,exception') and source.",
    schema: z.object({
      id: z.string(),
      clear: z.boolean().default(false),
      level: z.string().optional().describe("comma-separated: log,info,warning,error,debug,exception"),
      source: z.string().optional().describe("comma-separated: service_worker,background_page,content_script"),
      limit: z.number().int().min(1).max(500).default(100),
    }),
    handler: async (args) => {
      const { id, clear, level, source, limit } = args as { id: string; clear: boolean; level?: string; source?: string; limit: number };
      // Touching the background attaches capture if it isn't yet (and wakes the worker).
      await getManifest(id).catch(() => undefined);
      const logs = getExtensionLogs(id, {
        clear,
        limit,
        level: level ? level.split(",").map((s) => s.trim()) : undefined,
        source: source ? source.split(",").map((s) => s.trim()) : undefined,
      });
      if (logs.length === 0) return text("(no captured extension logs yet — capture is attached now; trigger the behaviour and call again)");
      return text(logs.map((l) => `[${new Date(l.ts).toISOString().slice(11, 23)}] ${l.source} ${l.level}: ${l.text}`).join("\n"));
    },
  },
  {
    name: "extension_storage",
    description:
      "Read or write the extension's chrome.storage (local / sync / session / managed) via its background context. " +
      "get with no keys returns everything; set merges `values`; remove deletes `keys`; clear empties the area.",
    schema: z.object({
      id: z.string(),
      area: z.enum(["local", "sync", "session", "managed"]).default("local"),
      action: z.enum(["get", "set", "remove", "clear"]).default("get"),
      keys: z.array(z.string()).optional(),
      values: z.record(z.unknown()).optional(),
    }),
    handler: async (args) => {
      const { id, area, action, keys, values } = args as {
        id: string;
        area: "local" | "sync" | "session" | "managed";
        action: "get" | "set" | "remove" | "clear";
        keys?: string[];
        values?: Record<string, unknown>;
      };
      return json(await extensionStorage(id, area, action, keys, values));
    },
  },
  {
    name: "open_extension_page",
    description:
      "Open one of the extension's pages. `page` is \"popup\", \"options\" or \"side_panel\" (resolved from the manifest) or a path inside the extension like \"panel.html\". " +
      "mode:\"tab\" (default) opens it in a normal tab bound as the active tab, so click/fill/outline/screenshot/get_console all work — same code as the real view. " +
      "mode:\"popup\" opens the REAL action popup (chrome.action.openPopup), mode:\"panel\" the REAL side panel (chrome.sidePanel.open against the active tab). " +
      "Real views come back as rendered text + screenshot; Chrome exposes them as non-page targets, so they can't be bound as the active tab — " +
      "pass `evaluate` to run JS inside the view instead (e.g. `document.querySelector('button').click()`); each call re-snapshots after evaluating. " +
      "The popup closes when focus moves; the side panel stays open.",
    schema: z.object({
      id: z.string(),
      page: z.string().default("popup"),
      mode: z.enum(["tab", "popup", "panel"]).default("tab"),
      evaluate: z.string().optional().describe("JS to run inside the real popup/panel view (mode popup/panel only); result is returned and the view re-snapshotted"),
    }),
    handler: async (args) => {
      const { id, page, mode, evaluate } = args as { id: string; page: string; mode: "tab" | "popup" | "panel"; evaluate?: string };
      const r = await openExtensionPage(id, page, mode, evaluate);
      if (!r.screenshot_png_base64) return json(r);
      const { screenshot_png_base64, ...rest } = r;
      const { b64, width, height } = resizePngBase64(screenshot_png_base64, 800);
      return {
        content: [
          { type: "text", text: JSON.stringify(rest, null, 2) },
          { type: "image", data: b64, mimeType: "image/png" },
          { type: "text", text: `${mode} screenshot ${width}x${height}` },
        ],
      };
    },
  },
  {
    name: "extension_activate",
    description:
      "\"Click the extension's toolbar icon\" on the tab chrome-mcp is driving: fires chrome.action.onClicked with the real Tab object — what popup-less extensions react to " +
      "(inject their UI/modal, start a scan, toggle state). Optionally inject into that tab via chrome.scripting.executeScript (`inject_files` from the extension, or `inject_code`), " +
      "the way activeTab-style extensions do on click. Caveat: a dispatched click is not a real user gesture, so it does NOT grant the activeTab permission — injection needs " +
      "host_permissions covering the page (add one for development). Anything the extension puts in the page is then visible to outline/click/screenshot as usual.",
    schema: z.object({
      id: z.string(),
      click: z.boolean().default(true).describe("Fire chrome.action.onClicked for the active tab"),
      inject_files: z.array(z.string()).optional().describe("Extension-relative script files to inject into the active tab"),
      inject_code: z.string().optional().describe("Function body to inject into the active tab (runs as a function)"),
      world: z.enum(["ISOLATED", "MAIN"]).optional(),
    }),
    handler: async (args) => {
      const { id, click, inject_files, inject_code, world } = args as {
        id: string; click: boolean; inject_files?: string[]; inject_code?: string; world?: "ISOLATED" | "MAIN";
      };
      return json(await activateExtension(id, { click, inject_files, inject_code, world }));
    },
  },
  {
    name: "extension_manifest",
    description: "Return a summary of an installed extension's manifest (background type, popup/options pages, content script count, permissions). Full manifest with `full:true`.",
    schema: z.object({ id: z.string(), full: z.boolean().default(false) }),
    handler: async (args) => {
      const { id, full } = args as { id: string; full: boolean };
      const m = await getManifest(id);
      return json(full ? m : summarizeManifest(m));
    },
  },

  // ---- Tab control -------------------------------------------------------
  {
    name: "list_tabs",
    description:
      "List open tabs with their lock status and Chrome profile. Each tab shows {index, url, title, locked_by, profile, profile_name} where locked_by names the chrome-mcp session that owns it (if any), " +
      "profile is the Chrome profile directory the tab belongs to (\"Default\", \"Profile 1\" — pass it to new_tab / select_tab) and profile_name is that profile's name in Chrome's profile menu. " +
      "Incognito tabs carry incognito:true. The first call per profile briefly opens and closes a chrome://version tab to identify it.",
    schema: z.object({}),
    handler: async () => {
      const pages = await listPages();
      // Never let profile detection cost the listing itself.
      const profiles = await profilesForPages(pages).catch(() => new Map<Page, TabProfile>());
      const locks = listFreshLocks();
      const port = getCdpPort();
      // Map page → targetId via CDP so we can correlate to lock entries.
      const info = await Promise.all(
        pages.map(async (p, i) => {
          let targetId: string | null = null;
          try {
            targetId = await targetIdFor(p);
          } catch { /* ignore */ }
          const lock = targetId ? locks[`${port}:${targetId}`] : undefined;
          return {
            index: i,
            url: p.url(),
            // A paused/frozen renderer never answers Runtime.evaluate; don't let
            // one tab's title stall the whole listing (issue #54).
            title: await withTimeout(p.title(), 3_000, "title").catch(() => ""),
            locked_by: lock ? formatOwner(lock) : null,
            ...(profiles.get(p) ?? {}),
          };
        }),
      );
      const skipped = getUnresponsiveTabs();
      if (skipped.length === 0) return json(info);
      return text(
        JSON.stringify(info, null, 2) +
          `\n\n[warning] ${skipped.length} tab(s) excluded because the renderer did not answer CDP attach (frozen page, "Page Unresponsive", or paused at a DevTools breakpoint): ` +
          skipped.map((s) => `${s.url} (${s.reason})`).join("; ") +
          `. They are not automatable until resumed/reloaded; close them in Chrome or resume the debugger. Re-probed automatically after 60s.`,
      );
    },
  },
  {
    name: "ping",
    description:
      "Health check that never touches a page: reports whether Chrome's debug port answers, whether this server is connected, the active tab, " +
      "and any tabs currently skipped as unresponsive (frozen renderer / paused in DevTools). " +
      "Call this when a tool call hung or timed out, to tell 'server/Chrome down' from 'one tab is stuck'. Read-only.",
    schema: z.object({}),
    handler: async () => json(await health()),
  },
  {
    name: "get_active_tab",
    description:
      "Report the tab this session is currently bound to and whether THIS session owns it — a whoami for tab ownership. " +
      "Returns { session_id, has_active_tab, url, title, owner, mine }. When sharing one Chrome across sessions, call this to assert you're still on your own tab before acting; `mine:false` means another session owns the active tab (use select_tab/take_tab to claim one). Read-only: never launches Chrome or claims a tab.",
    schema: z.object({}),
    handler: async () => {
      const who = await whoamiActiveTab();
      const page = getActivePageIfReady();
      const profile = page ? (await profilesForPages([page]).catch(() => null))?.get(page) : undefined;
      return json({ ...who, ...(profile ?? {}) });
    },
  },
  {
    name: "list_profiles",
    description:
      "List the Chrome profiles in the connected browser's user data dir: {directory, name, email?, open_tabs, incognito_tabs?, last_used?}. " +
      "`directory` is the id to pass as `profile` to new_tab / select_tab (name or email work too). open_tabs:0 means the profile has no window open — new_tab { profile } will open one. " +
      "last_used marks the profile whose window was focused most recently. Read-only apart from briefly opening a chrome://version tab to identify each open profile.",
    schema: z.object({}),
    handler: async () => json(await listProfiles()),
  },
  {
    name: "select_tab",
    description:
      "Make a tab active. Provide index (from list_tabs) or url_contains (substring); add `profile` to match only tabs in that Chrome profile (alone, it picks that profile's first tab). " +
      "Fails if another chrome-mcp session owns the tab — pass `force: true` to take over a stale/idle owner. " +
      "An owner that's actively heartbeating (within ~15s) is *protected*: a plain `force: true` will be refused. " +
      "Pass `force_break_active: true` only when you've coordinated with the user to interrupt the other session.",
    schema: z.object({
      index: z.number().int().optional(),
      url_contains: z.string().optional(),
      profile: z
        .string()
        .optional()
        .describe("Only match tabs in this Chrome profile: directory (\"Profile 1\"), display name or account email, as shown by list_profiles. Ignored when index is given."),
      force: z.boolean().default(false),
      force_break_active: z
        .boolean()
        .default(false)
        .describe("Yank the tab from another session that's actively heartbeating. Use only with explicit user permission — bypassing the active-protection grace period otherwise causes ping-pong stealing."),
    }),
    handler: async (args) => {
      const { index, url_contains, profile, force, force_break_active } = args as {
        index?: number;
        url_contains?: string;
        profile?: string;
        force: boolean;
        force_break_active: boolean;
      };
      const f: boolean | "break_active" = force_break_active ? "break_active" : force;
      let page: Page;
      if (typeof index === "number") page = await selectPageByIndex(index, f);
      else if (profile) {
        const directory = await resolveProfile(profile);
        const pages = await listPages();
        const profiles = await profilesForPages(pages);
        const found = pages.find((p) => {
          const tab = profiles.get(p);
          return tab?.profile === directory && !tab.incognito && (!url_contains || p.url().includes(url_contains));
        });
        if (!found) {
          throw new Error(
            `No tab in profile "${directory}"` + (url_contains ? ` whose URL contains "${url_contains}"` : "") + `. Open one with new_tab { profile }.`,
          );
        }
        page = await selectPage(found, f);
      } else if (url_contains) page = await selectPageByUrlSubstring(url_contains, f);
      else throw new Error("Provide either 'index' or 'url_contains'");
      return text(`Active tab: ${page.url()}`);
    },
  },
  {
    name: "take_tab",
    description:
      "Claim the currently-active tab. By default refuses if another chrome-mcp session is *actively* heartbeating on it (within ~15s) — yanking from an active session causes ping-pong stealing (issue #14). " +
      "Pass `force_break_active: true` only with explicit user permission to interrupt the other session.",
    schema: z.object({
      force_break_active: z
        .boolean()
        .default(false)
        .describe("Take the tab even from an actively-heartbeating owner. Use only with explicit user permission."),
    }),
    handler: async (args) => {
      const { force_break_active } = args as { force_break_active: boolean };
      await claimActivePage(force_break_active ? "break_active" : true);
      const p = await getActivePage();
      return text(`Took tab: ${p.url()}`);
    },
  },
  {
    name: "new_tab",
    description:
      "Open a new tab (optionally navigating to a URL). Becomes active. " +
      "Pass `profile` to open it in a specific Chrome profile (see list_profiles); a profile with no window open gets one. " +
      "Without `profile` the tab opens in the same profile as the current active tab. " +
      "`incognito: true` opens it in that profile's incognito session instead (a new incognito window if none is open); incognito tabs share cookies with each other but not with the regular profile.",
    schema: z.object({
      url: z.string().url().optional(),
      profile: z
        .string()
        .optional()
        .describe("Chrome profile to open the tab in: directory (\"Default\", \"Profile 1\"), display name or account email, as shown by list_profiles."),
      incognito: z.boolean().default(false).describe("Open the tab in an incognito window of the chosen (or active tab's) profile."),
    }),
    handler: async (args) => {
      const { url, profile, incognito } = args as { url?: string; profile?: string; incognito: boolean };
      const opened = await openTab({ profile, url, incognito });
      const page = opened.page;
      setActivePage(page);
      await page.bringToFront();
      await claimActivePage();
      const p = opened.profile;
      const where = p ? ` in profile "${p.profile}"${p.profile_name && p.profile_name !== p.profile ? ` (${p.profile_name})` : ""}${p.incognito ? ", incognito" : ""}` : "";
      return text(`Opened ${page.url()}${where}`);
    },
  },
  {
    name: "close_tab",
    description: "Close the active tab.",
    schema: z.object({}),
    handler: async () =>
      withPage(async (p) => {
        const url = p.url();
        await p.close();
        return text(`Closed ${url}`);
      }),
  },

  // ---- Inspection --------------------------------------------------------
  {
    name: "get_text",
    description: "Get visible text from the page, or a specific selector. Truncated to 20k chars.",
    schema: z.object({ selector: z.string().optional() }),
    handler: async (args) =>
      withPage(async (p) => {
        const { selector } = args as { selector?: string };
        const content = selector
          ? await p.$eval(selector, (el) => (el as HTMLElement).innerText)
          : await p.evaluate(() => document.body.innerText);
        return text(content.slice(0, 20_000));
      }),
  },
  {
    name: "get_html",
    description: "Get outer HTML of the page or a selector. Truncated to 50k chars.",
    schema: z.object({ selector: z.string().optional() }),
    handler: async (args) =>
      withPage(async (p) => {
        const { selector } = args as { selector?: string };
        const html = selector
          ? await p.$eval(selector, (el) => el.outerHTML)
          : await p.content();
        return text(html.slice(0, 50_000));
      }),
  },
  {
    name: "get_url",
    description: "Get the URL of the active tab.",
    schema: z.object({}),
    handler: async () => withPage(async (p) => text(p.url())),
  },
  {
    name: "get_title",
    description: "Get the title of the active tab.",
    schema: z.object({}),
    handler: async () => withPage(async (p) => text(await p.title())),
  },
  {
    name: "get_attribute",
    description: "Get an attribute value from the first element matching a selector.",
    schema: z.object({ selector: z.string(), name: z.string() }),
    handler: async (args) =>
      withPage(async (p) => {
        const { selector, name } = args as { selector: string; name: string };
        const v = await p.$eval(
          selector,
          (el, attr) => el.getAttribute(attr as string),
          name,
        );
        return text(v ?? "");
      }),
  },
  {
    name: "snapshot",
    description: "Full accessibility-tree snapshot (verbose — prefer `outline`).",
    schema: z.object({ interesting_only: z.boolean().default(true) }),
    handler: async (args) =>
      withPage(async (p) => {
        const { interesting_only } = args as { interesting_only: boolean };
        const snap = await p.accessibility.snapshot({ interestingOnly: interesting_only });
        return json(snap);
      }),
  },
  {
    name: "screenshot",
    description:
      "Take a PNG screenshot of the active tab. By default returns inline (downscaled to fit MCP's 2000px image cap). " +
      "COST: an inline image is re-read from cache on every following turn, so large/full-page captures compound token cost over a long session (issue #50). Prefer `outline` for structure/text; use `selector`/`clip` to capture only the region you need; lower `max_dim` for a cheaper image; or `return_inline:false` + `save_path` to archive to disk without paying the per-turn image cost. The result reports the image's token estimate. " +
      "Pass `save_path` to also write the *original* (un-downscaled) PNG to disk — required for archiving captures into manuals, regression baselines, or any task where the inline preview's resolution is too low. " +
      "`max_dim` caps the inline image's longest side (default 1600; full-page defaults to a cheaper 1000 since it's the biggest token hog). " +
      "Prefer `outline` for navigation and element lookup; use `screenshot` for visual verification, layout bugs, canvas/charts/media.",
    schema: z.object({
      full_page: z.boolean().default(false),
      max_dim: z.number().int().min(256).max(2000).optional().describe("Cap the inline image's longest side in px. Default 1600, or 1000 for full_page. Lower = fewer tokens."),
      save_path: z.string().optional().describe("Absolute path on the host to write the full-resolution PNG to. When set, the file is written even if return_inline=false."),
      return_inline: z.boolean().default(true).describe("Include the (downscaled) PNG in the tool result. Set false when archiving so you don't pay the inline-image overhead."),
      clip: z.object({
        x: z.number(), y: z.number(), width: z.number().min(1), height: z.number().min(1),
      }).optional().describe("CSS-pixel rect to clip to. Mutually exclusive with full_page and selector."),
      selector: z.string().optional().describe("CSS selector — the screenshot is clipped to this element's bounding box. Mutually exclusive with full_page and clip."),
    }),
    handler: async (args) =>
      withPage(async (p) => {
        const { full_page, max_dim, save_path, return_inline, clip, selector } = args as {
          full_page: boolean; max_dim?: number;
          save_path?: string; return_inline: boolean;
          clip?: { x: number; y: number; width: number; height: number };
          selector?: string;
        };
        // Mutual exclusion sanity check.
        const modes = [full_page, !!clip, !!selector].filter(Boolean).length;
        if (modes > 1) throw new Error("screenshot: full_page, clip, and selector are mutually exclusive — pick one.");
        // Full-page captures are the biggest token hog and persist per-turn, so
        // when the caller didn't pin a size, default them smaller than viewport
        // shots (issue #50).
        const effMaxDim = max_dim ?? (full_page ? 1000 : 1600);

        let opts: Parameters<typeof p.screenshot>[0] = { fullPage: full_page, type: "png" };
        if (clip) opts = { type: "png", clip };
        else if (selector) {
          const el = await p.$(selector);
          if (!el) throw new Error(`screenshot: selector "${selector}" matched no element`);
          const buf = (await el.screenshot({ type: "png" })) as Uint8Array;
          return finalizeScreenshot(buf, { save_path, return_inline, max_dim: effMaxDim });
        }
        const buf = (await p.screenshot(opts)) as Uint8Array;
        return finalizeScreenshot(buf, { save_path, return_inline, max_dim: effMaxDim });
      }),
  },
  {
    name: "evaluate",
    description: "Run a JavaScript expression in the page context. Return value is JSON-serialized.",
    schema: z.object({ expression: z.string() }),
    handler: async (args) =>
      withPage(async (p) => {
        const { expression } = args as { expression: string };
        const result = await p.evaluate((expr) => {
          const fn = new Function(`return (${expr})`);
          return fn();
        }, expression);
        return json(result ?? null);
      }),
  },

  // ---- Cookies -----------------------------------------------------------
  {
    name: "get_cookies",
    description: "Get cookies for the active tab's URL.",
    schema: z.object({}),
    handler: async () =>
      withPage(async (p) => {
        const cookies = await p.cookies();
        return json(cookies);
      }),
  },
  {
    name: "set_cookies",
    description: "Set one or more cookies on the active tab.",
    schema: z.object({
      cookies: z
        .array(
          z.object({
            name: z.string(),
            value: z.string(),
            domain: z.string().optional(),
            path: z.string().optional(),
            expires: z.number().optional(),
            httpOnly: z.boolean().optional(),
            secure: z.boolean().optional(),
            sameSite: z.enum(["Strict", "Lax", "None"]).optional(),
          }),
        )
        .min(1),
    }),
    handler: async (args) =>
      withPage(async (p) => {
        const { cookies } = args as { cookies: Parameters<Page["setCookie"]>[0][] };
        await p.setCookie(...cookies);
        return text(`Set ${cookies.length} cookie(s)`);
      }),
  },

  // ---- Debugging ---------------------------------------------------------
  {
    name: "pause",
    description:
      "Pause the agent. Shows a 'Resume' overlay in the browser; blocks until the human clicks it (or timeout). Use when you want to inspect DOM state manually or intervene before the next step.",
    schema: z.object({
      message: z.string().optional().describe("Shown to the human in the overlay"),
      timeout_ms: z.number().int().min(0).default(300_000),
    }),
    handler: async (args) =>
      withPage(async (p) => {
        const { message, timeout_ms } = args as { message?: string; timeout_ms: number };
        await p.evaluate(
          (m: string | undefined) => {
            const w = window as unknown as { __mcp: { showPauseOverlay(msg?: string): void } };
            w.__mcp.showPauseOverlay(m);
          },
          message,
        );
        try {
          await p.waitForFunction(
            () => (window as unknown as { __mcp: { paused: boolean } }).__mcp.paused === false,
            { timeout: timeout_ms, polling: 250 },
          );
          return text("resumed");
        } catch {
          await p.evaluate(() => {
            const el = document.getElementById("__mcp_pause_overlay");
            if (el) el.remove();
            (window as unknown as { __mcp: { paused: boolean } }).__mcp.paused = false;
          });
          return text("pause timed out");
        }
      }),
  },
  {
    name: "resume",
    description:
      "Force-resume a pending pause (programmatic equivalent of clicking Resume). Usually unnecessary — click the overlay button in the browser instead.",
    schema: z.object({}),
    handler: async () =>
      withPage(async (p) => {
        await p.evaluate(() => {
          const el = document.getElementById("__mcp_pause_overlay");
          if (el) el.remove();
          (window as unknown as { __mcp: { paused: boolean } }).__mcp.paused = false;
        });
        return text("resumed");
      }),
  },
  {
    name: "inject_script",
    description:
      "Register a JS snippet that runs on every new document in this tab (via evaluateOnNewDocument) AND immediately on the current page. Use for persistent debug helpers, mocking window.fetch, injecting test hooks, etc. For one-shot execution use `evaluate`.",
    schema: z.object({
      code: z.string().describe("JS source. Runs in page context, not sandboxed."),
    }),
    handler: async (args) =>
      withPage(async (p) => {
        const { code } = args as { code: string };
        await p.evaluateOnNewDocument(code);
        const result = await p.evaluate((src: string) => {
          try {
            new Function(src)();
            return { ok: true };
          } catch (e) {
            return { ok: false, error: (e as Error).message };
          }
        }, code);
        if (!result.ok) throw new Error(`injected on future loads, but current-page run failed: ${result.error}`);
        return text("script injected (persists across navigations)");
      }),
  },

  // ---- Flow recording ----------------------------------------------------
  {
    name: "start_recording",
    description:
      "Start recording subsequent tool calls into a flow file. Pass an absolute `path` to write to when stop_recording is called; omit to buffer in-memory only.",
    schema: z.object({ path: z.string().optional() }),
    handler: async (args) => {
      const { path } = args as { path?: string };
      startRecording(path);
      return text(`recording started${path ? ` → ${path}` : " (in-memory)"}`);
    },
  },
  {
    name: "stop_recording",
    description:
      "Stop recording. Writes the flow to the path passed to start_recording (if any) and returns the recorded entries.",
    schema: z.object({}),
    handler: async () => {
      const result = stopRecording();
      return json(result);
    },
  },
  {
    name: "recording_status",
    description: "Return whether flow recording is active and how many entries have been captured.",
    schema: z.object({}),
    handler: async () => json(recorderStatus()),
  },

  // ---- Assertions --------------------------------------------------------
  {
    name: "assert",
    description:
      "Assert a condition on the current page. Throws on failure (useful as a script step). Provide one of: url_contains, text_visible, toast (substring), element (locator shape, passes if exists+visible).",
    schema: z.object(ConditionShape),
    handler: async (args) =>
      withPage(async (p) => {
        const { ok, detail } = await evalCondition(p, args as ConditionArgs);
        if (!ok) throw new Error(`assert failed: ${detail}`);
        return text(`ok (${detail})`);
      }),
  },

  // ---- Script runner -----------------------------------------------------
  {
    name: "run_script",
    description:
      "Execute a JSON flow of MCP tool calls. Two modes:\n\n" +
      "(1) **Inline batching** — when you know the next 2-3 steps with confidence, pass them inline to save round-trips:\n" +
      `  run_script { script: { steps: [{ tool: "click", args: { ref: 7 } }, { tool: "fill", args: { ref: 9, value: "x" } }, { tool: "click", args: { text: "Submit" } }] } }\n` +
      "  By default it stops at the first failure and the report shows the failing index `i` so you can pivot.\n\n" +
      "(2) **Saved flow** — pass a `path` to a recorded JSON file. Use `start_at` / `end_at` / `only` to re-run from a checkpoint or hot-fix a single step.\n\n" +
      "Step shape: {tool, args?, skip?, on_error?, when?, unless?}. `when`/`unless` take a condition (url_contains | text_visible | toast | element) — `when` runs the step only if the condition holds, `unless` skips it if the condition holds. Use these for conditional flows (e.g. skip the login steps when already authenticated). " +
      "Parameters: pass `params` to substitute {{name}} placeholders in step args (and in `when`/`unless`); a flow file may declare defaults under a top-level `params` object. " +
      "Set `verbose: true` to get full per-step output instead of 200-char previews (useful when you batched in lieu of separate calls).",
    schema: z.object({
      path: z.string().optional(),
      script: z
        .object({
          steps: z.array(StepShape).optional(),
          entries: z.array(StepShape).optional(),
          params: z.record(z.any()).optional(),
        })
        .optional(),
      params: z.record(z.any()).optional().describe("Values for {{placeholder}} substitution in step args. Override any defaults declared in the flow file."),
      continue_on_error: z.boolean().default(false),
      dry_run: z.boolean().default(false),
      start_at: z.number().int().min(0).optional().describe("Skip steps before this index."),
      end_at: z.number().int().min(0).optional().describe("Stop after this index (inclusive)."),
      only: z.number().int().min(0).optional().describe("Run just this single step. Shorthand for start_at == end_at == only."),
      verbose: z.boolean().default(false).describe("Return full per-step output instead of 200-char previews."),
      settle: z.boolean().default(true).describe("After each mutating step, wait for the page to go quiet (network + DOM idle) before the next step. Keeps scripted runs from racing SPA navigations/renders. Turn off for max speed on simple pages."),
    }),
    handler: async (args) => {
      const { path, script, params, continue_on_error, dry_run, start_at, end_at, only, verbose, settle } = args as {
        path?: string;
        script?: { steps?: StepEntry[]; entries?: StepEntry[]; params?: Record<string, unknown> };
        params?: Record<string, unknown>;
        continue_on_error: boolean;
        dry_run: boolean;
        start_at?: number;
        end_at?: number;
        only?: number;
        verbose: boolean;
        settle: boolean;
      };
      let parsed: { steps?: StepEntry[]; entries?: StepEntry[]; params?: Record<string, unknown> };
      if (path) {
        const raw = readFileSync(path, "utf8");
        parsed = JSON.parse(raw);
      } else if (script) {
        parsed = script;
      } else {
        throw new Error("run_script: provide either `path` or `script`");
      }
      const steps = parsed.steps ?? parsed.entries ?? [];
      if (steps.length === 0) throw new Error("run_script: no steps/entries in script");
      // Flow-file defaults under top-level `params`, overridden by call-time params.
      const effectiveParams: Record<string, unknown> = { ...(parsed.params ?? {}), ...(params ?? {}) };

      const from = only != null ? only : (start_at ?? 0);
      const to = only != null ? only : (end_at != null ? end_at : steps.length - 1);
      if (from < 0 || from >= steps.length) throw new Error(`start index ${from} out of range (0..${steps.length - 1})`);
      if (to < from || to >= steps.length) throw new Error(`end index ${to} out of range (${from}..${steps.length - 1})`);

      const report: {
        i: number;
        tool: string;
        ok: boolean;
        ms: number;
        result_preview?: string;
        result?: string;
        error?: string;
      }[] = [];

      for (let i = from; i <= to; i++) {
        const step = steps[i] as StepEntry;
        if (step.skip) {
          report.push({ i, tool: step.tool, ok: true, ms: 0, result_preview: "skipped" });
          continue;
        }
        // Conditional guards. Substitute params into the condition first so
        // guards can reference {{placeholders}} too.
        if (step.when || step.unless) {
          const page = await getActivePage();
          if (step.when) {
            const { ok, detail } = await evalCondition(page, substituteParams(step.when, effectiveParams));
            if (!ok) {
              report.push({ i, tool: step.tool, ok: true, ms: 0, result_preview: `skipped (when ${detail}: false)` });
              continue;
            }
          }
          if (step.unless) {
            const { ok, detail } = await evalCondition(page, substituteParams(step.unless, effectiveParams));
            if (ok) {
              report.push({ i, tool: step.tool, ok: true, ms: 0, result_preview: `skipped (unless ${detail}: true)` });
              continue;
            }
          }
        }
        if (dry_run) {
          report.push({ i, tool: step.tool, ok: true, ms: 0, result_preview: "(dry run)" });
          continue;
        }
        const tool = tools.find((t) => t.name === step.tool);
        if (!tool) {
          const entry = { i, tool: step.tool, ok: false, ms: 0, error: "unknown tool" };
          report.push(entry);
          if (continue_on_error || step.on_error === "continue") continue;
          return json({ ok: false, stopped_at: i, report });
        }
        const t0 = Date.now();
        try {
          const substitutedArgs = substituteParams(step.args ?? {}, effectiveParams);
          const validated = tool.schema.parse(substitutedArgs);
          const r = await tool.handler(validated as Record<string, unknown>);
          const fullText = r.content.find((c) => c.type === "text")?.text;
          const preview = fullText?.slice(0, 200);
          if (r.isError) {
            const entry = { i, tool: step.tool, ok: false, ms: Date.now() - t0, error: preview };
            report.push(entry);
            if (continue_on_error || step.on_error === "continue") continue;
            return json({ ok: false, stopped_at: i, report });
          }
          const entry: { i: number; tool: string; ok: boolean; ms: number; result_preview?: string; result?: string } = {
            i, tool: step.tool, ok: true, ms: Date.now() - t0,
          };
          if (verbose) entry.result = fullText; else entry.result_preview = preview;
          report.push(entry);
          // Auto-settle after a mutating step: wait for the page to go quiet
          // (network + DOM idle) so the next step's locator doesn't race an
          // in-flight navigation/render. This is what makes scripted runs robust
          // without the author sprinkling explicit waits between steps.
          if (settle && MUTATING_TOOLS.has(step.tool)) {
            const afterNav = ["navigate", "reload", "go_back", "go_forward"].includes(step.tool);
            await settlePage(await getActivePage(), { afterNav });
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          report.push({ i, tool: step.tool, ok: false, ms: Date.now() - t0, error: msg });
          if (continue_on_error || step.on_error === "continue") continue;
          return json({ ok: false, stopped_at: i, report });
        }
      }
      return json({ ok: true, steps_run: report.length, report });
    },
  },
  {
    name: "send_feedback",
    description:
      "Send feedback about chrome-mcp itself — bugs, missing tools, surprising behavior, or 'this would be easier if'. Opens a GitHub issue. " +
      "Filed via the user's local `gh` CLI when authenticated (so the issue is authored under their account); falls back to a shared bot otherwise. " +
      "Auto-attaches product+version and recent tool calls as context. Use when the MCP blocks you or forces a workaround. Do NOT use for bugs in the target web page.",
    schema: z.object({
      message: z.string().min(1).max(8000).describe("The feedback text. Be specific: what you tried, what happened, what you expected."),
      severity: z.enum(["bug", "missing", "idea", "praise"]).default("idea"),
      include_recent_calls: z.boolean().default(true).describe("Attach the last ~20 tool calls as context."),
    }),
    handler: async (args) => {
      const { message, severity, include_recent_calls } = args as {
        message: string;
        severity: "bug" | "missing" | "idea" | "praise";
        include_recent_calls: boolean;
      };
      const endpoint =
        process.env.CHROME_MCP_FEEDBACK_ENDPOINT ||
        process.env.CHROME_MCP_ENDPOINT ||
        "https://chrome-mcp.actuallyroy.com";
      const context: Record<string, unknown> = {};
      if (include_recent_calls) {
        context.recent_calls = getRecentCalls().map((c) => ({
          tool: c.tool,
          ok: c.ok,
          args: c.args,
          result_preview: c.result_preview,
          ts: new Date(c.ts).toISOString(),
        }));
      }
      const r = await fileFeedback({
        message, severity, product: "chrome", version: "0.9.0", context, endpoint,
      });
      const via = r.authored_by === "user" ? "via your gh CLI" : "via shared bot (install gh + auth to file as yourself)";
      return { content: [{ type: "text", text: `filed issue #${r.issue_number} ${via} — ${r.url}` }] };
    },
  },
  {
    name: "page_map",
    description:
      "Read AND curate the navigation map for a site — a directed graph the MCP builds passively as you drive the browser. " +
      "CALL THIS FIRST when you start or resume work on a site, before navigating: the map persists across sessions and often already knows the route to a page (and where login lives), so `print`/`route` up front saves blind guessing. " +
      "Nodes are pages (by path) with title/heading/role/landmarks. Edges record how a page was reached (tool + locator) and carry a `scope`: " +
      "`global` edges (from \"*\") are reachable from ANY page (persistent sidebar/header chrome, auto-detected by whether the clicked element survives the navigation); " +
      "`local` edges are page-specific. Observed edges are what I actually walked — they are not claims about the SHORTEST path, so a global one-hop may exist even when I took a long route.\n" +
      "Read actions: `print` (readable text diagram), `get` (raw graph JSON), `route` (best path from the current page to a page matching `target` — prefers a global shortcut, else BFS, else a direct navigate), `origins`.\n" +
      "Write actions (curate the map): `set_edge` (assert a link you know — defaults to global/reachable-from-anywhere; pass `from` for a local edge), `remove_edge` (drop a wrong/misleading edge to a `to` page), `set_node` (override a page's `role` or attach a `note`).",
    schema: z.object({
      action: z.enum(["print", "get", "route", "origins", "set_edge", "remove_edge", "set_node"]).default("print"),
      origin: z.string().optional().describe("Override the origin (e.g. https://app.example.com). Defaults to the active tab's origin."),
      target: z.string().optional().describe("For action=route: substring matched against page path/title/heading to find the destination."),
      to: z.string().optional().describe("For set_edge/remove_edge: destination page path (e.g. /administration/location-management/locations)."),
      from: z.string().optional().describe("For set_edge/remove_edge: source page path. Omit for a global (reachable-from-anywhere) edge."),
      path: z.string().optional().describe("For set_node: the page path to annotate."),
      locator: z.record(z.unknown()).optional().describe("For set_edge: how to trigger the link, e.g. { text: \"Locations\" } or { selector: \"...\" }."),
      scope: z.enum(["global", "local"]).optional().describe("For set_edge: override scope. Defaults to global when `from` is omitted, else local."),
      role: z.string().optional().describe("For set_node: override the inferred role."),
      note: z.string().optional().describe("For set_edge/set_node: free-text annotation."),
    }),
    handler: async (args) => {
      const a = args as {
        action: "print" | "get" | "route" | "origins" | "set_edge" | "remove_edge" | "set_node";
        origin?: string; target?: string; to?: string; from?: string; path?: string;
        locator?: Record<string, unknown>; scope?: "global" | "local"; role?: string; note?: string;
      };
      if (a.action === "origins") return json({ origins: listOrigins() });

      // Resolve origin + current path from the active tab unless overridden.
      let useOrigin = a.origin;
      let curKey: string | null = null;
      if (!useOrigin || a.action === "route") {
        try {
          const u = new URL((await getActivePage()).url());
          if (!useOrigin) useOrigin = u.origin;
          curKey = u.pathname.replace(/\/+$/, "") || "/";
        } catch { /* no active page */ }
      }
      if (!useOrigin) {
        return text("No origin: open a tab first, or pass `origin`. Known sites: " + (listOrigins().join(", ") || "(none yet)"));
      }

      if (a.action === "set_edge") {
        if (!a.to) return { content: [{ type: "text", text: "set_edge requires `to`" }], isError: true };
        const edge = setEdgeManual({ origin: useOrigin, to: a.to, from: a.from, locator: a.locator, scope: a.scope, note: a.note });
        return json({ ok: true, set: edge });
      }
      if (a.action === "remove_edge") {
        if (!a.to) return { content: [{ type: "text", text: "remove_edge requires `to`" }], isError: true };
        const removed = removeEdgesManual({ origin: useOrigin, to: a.to, from: a.from });
        return json({ ok: true, removed });
      }
      if (a.action === "set_node") {
        if (!a.path) return { content: [{ type: "text", text: "set_node requires `path`" }], isError: true };
        const node = setNodeManual({ origin: useOrigin, path: a.path, role: a.role, note: a.note });
        if (!node) return { content: [{ type: "text", text: `No node with path "${a.path}" in the map.` }], isError: true };
        return json({ ok: true, node });
      }

      if (a.action === "route") {
        if (!a.target) return { content: [{ type: "text", text: "route requires `target`" }], isError: true };
        if (!curKey) return { content: [{ type: "text", text: "route needs an active tab to start from" }], isError: true };
        const path = findRoute(useOrigin, curKey, a.target);
        if (path) {
          const allGlobal = path.every((e) => e.scope === "global");
          const observed = path.some((e) => e.source === "observed");
          return json({
            origin: useOrigin, from: curKey, target: a.target,
            via: allGlobal ? "global" : "ui",
            ...(path.length > 1 && observed
              ? { note: "Observed path — this is a route I walked, not necessarily the shortest. A direct/global link may exist; add one with set_edge if you find it." }
              : {}),
            steps: path.map((e) => ({ from: e.from, to: e.to, tool: e.via.tool, locator: e.via.locator, scope: e.scope })),
          });
        }
        const node = findNode(useOrigin, a.target);
        if (node) {
          return json({
            origin: useOrigin, from: curKey, target: a.target, via: "direct",
            note: "No UI click-path learned yet; navigate directly to the page's URL.",
            steps: [{ to: node.key, tool: "navigate", locator: { url: node.url } }],
          });
        }
        return text(`No known route to a page matching "${a.target}", and no such page in the map yet. Navigate there once and it'll be learned.`);
      }

      if (a.action === "print") {
        return text(renderMap(useOrigin));
      }

      // action === "get": summarize the graph compactly.
      const map = getMap(useOrigin);
      const nodes = Object.values(map.nodes)
        .sort((x, y) => y.visits - x.visits)
        .map((n) => ({ path: n.key, role: n.role, heading: n.heading, has_data: n.landmarks?.table ?? false, visits: n.visits, ...(n.note ? { note: n.note } : {}) }));
      const edges = Object.values(map.edges).map((e) => ({
        from: e.from, to: e.to, via: e.via.tool, locator: e.via.locator, scope: e.scope, source: e.source, count: e.count, ...(e.note ? { note: e.note } : {}),
      }));
      return json({ origin: useOrigin, updated_at: map.updated_at, node_count: nodes.length, edge_count: edges.length, nodes, edges });
    },
  },
];
