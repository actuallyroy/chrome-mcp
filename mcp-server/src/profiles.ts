// Chrome profile awareness: which profile each tab belongs to, and opening a
// tab in a chosen profile.
//
// One Chrome process (one --user-data-dir) can have several profiles open at
// once ("Default", "Profile 1", ...). Over CDP each loaded profile is a browser
// context, and every target carries its browserContextId — but CDP offers no
// way to turn that id into a profile, and Target.createTarget only accepts the
// "default" context (whichever profile's window the user touched last) or
// contexts CDP itself created. Both verified against Chrome 159:
//
//   Target.getBrowserContexts -> { browserContextIds: [], defaultBrowserContextId }
//   Target.createTarget { browserContextId: <another profile's id> }
//     -> "Failed to find browser context with id ..."
//
// So:
//  - context -> profile is learned by opening a short-lived tab in that context
//    and reading chrome://version (Profile Path). The answer is cached for the
//    life of the connection, so each profile costs one tab flash.
//  - a tab is put into a context by window.open() from a page already in it
//    (run in an isolated world, so the page's own scripts are not involved).
//  - a profile with no open tab is reached by re-invoking the Chrome binary
//    with --profile-directory; the running instance picks that up and opens a
//    window in that profile.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Browser, CDPSession, Page } from "puppeteer-core";
import { getActivePageIfReady, getBrowser, getBrowserURL, listPages, targetIdFor, withTimeout } from "./browser.js";

const STEP_MS = 5_000;
// The relaunch goes through Chrome's process singleton and may have to load a
// profile from disk and open a window for it.
const SPAWN_WAIT_MS = 15_000;
// Don't flash another probe tab on every list_tabs for a context that could
// not be identified (e.g. its only tab is frozen).
const PROBE_RETRY_MS = 60_000;

type ContextInfo = { path: string; directory: string; incognito: boolean };

export type TabProfile = {
  /** Profile directory name ("Default", "Profile 1") — the stable id; pass it to new_tab / select_tab. */
  profile: string;
  /** Name shown in Chrome's profile menu, when the user data dir is readable. */
  profile_name?: string;
  incognito?: true;
};

type ProfileEntry = { directory: string; name: string; email?: string };

type State = {
  browser: Browser;
  session: CDPSession;
  contexts: Map<string, ContextInfo>;
  failed: Map<string, number>;
  openerSessions: WeakMap<Page, CDPSession>;
  userDataDir: string | null;
  executablePath: string | null;
};
let state: State | null = null;

// Context ids are per Chrome run, so everything is dropped on reconnect.
async function getState(): Promise<State> {
  const browser = await getBrowser();
  if (state && state.browser === browser) return state;
  state = {
    browser,
    // Never detached — see getBrowserSession in extensions.ts.
    session: await browser.target().createCDPSession(),
    contexts: new Map(),
    failed: new Map(),
    openerSessions: new WeakMap(),
    userDataDir: null,
    executablePath: null,
  };
  return state;
}

// Probes open tabs; two tool calls racing must not probe the same context twice.
let chain: Promise<unknown> = Promise.resolve();
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const run = chain.then(fn, fn);
  chain = run.catch(() => {});
  return run;
}

const send = (s: CDPSession, method: string, params?: object) =>
  withTimeout(
    (s as unknown as { send(m: string, p?: object): Promise<unknown> }).send(method, params),
    STEP_MS,
    method,
  );

const idOf = (t: unknown) => (t as { _targetId?: string })._targetId;

async function contextIdsByTarget(st: State): Promise<Map<string, string>> {
  const { targetInfos } = (await send(st.session, "Target.getTargets")) as {
    targetInfos: { targetId: string; browserContextId?: string }[];
  };
  const out = new Map<string, string>();
  for (const t of targetInfos) if (t.browserContextId) out.set(t.targetId, t.browserContextId);
  return out;
}

async function defaultContextId(st: State): Promise<string | null> {
  try {
    const r = (await send(st.session, "Target.getBrowserContexts")) as { defaultBrowserContextId?: string };
    return r.defaultBrowserContextId ?? null;
  } catch {
    return null;
  }
}

