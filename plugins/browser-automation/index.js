const { createHash, randomUUID } = require("node:crypto");
const { executePanel, approvalType, refused } = require("./panel");
const fs = require("fs");
const path = require("path");
const { createBrowserSession } = require("./browser-automation");
const { launchArcana, startArcanaPageApi, openArcanaDefaultBrowser, resolveCli, recordEvent } = require("./arcana-engine");
const { createArcanaPageApiSession } = require("./arcana-page-api-session");
const { isAdHost } = require("./ad-hosts");
const { refuseIfLocalOnly } = require("../../node-bot/local-only");
const { systemRamPercent, MAX_RAM_PERCENT } = require("../../node-bot/self-work");
const trayNotifier = require("../../node-bot/tray-notifier");
const { isCredentialPath, trimEnd } = require("../../node-bot/ai/tool-policy");

// Windows ships Edge (Chromium-based) on every install -- since Mana
// targets Windows, this is the "already available" browser rather than
// asking the user to separately install one. MANA_BROWSER_EXECUTABLE_PATH
// overrides this (e.g. to point at Chrome, or a `playwright install
// chromium`-downloaded browser) for anyone who wants something else.
const { resolveBrowserExecutable } = require("../../node-bot/utils/platform-adapter");

function resolveExecutablePath(env, fsLike = fs, platform = process.platform) {
  return resolveBrowserExecutable(env, fsLike, platform);
}

// Module-level singleton -- one ongoing browser session shared across
// requests (navigate/click/type/snapshot are steps in the same flow, not
// independent one-shot calls), same pattern as cron-scheduler's scheduler
// singleton.
//
// #1137: a persistent Edge profile of Mana's own, so a site I log in to
// once stays logged in; started on her first browser call, one page, no
// GPU, and closed again when idle, when a game starts or when RAM is high.
const PROFILE_DIR = path.join(__dirname, "..", "..", "node-bot", "data", "browser-profile");
const LAUNCH_ARGS = ["--disable-gpu", "--renderer-process-limit=1"];
const BLOCKED_RESOURCE_TYPES = new Set(["image", "media", "font"]);
const IDLE_CLOSE_MS = 5 * 60 * 1000;
// #1159: tabs she may have open at once (MANA_BROWSER_MAX_TABS, 1 to 5).
const DEFAULT_MAX_TABS = 3;
const SESSION_OPERATIONS = new Set(["navigate", "snapshot", "click", "fill", "select", "press", "scroll", "back", "forward", "reload", "evaluate", "upload", "typeText", "clickAt", "mouseWheel"]);
const SESSION_METHODS = ["navigate", "click", "type", "select", "scroll", "hover", "press", "drag", "back", "find", "snapshot", "lookAndClick", "devtools"];
const CHECK_EVERY_MS = 30 * 1000;
// #1161: console messages and requests kept per page.
const MAX_LOG = 100;
// #1158: how long a file I point her to stays hers to upload.
const OFFER_MS = 30 * 60 * 1000;
// Resolved, lower-cased path -> until when she may upload it.
const offered = new Map();

let session = null;
let context = null;
// #1159: her open tabs ([{ page, session }]) and which one she's on.
let tabs = [];
let current = 0;
let selection = new AbortController();
let selectionId = randomUUID();
function changeSelection(index) {
  selection.abort();
  selectionId = randomUUID();
  selection = new AbortController();
  current = index;
}
let starting = null;
let closing = null;
let checkTimer = null;
let lastUsedAt = 0;
// The latest caller's deps: the game/RAM gates, the clock, and whether
// the rail's Browser panel is watching.
let gateDeps = {};
// #1139: while I've taken over, the visible Edge window on her profile;
// where she picks up after Done; and why she asked me to take over.
let takenOver = null;
let opening = false;
let resumeUrl = null;
let needsYou = null;
let pendingHandoffUrl = null;

function clearHandOver() {
  needsYou = null;
  pendingHandoffUrl = null;
}
// #1161: a site test loads images whether or not the panel watches.
let loadMedia = false;
let epoch = 0;
const agentActions = new Set();
let personalBrowser = null;
let personalRequest = null;
function runAgent(action) {
  const running = Promise.resolve().then(action);
  agentActions.add(running);
  return running.finally(() => agentActions.delete(running));
}
const manualControl = require('./manual-control').createManualControl({
  getContext: () => personalBrowser?.getContext() || context,
  getPage: () => personalBrowser?.getPage() || currentPage(),
  touch: () => { lastUsedAt = (gateDeps.now || Date.now)(); },
  async prepare(deps, fallbackUrl) {
    if (takenOver || opening) throw new Error('Browser control is already changing');
    opening = true;
    changeSelection(current);
    epoch += 1;
    try {
      await Promise.allSettled([...agentActions]);
      if (personalBrowser) {
        await personalBrowser.getSession({ ...deps, sessionId: personalBrowser.sessionId });
        clearHandOver();
        return;
      }
      if (starting) await starting;
      if (!context) {
        starting ||= startSession({ ...deps, env: { ...(deps.env || process.env), MANA_BROWSER_HEADLESS: '1' } }).finally(() => { starting = null; });
        await starting;
      }
      gateDeps = deps;
      lastUsedAt = (deps.now || Date.now)();
      if (/^https?:/i.test(fallbackUrl || '') && await currentPage().url() === 'about:blank') await currentPage().goto(fallbackUrl);
      clearHandOver();
    } finally { opening = false; }
  },
  async resume() {
    epoch += 1;
    personalBrowser?.invalidate();
    lastUsedAt = (gateDeps.now || Date.now)();
    if (context) session = tabbedSession(gateDeps);
  },
});

