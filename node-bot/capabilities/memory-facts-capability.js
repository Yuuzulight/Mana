const rateLimit = require("express-rate-limit");
const { factTrust, factVisibility } = require("../acp-memory-store");
const { askMemory, applyMemoryChanges } = require("../memory-ask");

const KEY = "memoryFacts";
// ponytail: fixed bound so the native view's layout stays readable and
// cheap (<= 2x this many nodes); add paging/zoom if 150 ever hides too much.
const MEMORY_GRAPH_MAX_EDGES = 150;

// server.js already applies an app-wide rate limiter before
// registerCapabilities runs, so these routes are covered in practice --
// but CodeQL's static analysis doesn't trace that indirection through
// registerRoutes(app, context), and flags routes registered this way as
// unprotected. A route-local limiter closes the gap CodeQL can actually see.
const adminMemoryRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: Number(process.env.MANA_RATE_LIMIT_MAX || 300),
  standardHeaders: true,
  legacyHeaders: false,
});

// Issue #324: admin surface for acp-memory-store.js's remembered-fact store
// (memory__remember/rememberFact) -- the one carrying unverifiedSource
// (issue #317), status, and correction history. Previously the only way to
// inspect any of that was reading facts.json by hand. Distinct from
// background-memory-capability.js, which admins a different memory system
// entirely (Mana's own compacted summary/audit log).
function registerMemoryFactsRoutes(app, context = {}) {
  const checkAdminAuth = context.checkAdminAuth;
  const acpMemoryStore = context.acpMemoryStore;
  const workspace = context.memoryWorkspace;

  if (workspace) {
    const localWorkspace = (req, res, next) => {
      if (!checkAdminAuth(req, res)) return;
      if (!context.isLocalAdminRequest?.(req)) return res.status(403).json({ error: 'Memory workspace is available only on this PC.' });
      res.set('Cache-Control', 'no-store');
      next();
    };
    app.get('/admin/memory/workspace', adminMemoryRateLimiter, localWorkspace, (_req, res) => res.json(workspace.inspect()));
    app.get('/admin/memory/workspace/skills/:name', adminMemoryRateLimiter, localWorkspace, (req, res) => {
      const skill = workspace.openSkill(req.params.name);
      return skill ? res.json(skill) : res.status(404).json({ error: 'This skill is unavailable in the current memory scope.' });
    });
    app.post('/admin/memory/workspace/:id/confirm', adminMemoryRateLimiter, localWorkspace, (req, res) => {
      const result = workspace.confirm(req.params.id);
      if (!result) return res.status(409).json({ error: 'This suggestion or its evidence has changed. Refresh memory to review it again.' });
      return res.json(result);
    });
  }

  app.get("/admin/memory/facts", adminMemoryRateLimiter, (req, res) => {
    if (!checkAdminAuth(req, res)) return;
    try {
      // Issue #673: trust is derived (factTrust), shown alongside each fact.
      // #1331: a deleted fact is "stale" -- gone from the list.
      const facts = acpMemoryStore
        .listFacts()
        .filter((fact) => fact.status !== "stale")
        // #1596: visibility is shown resolved -- an old fact without one is private.
        .map((fact) => ({ ...fact, trust: factTrust(fact), visibility: factVisibility(fact) }));
      return res.json({ ok: true, facts });
    } catch (e) {
      return res.status(500).json({ ok: false, error: String(e) });
    }
  });

  // #1331: add a fact by hand from the launcher. Body {key, text, trigger?};
  // the user's own words, so it's active at once. 400 on a blank key/text or
  // when the key already has a live fact (edit that one instead).
  app.post("/admin/memory/facts", adminMemoryRateLimiter, (req, res) => {
    if (!checkAdminAuth(req, res)) return;
    try {
      const key = typeof req.body?.key === "string" ? req.body.key.trim() : "";
      const text = typeof req.body?.text === "string" ? req.body.text.trim() : "";
      const trigger = typeof req.body?.trigger === "string" ? req.body.trigger.trim() : "";
      if (!key) return res.status(400).json({ ok: false, error: "key can't be empty" });
      if (!text) return res.status(400).json({ ok: false, error: "text can't be empty" });
      const lowerKey = key.toLowerCase();
      const taken = acpMemoryStore
        .listFacts()
        .some((f) => ["active", "pending"].includes(f.status) && f.key.toLowerCase() === lowerKey);
      if (taken) return res.status(400).json({ ok: false, error: "a fact with that key already exists" });
      const result = acpMemoryStore.rememberFact({
        key,
        text,
        action: "insert",
        source: "human",
        origin: { kind: "user_stated" },
        ...(trigger ? { trigger, triggerUserWords: trigger } : {}),
        // #1426: what it's about; the store keeps "other" for anything else.
        ...(typeof req.body?.category === "string" ? { category: req.body.category } : {}),
      });
      return res.json({ ok: true, ...result });
    } catch (e) {
      return res.status(500).json({ ok: false, error: String(e) });
    }
  });

  // #1331: really remove a fact (live or archived) -- unlike archive it
  // doesn't stay in Archived/; the vault sync drops its note.
  app.delete("/admin/memory/facts/:key", adminMemoryRateLimiter, (req, res) => {
    if (!checkAdminAuth(req, res)) return;
    try {
      const result = acpMemoryStore.rememberFact({
        key: req.params.key,
        action: "remove",
        source: "human",
        origin: { kind: "user_stated" },
      });
      return res.status(result.found ? 200 : 404).json({ ...result, ok: result.found });
    } catch (e) {
      return res.status(500).json({ ok: false, error: String(e) });
    }
  });

  // Issue #641: read-only data for the native launcher's memory-graph view
  // -- the strongest Hebbian edges (#295), each endpoint's ontology type
  // (#432), and every fact's validity window(s) (#431), superseded ones
  // included so the view can show them on a timeline instead of hiding them.
  app.get("/admin/memory/graph", adminMemoryRateLimiter, (req, res) => {
    if (!checkAdminAuth(req, res)) return;
    try {
      const graph = acpMemoryStore.memoryGraph;
      const allEdges = graph ? graph.listStrongestEdges(MEMORY_GRAPH_MAX_EDGES) : [];
      const keys = [...new Set(allEdges.flatMap((edge) => [edge.a, edge.b]))];
      // Typed as "not a real entity" by the ontology pass -- noise, not memory.
      const nodes = acpMemoryStore.describeEntities(keys).filter((node) => node.type !== "not_an_entity");
      const shown = new Set(nodes.map((node) => node.key));
      const edges = allEdges.filter((edge) => shown.has(edge.a) && shown.has(edge.b));

      const facts = [];
      for (const fact of acpMemoryStore.listFacts().filter((f) => f.status !== "stale")) {
        facts.push({
          key: fact.key,
          text: fact.text,
          validFrom: fact.validFrom || fact.createdAt || null,
          invalidatedAt: fact.invalidatedAt || null,
        });
        for (const past of Array.isArray(fact.history) ? fact.history : []) {
          facts.push({ key: fact.key, text: past.text, validFrom: past.validFrom || null, invalidatedAt: past.invalidatedAt || null });
        }
      }
      // Newest first. Plain string order is time order for ISO timestamps
      // (localeCompare's collation isn't guaranteed to be).
      const from = (fact) => fact.validFrom || "";
      facts.sort((x, y) => (from(x) < from(y) ? 1 : from(x) > from(y) ? -1 : 0));

      return res.json({ ok: true, nodes, edges, facts });
    } catch (e) {
      return res.status(500).json({ ok: false, error: String(e) });
    }
  });

  // Reuses rememberFact's existing "archive" action (issue #277) -- marks a
  // still-true fact as no-longer-worth-auto-surfacing without deleting it,
  // same as the model itself can already do via the memory tool.
  app.post("/admin/memory/facts/:key/archive", adminMemoryRateLimiter, (req, res) => {
    if (!checkAdminAuth(req, res)) return;
    try {
      const result = acpMemoryStore.rememberFact({
        key: req.params.key,
        action: "archive",
        source: "human",
      });
      return res.json({ ok: true, ...result });
    } catch (e) {
      return res.status(500).json({ ok: false, error: String(e) });
    }
  });

  // #1426: Settings' Restore on an archived fact makes it live again (the
  // latest archived one under that key); 409 when another live fact has
  // taken the key since, 404 when nothing archived has it.
  app.post("/admin/memory/facts/:key/restore", adminMemoryRateLimiter, (req, res) => {
    if (!checkAdminAuth(req, res)) return;
    try {
      const key = String(req.params.key || "").toLowerCase();
      const fact = acpMemoryStore
        .listFacts()
        .filter((f) => f.status === "archived" && f.key.toLowerCase() === key)
        .pop();
      if (!fact) return res.status(404).json({ ok: false, error: "nothing archived has that name" });
      const result = acpMemoryStore.restoreFact(fact, { kind: "user_stated" });
      if (!result.restored) return res.status(409).json({ ok: false, error: "another fact has that name now" });
      return res.json({ ok: true, ...result });
    } catch (e) {
      return res.status(500).json({ ok: false, error: String(e) });
    }
  });

  // #1426: Settings' "Tell Mana what to remember or change". Ask: her
  // suggested change, nothing written ({reply, changes}; 503 when her model
  // isn't loaded). Apply: Save it, the same changes as my own words.
  app.post("/admin/memory/ask", adminMemoryRateLimiter, async (req, res) => {
    if (!checkAdminAuth(req, res)) return;
    try {
      const answer = await askMemory({ store: acpMemoryStore, runModel: context.runLocalReply, request: req.body?.text, gate: context.memoryGate });
      if (answer.error) return res.status(answer.status).json({ ok: false, error: answer.error });
      return res.json({ ok: true, ...answer });
    } catch (e) {
      return res.status(500).json({ ok: false, error: String(e) });
    }
  });

  app.post("/admin/memory/ask/apply", adminMemoryRateLimiter, (req, res) => {
    if (!checkAdminAuth(req, res)) return;
    try {
      return res.json({ ok: true, ...applyMemoryChanges({ store: acpMemoryStore, changes: req.body?.changes, gate: context.memoryGate }) });
    } catch (e) {
      return res.status(500).json({ ok: false, error: String(e) });
    }
  });

  // Issue #673: every logged change to one fact key (facts-log.jsonl),
  // oldest first -- before/after for the diff, origin for the blame.
  // Rolling back is snapshot__restore on a memory-fact snapshot (approval-
  // gated), not a route here.
  app.get("/admin/memory/facts/:key/history", adminMemoryRateLimiter, (req, res) => {
    if (!checkAdminAuth(req, res)) return;
    try {
      return res.json({ ok: true, key: req.params.key, entries: acpMemoryStore.getFactHistory(req.params.key) });
    } catch (e) {
      return res.status(500).json({ ok: false, error: String(e) });
    }
  });

  // Issue #663: confirm a pending (auto-picked-up) fact, making it active.
  app.post("/admin/memory/facts/:key/confirm", adminMemoryRateLimiter, (req, res) => {
    if (!checkAdminAuth(req, res)) return;
    try {
      const result = acpMemoryStore.rememberFact({
        key: req.params.key,
        action: "confirm",
        source: "human",
      });
      return res.status(result.found ? 200 : 404).json({ ...result, ok: result.found });
    } catch (e) {
      return res.status(500).json({ ok: false, error: String(e) });
    }
  });

  // Issue #674: pin/unpin a fact so it is injected every turn. Body
  // {pinned: boolean}; anything but a literal true unpins.
  app.post("/admin/memory/facts/:key/pin", adminMemoryRateLimiter, (req, res) => {
    if (!checkAdminAuth(req, res)) return;
    try {
      const result = acpMemoryStore.setFactPinned(req.params.key, req.body?.pinned === true);
      return res.status(result.found ? 200 : 404).json({ ok: result.found, ...result });
    } catch (e) {
      return res.status(500).json({ ok: false, error: String(e) });
    }
  });

  // Q29 (#698): edit a live fact's text -- and a standing intent's trigger
  // -- from Settings. Goes through rememberFact's patch like any other
  // write, so the old value lands in the fact's history and facts-log.
  // A trigger typed here is the user's own words, so it replaces both
  // wordings. Body {text, trigger?}; 404 when no live fact has that key.
  app.patch("/admin/memory/facts/:key", adminMemoryRateLimiter, (req, res) => {
    if (!checkAdminAuth(req, res)) return;
    try {
      const key = String(req.params.key || "").toLowerCase();
      const existing = acpMemoryStore
        .listFacts()
        .find((f) => ["active", "pending"].includes(f.status) && f.key.toLowerCase() === key);
      if (!existing) return res.status(404).json({ ok: false, error: "no live fact with that key" });
      const text = typeof req.body?.text === "string" ? req.body.text : existing.text;
      if (!text.trim()) return res.status(400).json({ ok: false, error: "text can't be empty" });
      const trigger = typeof req.body?.trigger === "string" && existing.trigger ? req.body.trigger.trim() : "";
      const result = acpMemoryStore.rememberFact({
        key: existing.key,
        text,
        action: "patch",
        source: "human",
        origin: { kind: "user_stated" },
        ...(trigger ? { trigger, triggerUserWords: trigger } : {}),
        // #1426: moving it to another group, alone or with an edit.
        ...(typeof req.body?.category === "string" ? { category: req.body.category } : {}),
      });
      return res.json({ ok: true, ...result });
    } catch (e) {
      return res.status(500).json({ ok: false, error: String(e) });
    }
  });

  // #1390: the dry-run plan (what maintenance would do, what it keeps, how
  // big each store is). Changes nothing.
  app.get("/admin/memory/maintenance", adminMemoryRateLimiter, (req, res) => {
    if (!checkAdminAuth(req, res)) return;
    const maintenance = context.getMemoryMaintenance?.();
    if (!maintenance) return res.status(503).json({ ok: false, error: "memory maintenance isn't available" });
    try {
      return res.json({ ok: true, ...maintenance.plan(), status: maintenance.status() });
    } catch (e) {
      return res.status(500).json({ ok: false, error: String(e) });
    }
  });

  // #1390: runs the auto steps plus the needs-approval steps named in the
  // body {approve: [stepIds]} -- that list is the approval.
  app.post("/admin/memory/maintenance/run", adminMemoryRateLimiter, async (req, res) => {
    if (!checkAdminAuth(req, res)) return;
    const maintenance = context.getMemoryMaintenance?.();
    if (!maintenance) return res.status(503).json({ ok: false, error: "memory maintenance isn't available" });
    try {
      const approve = Array.isArray(req.body?.approve) ? req.body.approve.map(String) : [];
      return res.json({ ok: true, ...(await maintenance.run({ mode: "approved", approve })) });
    } catch (e) {
      return res.status(500).json({ ok: false, error: String(e) });
    }
  });

  // Issue #698: pause/resume a standing intent (a fact with a trigger) --
  // a paused one never fires. Body {paused: boolean}, same shape as pin.
  app.post("/admin/memory/facts/:key/pause", adminMemoryRateLimiter, (req, res) => {
    if (!checkAdminAuth(req, res)) return;
    try {
      const result = acpMemoryStore.setFactPaused(req.params.key, req.body?.paused === true);
      return res.status(result.found ? 200 : 404).json({ ok: result.found, ...result });
    } catch (e) {
      return res.status(500).json({ ok: false, error: String(e) });
    }
  });

  // #1596: mark a fact private or public. Body {visibility: "private" |
  // "public"}. A public fact can reach the prompt while stream-safe is on.
  app.post("/admin/memory/facts/:key/visibility", adminMemoryRateLimiter, (req, res) => {
    if (!checkAdminAuth(req, res)) return;
    const visibility = req.body?.visibility;
    if (visibility !== "private" && visibility !== "public") {
      return res.status(400).json({ ok: false, error: "visibility must be 'private' or 'public'" });
    }
    try {
      const result = acpMemoryStore.setFactVisibility(req.params.key, visibility);
      return res.status(result.found ? 200 : 404).json({ ok: result.found, ...result });
    } catch (e) {
      return res.status(500).json({ ok: false, error: String(e) });
    }
  });

  // #1596: the memory scope -- private, or public (stream-safe) -- and why.
  // GET: {scope, mode, reasons, engagedAt, detectedApps, signals, autoDetect}.
  // POST {mode: "auto" | "public" | "private"} picks the mode; POST {signal,
  // active} is another part of Mana reporting a capture of its own (a
  // screen share, a recording) starting or ending.
  const memoryGate = () => context.memoryGate || null;
  app.get("/api/memory/scope", adminMemoryRateLimiter, (req, res) => {
    if (!checkAdminAuth(req, res)) return;
    const gate = memoryGate();
    if (!gate) return res.status(503).json({ ok: false, error: "memory gate is not running" });
    return res.json({ ok: true, ...gate.getStatus() });
  });

  app.post("/api/memory/scope", adminMemoryRateLimiter, (req, res) => {
    if (!checkAdminAuth(req, res)) return;
    const gate = memoryGate();
    if (!gate) return res.status(503).json({ ok: false, error: "memory gate is not running" });
    try {
      if (typeof req.body?.signal === "string") {
        return res.json({ ok: true, ...gate.setSignal(req.body.signal, req.body.active === true) });
      }
      if (typeof req.body?.mode === "string") {
        return res.json({ ok: true, ...gate.setMode(req.body.mode) });
      }
      return res.status(400).json({ ok: false, error: "send {mode} or {signal, active}" });
    } catch (e) {
      return res.status(400).json({ ok: false, error: e?.message || String(e) });
    }
  });
}

const memoryFactsCapability = {
  key: KEY,
  registerRoutes: registerMemoryFactsRoutes,
  getHealth: () => ({
    status: "configured",
    configured: true,
    message: "Memory facts admin routes are available (list, history, edit, archive, confirm, pin, pause, visibility, scope).",
  }),
};

module.exports = {
  registerMemoryFactsRoutes,
  memoryFactsCapability,
};
