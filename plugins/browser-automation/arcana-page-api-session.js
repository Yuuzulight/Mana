const path = require('node:path');
const { writeFile } = require('node:fs/promises');
const { findElements, pageKey, sensitiveInPage, formatJsResult, VIEWPORTS } = require('./browser-automation');
const SENSITIVE_CHECK = `(${sensitiveInPage.toString()})() ?? false`;
const MAX_INLINE_DOWNLOAD_URL_LENGTH = 1024 * 1024;

function unsupported(name) {
  throw new Error(`${name} is not supported by the Arcana Page API session yet`);
}

function normalizeLogsPayload(payload) {
  if (Array.isArray(payload)) {
    const consoleEntries = [];
    const networkEntries = [];
    for (const item of payload) {
      if (!item || typeof item !== 'object') continue;
      const entry = item.data && typeof item.data === 'object' ? item.data : item;
      if (item.name?.startsWith('Network.') || entry.kind === 'network' || (entry.method && entry.url && entry.text === undefined)) {
        if (item.name === 'Network.requestWillBeSent') continue;
        networkEntries.push({ ...entry, failure: entry.failure ?? entry.errorText });
      } else {
        consoleEntries.push({
          type: String(entry.type || entry.level || 'log').toLowerCase(),
          text: String(entry.text ?? entry.message ?? ''),
        });
      }
    }
    return { console: consoleEntries, network: networkEntries };
  }
  const consoleRaw = payload?.console || payload?.logs || payload?.messages || [];
  const networkRaw = payload?.network || payload?.requests || [];
  return {
    console: Array.isArray(consoleRaw)
      ? consoleRaw.map((m) => ({
          type: String(m?.type || m?.level || 'log').toLowerCase(),
          text: String(m?.text ?? m?.message ?? m ?? ''),
        }))
      : [],
    network: Array.isArray(networkRaw) ? networkRaw : [],
  };
}