// Why her browser mustn't run right now, or null -- self-work's gates.
function blocker(deps) {
  if (deps.isGaming?.()) return "a game is running";
  const ram = (deps.ramPercent || systemRamPercent)();
  return ram > MAX_RAM_PERCENT ? `RAM is at ${ram}%` : null;
}

async function getSession(deps = {}) {
  gateDeps = deps;
  if (takenOver || opening || manualControl.isActive()) throw new Error("the user has the browser right now; wait until they press Done");
  if (personalBrowser) {
    if (personalBrowser.isClosed()) {
      const ended = personalBrowser;
      personalBrowser = null;
      await ended.close();
      throw new Error('Your personal-browser connection ended. Reconnect it or use the dedicated Mana browser');
    }
    refuseIfLocalOnly('browser automation', deps.env || process.env);
    return personalBrowser.getSession(deps);
  }
  const blocked = blocker(deps);
  if (blocked) {
    await closeSession();
    throw new Error(`the browser stays closed while ${blocked}`);
  }
  lastUsedAt = (deps.now || Date.now)();
  if (session) return session;
  starting = starting || startSession(deps).finally(() => (starting = null));
  return starting;
}

function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch (e) {
    return "";
  }
}

// Mana's profile in installed Edge: headless for her, visible for me.
async function launch(deps, options) {
  const env = deps.env || process.env;
  // #670: the browser is its own program, outside node-bot's connection
  // guard, and any page can pull from the internet.
  refuseIfLocalOnly("browser automation", env);
  // playwright-core lives in node-bot's packages; a bare require from this
  // folder never found it.
  const chromium = deps.chromium || require("../../node-bot/node_modules/playwright-core").chromium;
  // A profile is locked while any browser has it open.
  await closing;
  const profileDir = env.MANA_BROWSER_PROFILE_DIR || PROFILE_DIR;
  if (!path.isAbsolute(profileDir)) throw new Error("MANA_BROWSER_PROFILE_DIR must be an absolute path");
  // Arcana is her browser. Edge is only an explicit choice (MANA_BROWSER_ENGINE=edge)
  // or the user-owned visible window. A failed Arcana start must not silently
  // switch the automation path to Playwright over Edge.
  // Each engine choice is logged (arcana-events.jsonl, or MANA_ARCANA_EVENTS_FILE;
  // tools/m2-fallback-report.ps1 reads it). A test double never writes the real log.
  const eventsFile = env.MANA_ARCANA_EVENTS_FILE || (deps.chromium ? null : path.join(profileDir, "arcana-events.jsonl"));
  const event = (type, details) => recordEvent(eventsFile, type, details);
  if (options.headless !== false && env.MANA_BROWSER_ENGINE !== "edge") {
    try {
      const ctx = await (deps.launchArcana || launchArcana)(chromium, env, { storageDir: path.join(profileDir, "arcana"), onEvent: event });
      event("arcana_started");
      return ctx;
    } catch (e) {
      event("arcana_start_failed", { reason: String(e.message) });
      throw new Error(`Arcana couldn't start: ${e.message}. Edge fallback requires an explicit MANA_BROWSER_ENGINE=edge choice.`);
    }
  } else {
    event("edge_requested", { reason: options.headless === false ? "take over or visible window" : "MANA_BROWSER_ENGINE=edge" });
  }
  const executablePath = resolveExecutablePath(env);
  if (!executablePath) {
    throw new Error(
      "no browser executable found -- set MANA_BROWSER_EXECUTABLE_PATH, or install Edge/Chrome",
    );
  }
  return chromium.launchPersistentContext(profileDir, { executablePath, args: LAUNCH_ARGS, ...options });
}