async function pageForTarget(st: State, match: (t: { url(): string }) => boolean, timeout: number, label: string): Promise<Page> {
  const target = await st.browser.waitForTarget(match, { timeout });
  const page = await withTimeout(target.page(), STEP_MS, `attach ${label}`);
  if (!page) throw new Error(`could not attach to ${label}`);
  return page;
}

// Open a tab in the same browser context (= profile, or incognito session) as
// `opener`. The new tab has no window.opener and sits at about:blank#<marker>;
// callers navigate it or call settleBlank.
async function openTabFrom(st: State, opener: Page): Promise<Page> {
  const marker = `about:blank#chrome-mcp-${randomBytes(6).toString("hex")}`;
  let cs = st.openerSessions.get(opener);
  if (!cs) {
    // Kept, not detached: puppeteer drops a target from browser.targets() when
    // one of its sessions detaches (see targetIdFor in browser.ts).
    cs = await withTimeout(opener.createCDPSession(), STEP_MS, "attach opener tab");
    st.openerSessions.set(opener, cs);
  }
  const { frameTree } = (await send(cs, "Page.getFrameTree")) as { frameTree: { frame: { id: string } } };
  const { executionContextId } = (await send(cs, "Page.createIsolatedWorld", {
    frameId: frameTree.frame.id,
    worldName: "__chrome_mcp_profiles",
  })) as { executionContextId: number };
  // userGesture gets past the popup blocker; "noopener" alone still yields a
  // tab, not a popup window.
  await send(cs, "Runtime.evaluate", {
    expression: `window.open(${JSON.stringify(marker)}, "_blank", "noopener"); 0`,
    contextId: executionContextId,
    userGesture: true,
  });
  return pageForTarget(st, (t) => t.url() === marker, STEP_MS, "new tab");
}

// Drop the marker fragment (no extra history entry) from a tab that is staying
// blank. Not done before a real navigation: the late same-document navigation
// event can overwrite the URL puppeteer reports for the page.
async function settleBlank(page: Page): Promise<void> {
  if (!page.url().startsWith("about:blank#chrome-mcp-")) return;
  await withTimeout(page.evaluate(() => location.replace("about:blank")), STEP_MS, "clear marker").catch(() => {});
  // Let puppeteer catch up so page.url() no longer shows the marker.
  for (let i = 0; i < 20 && page.url() !== "about:blank"; i++) await new Promise((r) => setTimeout(r, 25));
}

function splitProfilePath(path: string): { userDataDir: string; directory: string } {
  const m = /^(.*)[\\/]([^\\/]+)$/.exec(path);
  return m ? { userDataDir: m[1], directory: m[2] } : { userDataDir: "", directory: path };
}

// Read chrome://version in `page` (a tab we own) and record what it says about
// the context the tab lives in.
async function identify(st: State, page: Page, contextId: string, checkIncognito: boolean): Promise<void> {
  await withTimeout(page.goto("chrome://version", { waitUntil: "domcontentloaded" }), STEP_MS, "open chrome://version");
  await page.waitForFunction(() => !!document.querySelector("#profile_path")?.textContent?.trim(), { timeout: STEP_MS });
  const v = await withTimeout(
    page.evaluate(() => ({
      path: document.querySelector("#profile_path")?.textContent?.trim() ?? "",
      exe: document.querySelector("#executable_path")?.textContent?.trim() ?? "",
    })),
    STEP_MS,
    "read chrome://version",
  );
  if (!v.path) throw new Error("chrome://version did not report a profile path");
  const { userDataDir, directory } = splitProfilePath(v.path);
  // An incognito window reports its parent profile's path. The one tell that
  // does not depend on locale: chrome://newtab stays put in incognito, while a
  // regular profile redirects it (new-tab-page, a third-party NTP, an extension).
  let incognito = false;
  if (checkIncognito) {
    try {
      await withTimeout(page.goto("chrome://newtab", { waitUntil: "domcontentloaded" }), STEP_MS, "open chrome://newtab");
      incognito = page.url() === "chrome://newtab/";
    } catch { /* leave as regular */ }
  }
  st.contexts.set(contextId, { path: v.path, directory, incognito });
  st.failed.delete(contextId);
  if (userDataDir) st.userDataDir = userDataDir;
  if (v.exe) st.executablePath = v.exe;
}

