const { createHash } = require("node:crypto");
const { sensitiveInPage } = require("./browser-automation");
const checkSensitive = `(${sensitiveInPage.toString()})() ?? false`;
const approvalType = "arcana-panel";
const refused = code => ({ ok: false, code });

function web(value) {
  if (typeof value !== "string" || !/^https?:\/\//i.test(value) || /[\s\\?#]/.test(value)) return false;
  const url = new URL(value);
  return !url.username && !url.password && url.href === value;
}

// Only reduced control metadata crosses IPC. Never forward body text, values or errors.
async function snapshot(client, pageId, signal) {
  signal.throwIfAborted();
  const raw = await client.snapshot(pageId, { signal });
  signal.throwIfAborted();
  const sensitive = !!raw.sensitive || raw.elements?.some(e => e.sensitive || e.type === "password") || await client.evaluate(pageId, checkSensitive, { signal }) !== false;
  const elements = sensitive ? [] : raw.elements.map(({ reference, role, name, type, disabled, sensitive }) =>
    sensitive || type === "password" ? { sensitive: true } : { reference, role, name, type, disabled });
  const view = { url: raw.url, truncated: !!raw.truncated, sensitive, elements };
  return { ...view, revision: createHash("sha256").update(JSON.stringify(view)).digest("hex") };
}

async function executePanel({ action, sessionId, gate, signal, client, active, tabs, guard, open, activate, handoff }) {
  const { op, url, pageId, before, ref, value } = action;
  const find = id => tabs.find(t => t.pageId === id);
  const stale = () => refused("stale_reference");
  const policy = () => refused("policy_refused");
  guard();
  if (op === "tabs") {
    const ordered = tabs.slice();
    const rows = [];
    for (const tab of ordered) {
      guard();
      const snap = await client.snapshot(tab.pageId, { signal });
      rows.push({ targetId: tab.pageId, title: snap.title, url: snap.url });
    }
    guard();
    if (tabs.length !== ordered.length || ordered.some((tab, i) => tab !== tabs[i])) return stale();
    return { ok: true, tabs: rows };
  }
  if (op === "snapshot") {
    if (pageId !== active) return stale();
    const result = await snapshot(client, pageId, signal);
    guard();
    return { ok: true, snapshot: result };
  }
  const control = ["click", "fill", "select"].includes(op);
  if (!control && !["navigate", "open", "activate", "handoff"].includes(op)) return policy();
  if (op !== "activate" && !web(url)) return policy();
  if (op === "activate" && !find(pageId)) return stale();
  if (before !== undefined && !find(before)) return stale();
  if ((control || op === "navigate") && pageId !== active) return stale();
  if (control && (typeof ref !== "string" || !ref || (op !== "click" && typeof value !== "string"))) return policy();

  async function target() {
    const snap = await snapshot(client, active, signal);
    if (snap.revision !== action.revision) return null;
    const current = new URL(snap.url);
    current.search = current.hash = "";
    const matches = snap.elements.filter(e => e.reference === ref);
    const el = matches[0];
    if (current.href !== url || snap.truncated || snap.sensitive || matches.length !== 1 || el.disabled ||
        snap.elements.filter(e => e.role === el.role && e.name === el.name).length !== 1) return null;
    return JSON.stringify([snap.url, el.role, el.name, el.type]);
  }
  const source = op === "navigate" ? (await client.snapshot(active, { signal })).url : null;
  const expected = control ? await target() : null;
  if (control && !expected) return stale();
  guard();
  // The gate logs payloads. Keep all fill/select values in this request closure.
  const outcome = await gate.requestApproval(approvalType, {
    forceReview: true, wait: true, signal,
    summary: `Arcana ${op} on page ${pageId ?? active}${url ? " · " + url : ""}${control ? " · " + ref + " " + JSON.parse(expected)[2] : ""}`,
    payload: { op, sessionId, active, pageId: pageId ?? active },
  });
  if (outcome.status !== "approved" || outcome.result !== true || outcome.guardianCleared) return refused("approval_required");
  guard();
  if (op === "navigate" && (await client.snapshot(active, { signal })).url !== source) return stale();
  if (control && await target() !== expected) return stale();
  guard();
  if (op === "activate") {
    const index = tabs.indexOf(find(pageId));
    if (index < 0) return stale();
    activate(index);
  } else if (op === "open") {
    if (before !== undefined && !find(before)) return stale();
    return open(url, { signal, guard, before });
  } else if (op === "handoff") await handoff(url);
  else {
    const result = op === "navigate" ? await client.navigate(active, url, { signal })
      : op === "click" ? await client.click(active, ref, { signal })
      : await client[op](active, ref, value, { signal });
    if (result?.ok === false) return policy();
  }
  return { ok: true };
}

module.exports = { executePanel, approvalType, refused };