// One tab: its page, with the resource blocking and health counters, and
// the session that reads and acts on it.
async function setUpTab(page, deps = {}) {
  const health = { blockedAds: 0 };
  // #1161: the current page's console and network, for her dev tools.
  const log = { console: [], network: [] };
  // Requests we abort ourselves (ads, media) aren't the site's failures.
  const aborted = new WeakSet();
  // #1168: what the current page lost to ad blocking.
  page.on("framenavigated", (frame) => {
    if (frame !== page.mainFrame()) return;
    health.blockedAds = 0;
    log.console = [];
    log.network = [];
  });
  const keep = (list, entry) => list.push(entry) > MAX_LOG && list.shift();
  page.on("console", (message) => keep(log.console, { type: message.type(), text: String(message.text()).slice(0, 500) }));
  page.on("pageerror", (error) => keep(log.console, { type: "error", text: String(error?.message || error).slice(0, 500) }));
  page.on("requestfinished", async (request) => {
    const response = await request.response().catch(() => null);
    keep(log.network, { method: request.method(), url: request.url(), status: response?.status() ?? null, ms: Math.round(request.timing()?.responseEnd ?? -1) });
  });
  page.on("requestfailed", (request) => {
    if (aborted.has(request)) return;
    keep(log.network, { method: request.method(), url: request.url(), failure: request.failure()?.errorText || "failed" });
  });
  // #1158: a download waits for my OK (the tool source); from anywhere
  // else (the HTTP routes) it's dropped.
  page.on("download", (download) => {
    Promise.resolve(gateDeps.onDownload ? gateDeps.onDownload(download) : download.cancel()).catch(() => {});
  });
  // Arcana sends no download events: a page load answered with an attachment becomes one here.
  if (page.context?.().arcana) {
    page.on("response", (response) => {
      if (!response.request().isNavigationRequest()) return;
      const disposition = response.headers()["content-disposition"] || "";
      if (!/^\s*attachment/i.test(disposition)) return;
      const named = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(disposition)?.[1];
      let name = named || path.basename(new URL(response.url()).pathname) || "download";
      try { name = decodeURIComponent(name); } catch { /* keep it as sent */ }
      const download = {
        suggestedFilename: () => name,
        url: () => response.url(),
        saveAs: async (to) => fs.promises.writeFile(to, await response.body()),
        cancel: async () => {},
      };
      Promise.resolve(gateDeps.onDownload ? gateDeps.onDownload(download) : null).catch(() => {});
    });
  }
  // Images, video and fonts only while the rail's Browser panel is
  // watching, for its screenshot; she reads and acts without them. Ad
  // and tracker domains never (#1168).
  await page.route("**/*", (route) => {
    const request = route.request();
    if (isAdHost(hostOf(request.url()))) {
      health.blockedAds += 1;
      aborted.add(request);
      return route.abort();
    }
    if (BLOCKED_RESOURCE_TYPES.has(request.resourceType()) && !manualControl.isActive() && !gateDeps.isWatched?.() && !loadMedia) {
      aborted.add(request);
      return route.abort();
    }
    return route.continue();
  });
  // M3: drive the live Browser panel from CDP screencast events. The frame
  // acknowledgement is sent immediately so a slow panel cannot stall the
  // engine; the host receives decoded metadata and the base64 image.
  let screencastSession = null;
  if (typeof deps.onScreencastFrame === "function" && page.context?.().newCDPSession) {
    try {
      screencastSession = await page.context().newCDPSession(page);
      await screencastSession.send("Page.enable");
      screencastSession.on("Page.screencastFrame", async (event) => {
        await screencastSession.send("Page.screencastFrameAck", { sessionId: event.sessionId }).catch(() => {});
        deps.onScreencastFrame({ data: event.data, sessionId: event.sessionId, width: event.metadata?.deviceWidth, height: event.metadata?.deviceHeight });
      });
      await screencastSession.send("Page.startScreencast", { format: "jpeg", quality: 60, maxWidth: 1280, maxHeight: 720, everyNthFrame: 1 });
      page.once?.("close", () => screencastSession?.send("Page.stopScreencast").catch(() => {}));
    } catch { screencastSession = null; }
  }
  // #704: her cursor shows while I'm watching: the Browser panel, or her
  // window (MANA_BROWSER_HEADLESS=0). Take over closes this page, so my
  // window never has it.
  const cursor = () => Boolean(gateDeps.isWatched?.()) || (gateDeps.env || process.env).MANA_BROWSER_HEADLESS === "0";
  return { page, session: createBrowserSession({ page, pageHealth: () => ({ ...health }), pageLog: () => log, cursor }) };
}

function usesArcanaPageApi(deps, env) {
  if (env.MANA_ARCANA_TRANSPORT === "page-api") return true;
  return env.MANA_BROWSER_ENGINE !== "edge" && env.MANA_BROWSER_HEADLESS !== "0" &&
    !deps.chromium && !deps.launchArcana;
}