// Make sure every context in `wanted` is identified (or recently known to be
// unidentifiable). `wanted` maps a context id to tabs living in it.
async function identifyContexts(st: State, wanted: Map<string, Page[]>): Promise<void> {
  const now = Date.now();
  const unknown = [...wanted.keys()].filter(
    (id) => !st.contexts.has(id) && now - (st.failed.get(id) ?? 0) > PROBE_RETRY_MS,
  );
  if (unknown.length === 0) return;

  // The default context is the only one CDP can open a tab in directly, and it
  // can do so in the background. Chrome's default context is always a regular
  // profile, so no incognito check there. Which context is "default" moves
  // with window focus, so file the answer under where the tab actually landed.
  if (unknown.includes((await defaultContextId(st)) ?? "")) {
    let page: Page | undefined;
    try {
      const { targetId } = (await send(st.session, "Target.createTarget", {
        url: "about:blank",
        background: true,
      })) as { targetId: string };
      page = await pageForTarget(st, (t) => idOf(t) === targetId, STEP_MS, "probe tab");
      const landed = (await contextIdsByTarget(st)).get(targetId);
      if (landed) await identify(st, page, landed, false);
    } catch { /* fall through to the per-context path */ } finally {
      await page?.close().catch(() => {});
    }
  }

  for (const id of unknown) {
    if (st.contexts.has(id)) continue;
    for (const opener of wanted.get(id) ?? []) {
      let page: Page | undefined;
      try {
        page = await openTabFrom(st, opener);
        // Belt and braces: only trust the answer if the tab is where we meant.
        const landed = (await contextIdsByTarget(st)).get(await targetIdFor(page));
        if (landed !== id) continue;
        await identify(st, page, id, true);
        break;
      } catch { /* frozen / closed opener: try the next tab in this context */ } finally {
        await page?.close().catch(() => {});
      }
    }
    if (!st.contexts.has(id)) st.failed.set(id, Date.now());
  }
}

function readProfileEntries(st: State): ProfileEntry[] {
  if (!st.userDataDir) return [];
  try {
    const local = JSON.parse(readFileSync(join(st.userDataDir, "Local State"), "utf8")) as {
      profile?: { info_cache?: Record<string, { name?: string; user_name?: string }> };
    };
    return Object.entries(local.profile?.info_cache ?? {}).map(([directory, v]) => ({
      directory,
      name: v.name || directory,
      ...(v.user_name ? { email: v.user_name } : {}),
    }));
  } catch {
    // Chrome on another machine, or a path we cannot read: directory names only.
    return [];
  }
}

function label(info: ContextInfo, entries: ProfileEntry[]): TabProfile {
  const entry = entries.find((e) => e.directory === info.directory);
  return {
    profile: info.directory,
    ...(entry ? { profile_name: entry.name } : {}),
    ...(info.incognito ? { incognito: true as const } : {}),
  };
}

async function contextsOf(st: State, pages: Page[]): Promise<Map<Page, string>> {
  const ctxByTarget = await contextIdsByTarget(st);
  const out = new Map<Page, string>();
  await Promise.all(
    pages.map(async (p) => {
      try {
        const ctx = ctxByTarget.get(await targetIdFor(p));
        if (ctx) out.set(p, ctx);
      } catch { /* tab closed mid-scan */ }
    }),
  );
  return out;
}

function groupByContext(ctxOf: Map<Page, string>): Map<string, Page[]> {
  const groups = new Map<string, Page[]>();
  for (const [page, ctx] of ctxOf) groups.set(ctx, [...(groups.get(ctx) ?? []), page]);
  return groups;
}

/** The profile each of `pages` belongs to. Tabs whose profile could not be determined are absent. */
export async function profilesForPages(pages: Page[]): Promise<Map<Page, TabProfile>> {
  const st = await getState();
  const ctxOf = await contextsOf(st, pages);
  await serial(() => identifyContexts(st, groupByContext(ctxOf)));
  const entries = readProfileEntries(st);
  const out = new Map<Page, TabProfile>();
  for (const [page, ctx] of ctxOf) {
    const info = st.contexts.get(ctx);
    if (info) out.set(page, label(info, entries));
  }
  return out;
}