function createArcanaPageApiSession(client, pageId, options = {}) {
  let knownRefs = new Map();
  const getSnapshot = () => client.snapshot(pageId);
  function resolveRef(ref) {
    const raw = String(ref ?? '').replace(/^\[?ref=/, '').replace(/\]$/, '');
    const resolved = knownRefs.get(raw);
    if (!resolved) throw new Error(`"${ref}" isn't a ref from the latest page snapshot`);
    return resolved;
  }
  async function runRefAction(ref, action) {
    const id = resolveRef(ref);
    try {
      return await action(id);
    } catch (error) {
      const legacyStaleReference = error?.status === 409
        && /^Stale element reference\b/i.test(error.message);
      if (error?.code === 'stale_reference' || legacyStaleReference) {
        knownRefs.clear();
        const recovered = new Error(`"${ref}" is stale because the page changed; take a fresh snapshot and retry`);
        recovered.code = 'stale_reference';
        recovered.status = error.status ?? 409;
        recovered.cause = error;
        throw recovered;
      }
      throw error;
    }
  }
  async function sensitiveGuard() {
    const reason = await client.evaluate(pageId, SENSITIVE_CHECK);
    if (reason === false) return;
    if (typeof reason !== 'string' || !reason) {
      throw new Error("Arcana could not check whether the page asks for credentials. Try again or hand it over.");
    }
    throw new Error(`this page asks for ${reason}, so it's the user's to do: don't act on it, hand it over (browser_automation__hand_over)`);
  }
  function elements(snapshot) {
    knownRefs = new Map((snapshot.elements || []).filter(element => element.reference).map(element => [String(element.reference), String(element.reference)]));
    return (snapshot.elements || []).map(element => {
      let role = String(element.role || element.tag || 'generic').toLowerCase();
      if (role === 'input') {
        role = element.type === 'search' ? 'searchbox' : ['checkbox', 'radio', 'range', 'number'].includes(element.type) ? ({ range: 'slider', number: 'spinbutton' }[element.type] || element.type) : 'textbox';
      }
      const name = String(element.name || (element.type === 'file' ? 'Choose file' : '')).replaceAll('\\', '\\\\').replaceAll('"', '\\"');
      const ref = String(element.reference || '');
      const checked = element.checked === true ? ' [checked]' : '';
      const selected = element.selected === true ? ' [selected]' : '';
      const value = !element.sensitive && ['spinbutton', 'slider'].includes(role) && element.value != null
        ? `: ${JSON.stringify(String(element.value))}` : '';
      return `${role}${name ? ` "${name}"` : ''}${checked}${selected}${ref ? ` [ref=${ref}]` : ''}${element.disabled ? ' [disabled]' : ''}${value}`;
    });
  }
  async function snapshot() {
    const value = await getSnapshot();
    const sensitive = value.elements?.some(element => element.type === 'password')
      ? 'a password'
      : value.sensitive === true || value.elements?.some(element => element.sensitive === true)
        ? 'sensitive information' : value.sensitive;
    return { url: value.url, title: value.title, elements: elements(value), text: String(value.text || '').slice(0, 1500), ...(sensitive ? { sensitive } : {}) };
  }
  async function afterAction() { return snapshot(); }
  async function navigate(url) {
    if (url === 'about:blank') {
      await client.navigate(pageId, 'about:blank');
      return snapshot();
    }
    let target;
    try { target = new URL(url); } catch { throw new Error(`invalid URL: ${url}`); }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') throw new Error('only http/https URLs can be navigated to');
    await client.navigate(pageId, target.href);
    return snapshot();
  }
  async function find(description) {
    if (!String(description || '').trim()) throw new Error('say what to look for, like "the Sign in button"');
    const value = await getSnapshot();
    return { url: value.url, title: value.title, description: String(description), matches: findElements(elements(value), description) };
  }
  async function click(ref) {
    await sensitiveGuard();
    await runRefAction(ref, async (id) => {
      if (options.onDownload) {
        const bareId = id.replace(/^[^:]+:/, '');
        const inlineDownload = await client.evaluate(pageId, `(() => {
          const targetId = ${JSON.stringify(id)};
          const bare = ${JSON.stringify(bareId)};
          const el = Array.from(document.querySelectorAll('[data-folio-ref],[aria-ref]')).find(e => {
            const r = e.getAttribute('data-folio-ref') || e.getAttribute('aria-ref');
            return r === targetId || r === bare;
          });
          const anchor = el ? el.closest('a[download]') : null;
          const href = anchor?.getAttribute('href')?.trim();
          if (!href || !/^data:/i.test(href)) return null;
          const name = anchor.getAttribute('download') || 'download';
          return href.length <= ${MAX_INLINE_DOWNLOAD_URL_LENGTH} ? { name, href } : { tooLarge: true };
        })()`).catch(() => null);
        if (inlineDownload?.tooLarge) throw new Error('The inline download exceeds the browser size limit');
        if (typeof inlineDownload?.href === 'string' && /^data:/i.test(inlineDownload.href)
            && inlineDownload.href.length <= MAX_INLINE_DOWNLOAD_URL_LENGTH) {
          const response = await fetch(inlineDownload.href);
          if (!response.ok) throw new Error('The browser could not read the inline download');
          const bytes = Buffer.from(await response.arrayBuffer());
          const download = {
            suggestedFilename: () => inlineDownload.name,
            url: () => 'data:',
            saveAs: destination => writeFile(destination, bytes, { flag: 'wx' }),
            cancel: async () => {},
          };
          Promise.resolve(options.onDownload(download)).catch(() => {});
          return;
        }
      }
      await client.click(pageId, id);
    });
    return afterAction();
  }
  async function type(ref, text, submit = false) {
    await sensitiveGuard();
    await runRefAction(ref, async (id) => {
      await client.fill(pageId, id, String(text ?? ''));
      if (submit) await client.press(pageId, 'Enter');
    });
    return afterAction();
  }
  async function select(ref, value) {
    await sensitiveGuard();
    await runRefAction(ref, (id) => client.select(pageId, id, String(value ?? '')));
    return afterAction();
  }
  async function press(key, ref) {
    await sensitiveGuard();
    const combo = pageKey(key);
    if (ref) {
      await runRefAction(ref, async (id) => {
        const bareId = id.replace(/^[^:]+:/, '');
        await client.evaluate(pageId, `(() => {
          const targetId = ${JSON.stringify(id)};
          const bare = ${JSON.stringify(bareId)};
          const el = Array.from(document.querySelectorAll('[data-folio-ref],[aria-ref]')).find(function(e) {
            const r = e.getAttribute('data-folio-ref') || e.getAttribute('aria-ref');
            return r === targetId || r === bare;
          });
          if (el) el.focus();
          return true;
        })()`);
      });
    }
    await client.press(pageId, combo);
    return afterAction();
  }
  async function upload(ref, file) {
    await sensitiveGuard();
    await runRefAction(ref, (id) => client.upload(pageId, id, path.resolve(String(file))));
    return afterAction();
  }
  async function drag(fromRef, toRef) {
    await sensitiveGuard();
    const sourceRef = resolveRef(fromRef);
    const targetRef = resolveRef(toRef);
    const bareSource = sourceRef.replace(/^[^:]+:/, '');
    const bareTarget = targetRef.replace(/^[^:]+:/, '');
    await client.evaluate(pageId, `(() => {
      const sRef = ${JSON.stringify(sourceRef)};
      const tRef = ${JSON.stringify(targetRef)};
      const sBare = ${JSON.stringify(bareSource)};
      const tBare = ${JSON.stringify(bareTarget)};
      const match = function(el, full, bare) {
        const r = el.getAttribute('data-folio-ref') || el.getAttribute('aria-ref');
        return r === full || r === bare;
      };
      const source = Array.from(document.querySelectorAll('[data-folio-ref],[aria-ref]')).find(function(el) { return match(el, sRef, sBare); });
      const target = Array.from(document.querySelectorAll('[data-folio-ref],[aria-ref]')).find(function(el) { return match(el, tRef, tBare); });
      if (!source || !target) throw new Error('Drag source or target not found');
      const createEvent = function(type) {
        let ev = null;
        if (typeof MouseEvent === 'function') {
          try { ev = new MouseEvent(type, { bubbles: true, cancelable: true, view: window }); } catch (e) {}
        }
        if (!ev || !(ev instanceof Event)) {
          ev = new Event(type, { bubbles: true, cancelable: true });
        }
        return ev;
      };
      const data = {};
      const fakeTransfer = {
        setData: function(k, v) { data[k] = v; },
        getData: function(k) { return data[k] || ''; },
        effectAllowed: 'all',
        dropEffect: 'move',
        types: [],
        files: [],
        items: []
      };
      let transfer = null;
      if (typeof DataTransfer === 'function') {
        try { transfer = new DataTransfer(); } catch (e) {}
      }
      const actualTransfer = transfer || fakeTransfer;
      const dnd = function(el, type) {
        const ev = createEvent(type);
        try { Object.defineProperty(ev, 'dataTransfer', { value: actualTransfer, configurable: true, writable: true }); }
        catch (e) { try { ev.dataTransfer = actualTransfer; } catch (e2) {} }
        el.dispatchEvent(ev);
      };
      source.dispatchEvent(createEvent('mousedown'));
      if (source.closest('[draggable=true]') || source.getAttribute('draggable') === 'true') {
        dnd(source, 'dragstart');
        dnd(target, 'dragenter');
        dnd(target, 'dragover');
        dnd(target, 'drop');
        dnd(source, 'dragend');
      }
      target.dispatchEvent(createEvent('mouseup'));
      return true;
    })()`);
    return afterAction();
  }
  async function hover(ref) {
    await sensitiveGuard();
    await runRefAction(ref, async (id) => {
      const bareId = id.replace(/^[^:]+:/, '');
      await client.evaluate(pageId, `(() => {
        const targetId = ${JSON.stringify(id)};
        const bare = ${JSON.stringify(bareId)};
        const el = Array.from(document.querySelectorAll('[data-folio-ref],[aria-ref]')).find(function(e) {
          const r = e.getAttribute('data-folio-ref') || e.getAttribute('aria-ref');
          return r === targetId || r === bare;
        });
        if (!el) throw new Error('Element not found');
        const createEvent = function(type) {
          let ev = null;
          if (typeof MouseEvent === 'function') {
            try { ev = new MouseEvent(type, { bubbles: true }); } catch (e) {}
          }
          if (!ev || !(ev instanceof Event)) {
            ev = new Event(type, { bubbles: true });
          }
          return ev;
        };
        el.dispatchEvent(createEvent('mouseover'));
        el.dispatchEvent(createEvent('mouseenter'));
        return true;
      })()`);
    });
    return afterAction();
  }
  async function scroll(direction) {
    if (direction !== 'up' && direction !== 'down') throw new Error('direction must be "up" or "down"');
    await client.scroll(pageId, 0, direction === 'down' ? 576 : -576);
    return afterAction();
  }
  async function back() { await client.back(pageId); return snapshot(); }
  async function screenshot() { return (await client.screenshot(pageId, { format: 'png' })).toString('base64'); }
  async function lookAndClick(description, locate) {
    await sensitiveGuard();
    const frame = await client.screenshot(pageId, { format: 'png' });
    if (frame.length < 24 || frame.toString('hex', 0, 8) !== '89504e470d0a1a0a') {
      throw new Error('Arcana did not return a valid PNG frame');
    }
    const width = frame.readUInt32BE(16);
    const height = frame.readUInt32BE(20);
    const point = await locate(`data:image/png;base64,${frame.toString('base64')}`, width, height);
    if (!point) throw new Error(`she couldn't see "${description}" on the page`);
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y) ||
      point.x < 0 || point.x >= width || point.y < 0 || point.y >= height) {
      throw new Error('the selected point is outside the screenshot');
    }
    if (!frame.equals(await client.screenshot(pageId, { format: 'png' }))) {
      throw new Error('the page changed while she was looking at it; try again');
    }
    await sensitiveGuard();
    await client.clickAt(pageId, point.x, point.y);
    return { ...(await afterAction()), clickedAt: point };
  }
  async function devtools(args = {}, look) {
    const mode = String(args.do || '');
    if (!['console', 'network', 'viewport', 'run_js', 'look'].includes(mode)) {
      unsupported(`Devtools ${mode || 'action'}`);
    }
    const { url, title } = await getSnapshot();
    if (mode === 'console') {
      if (typeof client.logs !== 'function') unsupported('Devtools console');
      const { console: messages } = normalizeLogsPayload(await client.logs(pageId));
      const rank = (m) => (m.type === 'error' ? 0 : m.type === 'warning' ? 1 : 2);
      return {
        url,
        title,
        what: `Console (${messages.length} messages, errors first)`,
        devtools: [...messages].sort((a, b) => rank(a) - rank(b)).slice(0, 30).map((m) => `${m.type}: ${m.text}`),
      };
    }
    if (mode === 'network') {
      if (typeof client.logs !== 'function') unsupported('Devtools network');
      const { network: requests } = normalizeLogsPayload(await client.logs(pageId));
      const failed = requests.filter((r) => r.failure || r.status >= 400);
      const slowest = requests.filter((r) => Number.isFinite(r.ms) && r.ms >= 0).sort((a, b) => b.ms - a.ms).slice(0, 5);
      return {
        url,
        title,
        what: `Network (${requests.length} requests, ${failed.length} failed)`,
        devtools: [
          ...failed.slice(0, 20).map((r) => `failed: ${r.method} ${r.url} -- ${r.failure || `HTTP ${r.status}`}`),
          ...slowest.map((r) => `slow: ${r.ms} ms ${r.method} ${r.url}`),
        ],
      };
    }
    if (mode === 'viewport') {
      const size = VIEWPORTS[args.size];
      if (!size) throw new Error('size must be "phone", "tablet" or "desktop"');
      if (typeof client.setViewport !== 'function') unsupported('Devtools viewport');
      await client.setViewport(pageId, size.width, size.height);
      return snapshot();
    }
    await sensitiveGuard();
    if (mode === 'run_js') {
      const code = String(args.code || '').trim();
      if (!code) throw new Error('code is required: a JavaScript expression to run on the page');
      const value = await client.evaluate(pageId, code);
      return { url, title, what: 'Result', devtools: [formatJsResult(value)] };
    }
    if (!look) throw new Error("looking at the page isn't available right now");
    const png = await screenshot();
    const seen = await look(`data:image/png;base64,${png}`, String(args.question || "Describe this page's layout and anything that looks broken."));
    return { url, title, what: 'What she sees', devtools: [String(seen || '')] };
  }
  return {
    navigate, snapshot, find, click, type, select, press, scroll, back, screenshot, lookAndClick, devtools,
    url: async () => (await getSnapshot()).url,
    hover, drag, upload,
    testPage: () => unsupported('Site testing'),
  };
}

module.exports = { createArcanaPageApiSession, SENSITIVE_CHECK };