async function startSession(deps) {
  const env = deps.env || process.env;
  if (usesArcanaPageApi(deps, env)) {
    if (env.MANA_BROWSER_ENGINE === "edge" || env.MANA_BROWSER_HEADLESS === "0") {
      throw new Error("The Arcana Page API transport is headless-only; choose the explicit Edge engine for a visible browser.");
    }
    const profileDir = env.MANA_BROWSER_PROFILE_DIR || PROFILE_DIR;
    if (!path.isAbsolute(profileDir)) throw new Error("MANA_BROWSER_PROFILE_DIR must be an absolute path");
    const eventsFile = env.MANA_ARCANA_EVENTS_FILE || path.join(profileDir, "arcana-events.jsonl");
    refuseIfLocalOnly("browser automation", env);
    await closing;
    const api = await startArcanaPageApi(env, {
      storageDir: path.join(profileDir, "arcana"),
      allowedOrigins: deps.arcanaAllowedOrigins,
    }).catch(error => {
      recordEvent(eventsFile, "arcana_start_failed", { transport: "page-api", reason: String(error.message) });
      throw new Error(`Arcana couldn't start: ${error.message}. Edge fallback requires an explicit MANA_BROWSER_ENGINE=edge choice.`);
    });
    let intentionalClose = false;
    let frameEventsUnsupported = false;
    let childExited = false;
    const pages = new Set();
    // Keep only bounded operation metadata from ordinary Mana calls.
    const history = [];
    let serial = 0;
    const observed = new Proxy(api.client, {
      get(client, op) {
        if (!SESSION_OPERATIONS.has(op)) return client[op];
        return async (pageId, ...args) => {
          let ok = false;
          try {
            const result = await client[op](pageId, ...args);
            ok = result?.ok !== false;
            return result;
          } finally {
            history.push({ id: ++serial, op, pageId, ok });
            if (history.length > 100) history.shift();
          }
        };
      },
    });
    async function createTab(options) {
      const timeout = AbortSignal.timeout(30000);
      const signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
      const { pageId } = await api.client.createPage("about:blank", { ...options, signal });
      let eventSocket = null;
      let retryTimer = null;
      let retryDelay = 250;

      function retryEvents() {
        if (childExited || intentionalClose || frameEventsUnsupported || !pages.has(page) || retryTimer) return;
        retryTimer = setTimeout(() => {
          retryTimer = null;
          connectEvents();
        }, retryDelay);
        retryTimer.unref?.();
        retryDelay = Math.min(retryDelay * 2, 5000);
      }

      function connectEvents() {
        if (childExited || intentionalClose || frameEventsUnsupported || !pages.has(page)) return;
        let socket;
        try {
          socket = api.client.connectEvents(pageId, { event: "Page.screencastFrame" });
        } catch {
          retryEvents();
          return;
        }
        eventSocket = socket;
        socket.on("message", (raw) => {
          if (socket !== eventSocket || currentPage() !== page) return;
          try {
            const msg = JSON.parse(String(raw));
            if ((msg?.name || msg?.type) !== "Page.screencastFrame") return;
            const payload = msg.data || msg;
            if (typeof payload.data !== "string" || !payload.data) return;
            retryDelay = 250;
            deps.onScreencastFrame({
              data: payload.data,
              sessionId: payload.sessionId,
              width: payload.metadata?.deviceWidth ?? payload.metadata?.width ?? payload.width,
              height: payload.metadata?.deviceHeight ?? payload.metadata?.height ?? payload.height,
            });
          } catch { /* ignore malformed frame event */ }
        });
        socket.on("error", () => {}); // ws follows a connection error with close.
        socket.once("unexpected-response", (_request, response) => {
          // Older Folio runtimes reject event subscriptions before upgrading.
          if (response.statusCode === 501) frameEventsUnsupported = true;
          socket.terminate();
        });
        socket.once("close", () => {
          if (socket !== eventSocket) return;
          eventSocket = null;
          retryEvents();
        });
      }
      const page = {
        useGeometryAnnotationFallback: api.backend === "folio",
        title: async () => (await api.client.snapshot(pageId)).title,
        url: async () => (await api.client.snapshot(pageId)).url,
        goto: url => api.client.navigate(pageId, url),
        viewportSize: () => null,
        evaluate: (fn, arg) => api.client.evaluate(pageId, `(${fn.toString()})(${arg === undefined ? "" : JSON.stringify(arg)})`),
        screenshot: () => api.client.screenshot(pageId, { format: "png" }),
        mouse: {
          click(x, y, { button, clickCount }) {
            if (button !== "left" || clickCount !== 1) throw new Error("Folio manual control supports a single left click");
            return api.client.clickAt(pageId, x, y);
          },
          wheel: (x, y) => api.client.mouseWheel(pageId, x, y),
        },
        keyboard: {
          insertText: text => api.client.typeText(pageId, text),
          press: key => api.client.press(pageId, key),
        },
        close: async () => {
          clearTimeout(retryTimer);
          retryTimer = null;
          if (eventSocket) {
            const socket = eventSocket;
            eventSocket = null;
            try {
              if (typeof socket.terminate === "function") socket.terminate();
              else socket.close?.();
            } catch {}
          }
          if (pages.delete(page)) await api.client.closePage(pageId, { signal: AbortSignal.timeout(5000) });
        },
      };
      pages.add(page);
      if (typeof deps.onScreencastFrame === "function" && typeof api.client.connectEvents === "function") {
        connectEvents();
      }
      return { pageId, page, session: createArcanaPageApiSession(observed, pageId, { onDownload: dl => Promise.resolve((deps.onDownload || gateDeps?.onDownload)?.(dl)) }) };
    }
    const apiContext = {
      transport: "page-api",
      panel: { profile: createHash("sha256").update(path.resolve(profileDir, "arcana")).digest("hex"),
        sessionId: randomUUID(), history },
      client: api.client,
      pages: () => [...pages],
      createTab,
      async close() {
        intentionalClose = true;
        await Promise.allSettled([...pages].map(page => page.close()));
        await api.stop();
      },
    };
    api.child.once("exit", (code, signal) => {
      childExited = true;
      if (intentionalClose) return;
      recordEvent(eventsFile, "arcana_disconnected", { code, signal });
      if (context === apiContext) forget();
    });
    let initialTab;
    try {
      // Internal fixture seam for real-engine tests; caller-provided chat text is never treated as HTML.
      initialTab = await createTab(deps.arcanaPageApiInitialHtml === undefined ? {} : { html: String(deps.arcanaPageApiInitialHtml) });
      if (childExited || api.child.exitCode !== null) throw new Error("Arcana exited while the Page API session was starting");
    } catch (error) {
      intentionalClose = true;
      await api.stop();
      recordEvent(eventsFile, "arcana_start_failed", { transport: "page-api", reason: String(error.message) });
      throw error;
    }
    recordEvent(eventsFile, "arcana_page_api_started", { backend: api.backend });
    context = apiContext;
    tabs = [initialTab];
    current = 0;
    session = tabbedSession(deps);
    checkTimer = setInterval(checkSession, CHECK_EVERY_MS);
    checkTimer.unref?.();
    return session;
  }
  const ctx = await launch(deps, { headless: env.MANA_BROWSER_HEADLESS !== "0" });
  // Edge went away under us (crashed, killed): start fresh next call.
  ctx.on("close", () => context === ctx && forget());
  let tab;
  try {
    tab = await setUpTab(ctx.pages()[0] || (await ctx.newPage()), deps);
    // #1139: after I hand back, she carries on where I left off.
    if (resumeUrl) await tab.page.goto(resumeUrl).catch(() => {});
    resumeUrl = null;
  } catch (e) {
    await ctx.close().catch(() => {});
    throw e;
  }
  context = ctx;
  tabs = [tab];
  current = 0;
  session = tabbedSession(deps);
  checkTimer = setInterval(checkSession, CHECK_EVERY_MS);
  checkTimer.unref?.();
  return session;
}