// Learn the user data dir / executable even when no tab needs labelling.
async function ensureBrowserFacts(st: State): Promise<void> {
  if (st.userDataDir) return;
  const def = await defaultContextId(st);
  if (def) await serial(() => identifyContexts(st, new Map([[def, []]])));
}

function resolveDirectory(st: State, entries: ProfileEntry[], query: string): string {
  const q = query.trim().toLowerCase();
  const loaded = [...new Set([...st.contexts.values()].map((c) => c.directory))];
  const all: ProfileEntry[] = [
    ...entries,
    ...loaded.filter((d) => !entries.some((e) => e.directory === d)).map((d) => ({ directory: d, name: d })),
  ];
  const describe = (e: ProfileEntry) =>
    e.name === e.directory ? `"${e.directory}"` : `"${e.directory}" (${e.name}${e.email ? `, ${e.email}` : ""})`;
  const byDir = all.filter((e) => e.directory.toLowerCase() === q);
  if (byDir.length === 1) return byDir[0].directory;
  const byName = all.filter((e) => e.name.toLowerCase() === q || e.email?.toLowerCase() === q);
  if (byName.length === 1) return byName[0].directory;
  if (byName.length > 1) {
    throw new Error(`Profile "${query}" is ambiguous: ${byName.map(describe).join(", ")}. Pass the directory name instead.`);
  }
  throw new Error(
    `No Chrome profile matches "${query}". ` +
      (all.length ? `Available: ${all.map(describe).join(", ")}.` : `Could not read the profile list; call list_profiles.`),
  );
}

/** Resolve a profile given by directory, display name or account email to its directory name. */
export async function resolveProfile(query: string): Promise<string> {
  const st = await getState();
  await ensureBrowserFacts(st);
  return resolveDirectory(st, readProfileEntries(st), query);
}

export async function listProfiles(): Promise<{
  user_data_dir: string | null;
  profiles: (ProfileEntry & { open_tabs: number; incognito_tabs?: number; last_used?: true })[];
}> {
  const st = await getState();
  const labels = await profilesForPages(await listPages());
  await ensureBrowserFacts(st);
  const entries = readProfileEntries(st);
  const def = await defaultContextId(st);
  const lastUsed = def ? st.contexts.get(def)?.directory : undefined;
  const known = [...new Set([...st.contexts.values()].map((c) => c.directory))];
  const all: ProfileEntry[] = [
    ...entries,
    // Guest / System profiles are not in Local State's info_cache.
    ...known.filter((d) => !entries.some((e) => e.directory === d)).map((d) => ({ directory: d, name: d })),
  ];
  const tabs = [...labels.values()];
  return {
    user_data_dir: st.userDataDir,
    profiles: all.map((e) => {
      const incognito = tabs.filter((t) => t.profile === e.directory && t.incognito).length;
      return {
        ...e,
        open_tabs: tabs.filter((t) => t.profile === e.directory && !t.incognito).length,
        ...(incognito ? { incognito_tabs: incognito } : {}),
        ...(e.directory === lastUsed ? { last_used: true as const } : {}),
      };
    }),
  };
}

function isLocalChrome(): boolean {
  const host = new URL(getBrowserURL()).hostname;
  return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
}