const currentPage = () => tabs[current]?.page || null;

// #1159: what the tools call -- every page action on the tab she's on,
// each result listing her tabs once there's more than one, plus
// tab({ do: "open" | "switch" | "close" }).
function tabbedSession(deps) {
  const owner = context;
  const generation = epoch;
  const env = deps.env || process.env;
  const maxTabs = Math.min(5, Math.max(1, Math.floor(Number(env.MANA_BROWSER_MAX_TABS)) || DEFAULT_MAX_TABS));
  let openingTabs = 0;

  async function withTabs(result) {
    if (tabs.length < 2) return result;
    const list = await Promise.all(tabs.map(async (t, i) => `${i + 1}. ${await t.page.title()} -- ${await t.page.url()}${i === current ? " (current)" : ""}`));
    return { ...result, tabs: list };
  }

  function tabNumber(number) {
    const n = Number(number);
    if (!Number.isInteger(n) || n < 1 || n > tabs.length) throw new Error(`there's no tab ${number}; she has ${tabs.length}`);
    return n - 1;
  }

  async function open(url, panel) {
    if (tabs.length >= maxTabs) throw new Error(`${tabs.length} tabs are open, the most she may have; close one first`);
    if (tabs.length + openingTabs >= maxTabs) throw new Error("The remaining tab slots are opening; wait before opening another");
    // The RAM gate applies to every tab she adds.
    const blocked = blocker(gateDeps);
    if (blocked) throw new Error(`no new tab while ${blocked}`);
    openingTabs += 1;
    let tab;
    try {
      tab = owner.transport === "page-api"
        ? await owner.createTab(panel ? { signal: panel.signal } : undefined)
        : await setUpTab(await owner.newPage(), deps);
      if (panel) {
        panel.guard();
        const result = await owner.client.navigate(tab.pageId, url, { signal: panel.signal });
        panel.guard();
        if (result?.ok === false) throw new Error("Navigation refused");
        const index = panel.before === undefined ? tabs.length : tabs.findIndex(t => t.pageId === panel.before);
        if (index < 0) throw new Error("Missing insertion anchor");
        tabs.splice(index, 0, tab);
        if (index <= current) current++;
        return { ok: true, pageId: tab.pageId };
      }
      const result = await tab.session.navigate(url);
      if (context !== owner || epoch !== generation) throw new Error("this browser session has closed; obtain a fresh session");
      tabs.push(tab);
      changeSelection(tabs.length - 1);
      return withTabs(result);
    } catch (e) {
      await tab?.page.close().catch(() => {});
      throw e;
    } finally {
      openingTabs -= 1;
    }
  }

  async function close(number) {
    const i = tabNumber(number);
    if (tabs.length === 1) throw new Error("that's her only tab");
    if (i === current) changeSelection(current);
    const [tab] = tabs.splice(i, 1);
    if (current > i || current === tabs.length) current -= 1;
    await tab.page.close().catch(() => {});
    return withTabs(await tabs[current].session.snapshot());
  }

  async function tab(args = {}) {
    if (args.do === "open") return open(args.url);
    if (args.do === "switch") {
      const index = tabNumber(args.number);
      if (index !== current) changeSelection(index);
      return withTabs(await tabs[current].session.snapshot());
    }
    if (args.do === "close") return close(args.number);
    throw new Error('do must be "open", "switch" or "close"');
  }

  // #1158: only a file I pointed her to.
  async function upload(ref, file) {
    if (!isOffered(file)) {
      throw new Error("she can only upload a file the user pointed her to (the Browser panel's \"Give her a file\", or its full path in their message)");
    }
    return withTabs(await tabs[current].session.upload(ref, path.resolve(String(file))));
  }

  // #1161: a site test sees the pages as I would, images included.
  async function testPage(url, sizes) {
    loadMedia = true;
    try {
      return await tabs[current].session.testPage(url, sizes);
    } finally {
      loadMedia = false;
    }
  }

  const facade = { tab, upload, testPage, screenshot: () => tabs[current].session.screenshot(), url: () => currentPage().url() };
  for (const name of SESSION_METHODS) {
    facade[name] = async (...args) => withTabs(await tabs[current].session[name](...args));
  }
  // A caller may retain this handle across Take over, idle close or a crash.
  for (const [name, run] of Object.entries(facade)) {
    facade[name] = async (...args) => {
      if (takenOver || opening || manualControl.isActive()) throw new Error("the user has the browser right now; wait until they press Done");
      if (context !== owner || !session || epoch !== generation) throw new Error("this browser session has closed; obtain a fresh session");
      const blocked = blocker(gateDeps);
      if (blocked) {
        await closeSession();
        throw new Error(`the browser stays closed while ${blocked}`);
      }
      lastUsedAt = (gateDeps.now || Date.now)();
      const action = Promise.resolve().then(() => run(...args));
      agentActions.add(action);
      try { return await action; }
      finally { agentActions.delete(action); }
    };
  }
  if (owner.panel) {
    // Waiting for a human must not hold the takeover lock.
    owner.runPanel = async (body, gate, requestSignal) => {
      const active = tabs[current]?.pageId;
      const signal = AbortSignal.any([requestSignal, selection.signal]);
      function guard() {
        signal.throwIfAborted();
        if (context !== owner || epoch !== generation || !session || !active ||
            body.sessionId !== owner.panel.sessionId || body.selectionId !== selectionId ||
            active !== body.active || tabs[current]?.pageId !== active ||
            takenOver || opening || manualControl.isActive() || personalBrowser || blocker(gateDeps))
          throw Object.assign(new Error("Session unavailable"), { code: "stale_reference" });
        refuseIfLocalOnly("browser automation", gateDeps.env || process.env);
      }
      guard();
      lastUsedAt = (gateDeps.now || Date.now)();
      return executePanel({ action: body.action, sessionId: owner.panel.sessionId, active, gate, signal, tabs, guard, open,
        client: owner.client, activate: changeSelection, handoff: url => openArcanaDefaultBrowser(env, url) });
    };
  }
  return facade;
}

// #1158: files I point her to -- from the Browser panel's picker, or full
// paths in my own chat message -- are the only ones she may upload, for
// OFFER_MS. Returns the ones that exist and aren't secrets.
function offerFiles(paths, now = Date.now()) {
  const added = [];
  for (const p of Array.isArray(paths) ? paths : []) {
    const full = path.resolve(String(p));
    // Keys and secrets (.env, id_rsa, *.pem...) never, even if I name them.
    if (isCredentialPath(path.basename(full))) continue;
    try {
      if (!fs.statSync(full).isFile()) continue;
    } catch (e) {
      continue;
    }
    offered.set(full.toLowerCase(), now + OFFER_MS);
    added.push(full);
  }
  return added;
}

function isOffered(file, now = Date.now()) {
  return (offered.get(path.resolve(String(file || "")).toLowerCase()) || 0) > now;
}

// Full paths in a message: "C:\with spaces\a.pdf" in quotes, or
// C:\no\spaces.pdf (or /no/spaces.pdf) without.
function pathsIn(text) {
  // #1204: Windows (C:\...) or POSIX (/...) -- whichever the backend runs
  // on; only files that exist are offered, so the other kind finds nothing.
  const quoted = [...String(text || "").matchAll(/"((?:[a-zA-Z]:\\|\/)[^"\n]+)"/g)].map((m) => m[1]);
  const bare = [...String(text || "").matchAll(/(?:^|\s)((?:[a-zA-Z]:\\|\/)[^\s"'<>|?*]+)/g)].map((m) => trimEnd(m[1], (c) => ".,;:!)".includes(c)));
  return [...quoted, ...bare];
}

function offerFilesFromMessage(text) {
  return offerFiles(pathsIn(text));
}

// #1159: when her task (the reply) ends, only the tab she's on stays --
// popups a site opened by itself go too.
async function closeExtraTabs() {
  if (personalBrowser) return;
  if (manualControl.isActive() || opening) return;
  if (!tabs.length) return;
  const keep = tabs[current];
  const extra = new Set([...tabs.map((t) => t.page), ...(context?.pages?.() || [])]);
  extra.delete(keep.page);
  tabs = [keep];
  current = 0;
  await Promise.all([...extra].map((page) => page.close().catch(() => {})));
}

// #1139: Chromium can't turn a headless session visible, so Take over
// closes hers and opens the same profile as a normal Edge window at her
// page (or fallbackUrl, the page the Browser panel shows). I do the login,
// CAPTCHA or payment there myself; nothing I type goes to the model. Not
// gated on games or RAM: I asked for it.
async function takeOver(deps = {}, fallbackUrl = null) {
  if (manualControl.isActive()) throw new Error('Use Done in the Browser panel to hand back manual control');
  if (takenOver || opening) return;
  opening = true;
  changeSelection(current);
  try {
    const env = deps.env || process.env;
    if (context?.transport === "page-api" || usesArcanaPageApi(deps, env)) {
      refuseIfLocalOnly("browser handoff", env);
      const target = pendingHandoffUrl || fallbackUrl || await currentPage()?.url();
      if (!target) throw new Error("There is no web page to open in the default browser.");
      await openArcanaDefaultBrowser(env, target);
      await closeSession();
      clearHandOver();
      return;
    }
    let url = currentPage() ? await currentPage().url() : null;
    if (!/^https?:/i.test(url || "")) url = /^https?:/i.test(fallbackUrl || "") ? fallbackUrl : null;
    await closeSession();
    // No viewport emulation (the page fits the window), and no "controlled
    // by automated software" flag, which some sign-in pages refuse.
    const ctx = await launch(deps, { headless: false, viewport: null, ignoreDefaultArgs: ["--enable-automation"] });
    takenOver = ctx;
    clearHandOver();
    resumeUrl = url;
    // Closing the window myself counts as Done.
    ctx.on("close", () => takenOver === ctx && (takenOver = null));
    const page = ctx.pages()[0] || (await ctx.newPage());
    if (url) await page.goto(url).catch(() => {});
  } finally {
    opening = false;
  }
}

// Done: the window closes; her next call reopens the profile headless (my
// login kept) at the page I finished on.
async function handBack() {
  const ctx = takenOver;
  if (!ctx) return;
  const page = ctx.pages()[0];
  if (page && /^https?:/i.test(await page.url())) resumeUrl = await page.url();
  takenOver = null;
  closing = ctx.close().catch(() => {});
  await closing;
}

// #1169: a new request also pops a toast with Take over (the launcher's
// tray feed), except while a game runs: then it just waits in the panel.
// She never opens the window herself.
function requestHandOver(reason, deps = gateDeps, destination) {
  const text = String(reason || "she needs you").slice(0, 200);
  let target = null;
  if (destination) {
    try {
      const url = new URL(destination);
      if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password) target = url.href;
    } catch { /* An invalid destination cannot become a handoff target. */ }
  }
  if ((text === needsYou && target === pendingHandoffUrl) || takenOver) return;
  needsYou = text;
  pendingHandoffUrl = target;
  if (deps.isGaming?.()) return;
  (deps.notifyTray || trayNotifier.notifyTray)({ type: "browser-hand-over", title: "Mana needs you in her browser", text }).catch?.(() => {});
}

function takeOverStatus() {
  return { active: Boolean(takenOver || opening || manualControl.isActive()), ...(manualControl.isActive() ? { embedded: true } : {}), needsYou };
}

// Closes her browser after IDLE_CLOSE_MS without a call, and at once when
// a game starts or RAM climbs past the limit.
async function checkSession() {
  if (!session) return;
  const idle = (gateDeps.now || Date.now)() - lastUsedAt >= IDLE_CLOSE_MS;
  if (idle || blocker(gateDeps)) await closeSession();
}

function forget() {
  changeSelection(0);
  manualControl.clear();
  epoch += 1;
  clearInterval(checkTimer);
  checkTimer = null;
  context = null;
  tabs = [];
  session = null;
}

async function closeSession(startRequest = null) {
  if (personalRequest && personalRequest !== startRequest) personalRequest.cancelled = true;
  if (personalBrowser) {
    const ended = personalBrowser;
    personalBrowser = null;
    manualControl.clear();
    await ended.close();
  }
  const manualWindow = takenOver;
  takenOver = null;
  if (manualWindow) await manualWindow.close().catch(() => {});
  if (starting) await starting.catch(() => {});
  const ctx = context;
  forget();
  if (ctx) {
    closing = ctx.close().catch(() => {});
    await closing;
  }
}

function registerBrowserAutomationRoutes(app, deps = {}) {
  const isLocalRequest = deps.isLocalRestartRequest || (() => true);
  const activityLog = deps.browserAutomationToolSource?.activityLog;
  const sessionDeps = activityLog ? {
    ...deps,
    isWatched: activityLog.isWatched,
    onScreencastFrame: frame => activityLog.recordScreencastFrame(frame),
  } : deps;

  function requireLocal(req, res) {
    if (!isLocalRequest(req)) {
      res.status(403).json({ error: "this endpoint is only available from this PC" });
      return false;
    }
    return true;
  }

  app.post("/browser/navigate", async (req, res) => {
    if (!requireLocal(req, res)) return;
    try {
      const browserSession = await getSession(sessionDeps);
      const result = await browserSession.navigate(req.body?.url);
      return res.json(result);
    } catch (e) {
      return res.status(400).json({ error: e.message });
    }
  });

  app.post("/browser/snapshot", async (req, res) => {
    if (!requireLocal(req, res)) return;
    try {
      const browserSession = await getSession(sessionDeps);
      const result = await browserSession.snapshot();
      return res.json(result);
    } catch (e) {
      return res.status(400).json({ error: e.message });
    }
  });

  app.post("/browser/click", async (req, res) => {
    if (!requireLocal(req, res)) return;
    try {
      const browserSession = await getSession(sessionDeps);
      const result = await browserSession.click(req.body?.ref);
      return res.json(result);
    } catch (e) {
      return res.status(400).json({ error: e.message });
    }
  });

  app.post("/browser/type", async (req, res) => {
    if (!requireLocal(req, res)) return;
    try {
      const browserSession = await getSession(sessionDeps);
      const result = await browserSession.type(req.body?.ref, req.body?.text);
      return res.json(result);
    } catch (e) {
      return res.status(400).json({ error: e.message });
    }
  });

  app.post("/browser/close", async (req, res) => {
    if (!requireLocal(req, res)) return;
    clearHandOver();
    await closeSession();
    return res.json({ ok: true });
  });

  // #1139: the Browser panel's Take over and Done.
  const checkAdminAuth = deps.checkAdminAuth || (() => true);

  if (deps.approvalGate?.registerExecutor && deps.checkAdminAuth && deps.isLocalRestartRequest) {
    deps.approvalGate.registerExecutor(approvalType, () => true);
    app.post("/browser/panel", async (req, res) => {
      if (!requireLocal(req, res) || !checkAdminAuth(req, res)) return;
      const request = new AbortController();
      res.once("close", () => request.abort());
      res.set("Cache-Control", "no-store");
      try {
        if (!context?.panel || !session || takenOver || opening || manualControl.isActive() || personalBrowser)
          return res.json(refused("stale_reference"));
        if (req.body?.action?.op === "state")
          return res.json({ ok: true, ...context.panel, selectionId, active: tabs[current].pageId,
            pending: deps.approvalGate.listPending().filter(item =>
              item.actionType === approvalType && item.payload.sessionId === context.panel.sessionId &&
              item.payload.active === tabs[current].pageId)
              .map(({ id, summary }) => ({ id, summary })) });
        const result = await context.runPanel(req.body, deps.approvalGate, request.signal);
        if (!res.destroyed) res.json(result);
      } catch (error) {
        const code = ["handoff_required", "stale_reference", "approval_required"].includes(error?.code)
          ? error.code : "policy_refused";
        if (!res.destroyed) res.json(refused(code));
      }
    });
  }

  // #1158: the Browser panel's "Give her a file".
  app.post("/browser/offer-files", (req, res) => {
    if (!requireLocal(req, res) || !checkAdminAuth(req, res)) return;
    return res.json({ offered: offerFiles(req.body?.paths) });
  });
  app.post("/browser/take-over", async (req, res) => {
    if (!requireLocal(req, res) || !checkAdminAuth(req, res)) return;
    try {
      await takeOver(deps, req.body?.url);
      return res.json(takeOverStatus());
    } catch (e) {
      return res.status(400).json({ error: e.message });
    }
  });

  app.post("/browser/hand-back", async (req, res) => {
    if (!requireLocal(req, res) || !checkAdminAuth(req, res)) return;
    await handBack();
    return res.json(takeOverStatus());
  });

  app.post('/browser/manual/start', async (req, res) => {
    if (!requireLocal(req, res) || !checkAdminAuth(req, res)) return;
    try { res.json(await manualControl.takeOver(deps, req.body?.url)); }
    catch (error) { res.status(400).json({ error: error.message }); }
  });
  app.post('/browser/personal/start', async (req, res) => {
    if (!requireLocal(req, res) || !checkAdminAuth(req, res)) return;
    let ticket = null;
    try {
      refuseIfLocalOnly('personal browser', deps.env || process.env);
      if (opening || manualControl.isActive()) throw new Error('Finish manual browser control before connecting Chrome');
      if (typeof req.body?.sessionId !== 'string' || !req.body.sessionId.trim()) throw new Error('Choose a chat before connecting Chrome');
      opening = true;
      ticket = { cancelled: false };
      personalRequest = ticket;
      epoch += 1;
      await Promise.allSettled([...agentActions]);
      await closeSession(ticket);
      const chromium = deps.chromium || require('../../node-bot/node_modules/playwright-core').chromium;
      const candidate = await require('./personal-browser').createPersonalBrowser({
        sessionId: req.body.sessionId, origins: req.body.origins || [], chromium, runAgent,
        isPaused: () => opening || manualControl.isActive(),
      });
      if (ticket.cancelled) { await candidate.close(); throw new Error('Personal-browser connection was cancelled'); }
      personalBrowser = candidate;
      res.json({ connectionCode: personalBrowser.connectionCode });
    } catch (error) { res.status(400).json({ error: error.message }); }
    finally { if (ticket && personalRequest === ticket) { personalRequest = null; opening = false; } }
  });
  app.get('/browser/personal/status', (req, res) => {
    if (!requireLocal(req, res) || !checkAdminAuth(req, res)) return;
    res.json({ connected: Boolean(personalBrowser?.isConnected()), sessionId: personalBrowser?.sessionId || null });
  });
  for (const [method, url, run] of [
    ['get', '/browser/manual/frame', req => manualControl.frame(req.get('x-mana-manual-token'))],
    ['post', '/browser/manual/annotate', req => manualControl.annotate(req.get('x-mana-manual-token'), req.body).then(result => {
      deps.browserAutomationToolSource?.activityLog?.recordAnnotation(result);
      return result;
    })],
    ['post', '/browser/manual/input', req => manualControl.input(req.get('x-mana-manual-token'), req.body)],
    ['post', '/browser/manual/done', req => manualControl.handBack(req.get('x-mana-manual-token'))],
  ]) {
    app[method](url, async (req, res) => {
      if (!requireLocal(req, res) || !checkAdminAuth(req, res)) return;
      try { res.json(await run(req)); }
      catch (error) { res.status(400).json({ error: error.message }); }
    });
  }
}

module.exports = {
  key: "browserAutomation",
  name: "Browser Automation",
  category: "Web",
  defaultEnabled: true,
  description:
    "Navigate, click, type, and read a live page in Arcana. Local-only routes.",
  registerRoutes: registerBrowserAutomationRoutes,
  // Issue #188: exported so the tool-calling adapter
  // (browser-automation-tool-source.js) shares this exact singleton
  // session -- a tool-calling-initiated action and an HTTP-route-initiated
  // one operate on the same live browser tab, not two Chromium instances.
  getSession,
  getHealth: (deps = {}) => {
    const env = deps.env || process.env;
    const useArcana = env.MANA_BROWSER_ENGINE !== "edge" && env.MANA_BROWSER_HEADLESS !== "0";
    const executablePath = useArcana ? resolveCli(env) : resolveExecutablePath(env);
    return {
      status: executablePath ? "configured" : "unavailable",
      configured: Boolean(executablePath),
      message: executablePath
        ? `Browser automation ready (${executablePath})`
        : useArcana ? "Arcana is unavailable. Run tools/install-arcana.ps1."
          : "No browser executable found. Set MANA_BROWSER_EXECUTABLE_PATH or install Edge/Chrome.",
    };
  },
  resolveExecutablePath,
  checkSession,
  closeSession,
  closeExtraTabs,
  offerFiles,
  offerFilesFromMessage,
  pathsIn,
  takeOver,
  handBack,
  requestHandOver,
  takeOverStatus,
  PROFILE_DIR,
  IDLE_CLOSE_MS,
  // Test-only escape hatch to reset the module-level singleton between
  // test files/runs -- production code never calls this.
  _resetForTests: () => {
    const ended = personalBrowser;
    personalBrowser = null;
    if (ended) void ended.close().catch(() => {});
    forget();
    starting = null;
    closing = null;
    gateDeps = {};
    takenOver = null;
    opening = false;
    offered.clear();
    loadMedia = false;
    resumeUrl = null;
    clearHandOver();
  },
};