// A profile (or its incognito session) with no tab we can open from: ask the
// running Chrome to open a window for it by re-invoking the binary. Returns a
// tab in that context.
async function openViaRelaunch(st: State, directory: string, incognito: boolean): Promise<Page> {
  const what = `${incognito ? "an incognito window for " : ""}profile "${directory}"`;
  const firstOpen = `Open ${incognito ? "an incognito" : "a"} window for that profile in Chrome first.`;
  if (!isLocalChrome()) {
    throw new Error(
      `There is no open tab to start from and Chrome is on another host (${getBrowserURL()}), so ${what} cannot be opened from here. ${firstOpen}`,
    );
  }
  if (!st.userDataDir || !st.executablePath) {
    throw new Error(`Could not determine Chrome's executable / user data dir, so ${what} cannot be opened. ${firstOpen}`);
  }
  // about:blank on the command line is swapped for the new tab page, and
  // chrome:// URLs are rewritten; a data: URL arrives intact.
  const marker = `data:text/html,chrome-mcp-${randomBytes(6).toString("hex")}`;
  const child = spawn(
    st.executablePath,
    [`--user-data-dir=${st.userDataDir}`, `--profile-directory=${directory}`, ...(incognito ? ["--incognito"] : []), marker],
    { detached: true, stdio: "ignore" },
  );
  const spawnFailed = new Promise<never>((_, reject) => child.once("error", reject));
  child.unref();
  let markerPage: Page;
  try {
    markerPage = await Promise.race([
      pageForTarget(st, (t) => t.url() === marker, SPAWN_WAIT_MS, what),
      spawnFailed,
    ]);
  } catch (err) {
    throw new Error(
      `Asked Chrome to open ${what} but no tab appeared within ${SPAWN_WAIT_MS}ms (${(err as Error).message}). ` +
        (incognito ? `Incognito may be disabled by policy, or the profile` : `The profile`) +
        ` may be locked or waiting on a prompt; open the window in Chrome and retry.`,
    );
  }
  try {
    const ctx = (await contextIdsByTarget(st)).get(await targetIdFor(markerPage));
    if (ctx) {
      st.contexts.set(ctx, { path: join(st.userDataDir, directory), directory, incognito });
      st.failed.delete(ctx);
    }
    // Hand back a blank tab rather than one with the data: marker in its
    // history.
    return await openTabFrom(st, markerPage);
  } finally {
    await markerPage.close().catch(() => {});
  }
}

/**
 * Open a tab, optionally at `url`. With `profile` (directory, display name or
 * account email): in that profile, loading it if it has no window. Without: in
 * the active tab's profile, so a session keeps working in the profile it is
 * already in instead of landing wherever the user last clicked. `incognito`
 * puts it in that profile's incognito session, opening one if needed.
 */
export async function openTab(
  opts: { profile?: string; url?: string; incognito?: boolean } = {},
): Promise<{ page: Page; profile?: TabProfile }> {
  const opened = await openBlankTab(opts.profile, !!opts.incognito);
  if (opts.url) await opened.page.goto(opts.url, { waitUntil: "domcontentloaded" });
  else await settleBlank(opened.page);
  return opened;
}

async function openBlankTab(profile: string | undefined, incognito: boolean): Promise<{ page: Page; profile?: TabProfile }> {
  const st = await getState();
  const active = getActivePageIfReady();
  if (!profile && !incognito) {
    if (active) {
      try {
        const ctx = (await contextsOf(st, [active])).get(active);
        if (ctx && ctx !== (await defaultContextId(st))) return { page: await openTabFrom(st, active) };
      } catch { /* fall back to Chrome's default */ }
    }
    return { page: await st.browser.newPage() };
  }

  const pages = await listPages();
  const labels = await profilesForPages(pages);
  await ensureBrowserFacts(st);
  const entries = readProfileEntries(st);
  const def = await defaultContextId(st);
  // Incognito with no profile named: the active tab's profile, else the one
  // Chrome used last.
  const directory = profile
    ? resolveDirectory(st, entries, profile)
    : (active && labels.get(active)?.profile) || (def && st.contexts.get(def)?.directory) || null;
  if (!directory) throw new Error("Could not determine which profile to use; pass `profile` (see list_profiles).");
  const result = (page: Page) => ({
    page,
    profile: label({ path: "", directory, incognito }, entries),
  });

  // All incognito windows of a profile share one session, so an existing
  // incognito tab is as good an opener as a regular tab is for its profile.
  for (const opener of pages) {
    const l = labels.get(opener);
    if (l?.profile !== directory || !!l.incognito !== incognito) continue;
    try {
      return result(await openTabFrom(st, opener));
    } catch { /* frozen tab: try the next one in this context */ }
  }
  // No tab to open from, but it may be Chrome's default context (e.g. Chrome
  // is running with no tabs at all).
  if (!incognito && def && st.contexts.get(def)?.directory === directory) {
    const page = await st.browser.newPage();
    if ((await contextsOf(st, [page])).get(page) === def) return result(page);
    await page.close().catch(() => {});
  }
  return result(await openViaRelaunch(st, directory, incognito));
}
