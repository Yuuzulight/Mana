const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { createApp } = require("../server");
const { useTestAdminToken, withServer } = require("./helpers");
const { createScheduledExportPlugin } = require("../../plugins/scheduled-export-plugin/src/index");
const { chunkRichText } = require("../../plugins/scheduled-export-plugin/src/providers/notion");
const { validateJiraBaseUrl } = require("../../plugins/scheduled-export-plugin/src/providers/jira");
const scheduledExportCapability = require("../capabilities/scheduled-export-capability");

const adminFetch = useTestAdminToken();

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "mana-scheduled-export-"));
}

test("secret store encrypts provider tokens at rest and status never exposes secrets (#560)", async () => {
  const dir = makeTempDir();
  try {
    let now = 1_700_000_000_000;
    const plugin = createScheduledExportPlugin({
      dataDir: dir,
      platform: "linux", // exercise portable AES-256-GCM path consistently across OSes
      now: () => now,
      fetchImpl: async (url) => {
        assert.equal(url, "https://api.notion.com/v1/users/me");
        return new Response(JSON.stringify({ id: "bot-1", name: "Mana Workspace Bot" }), { status: 200 });
      },
    });

    const authRes = await plugin.authenticate("notion", {
      apiKey: "ntn_super_secret_token_999",
      defaultDatabaseId: "12345678123456781234567812345678",
    });
    assert.equal(authRes.authenticated, true);
    assert.equal(authRes.account, "Mana Workspace Bot");

    const rawEnc = fs.readFileSync(path.join(dir, "credentials.enc.json"), "utf8");
    assert.equal(rawEnc.includes("ntn_super_secret_token_999"), false);

    const status = plugin.getStatus();
    assert.equal(status.notion.authenticated, true);
    assert.equal(JSON.stringify(status).includes("ntn_super_secret_token_999"), false);

    // Reload cleanly from disk on a fresh instance
    const reloaded = createScheduledExportPlugin({ dataDir: dir, platform: "linux" });
    assert.equal(reloaded.getStatus().notion.authenticated, true);
    assert.equal(reloaded.getStatus().notion.account, "Mana Workspace Bot");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Notion write-back creates database pages, appends blocks, and chunks >2000 char paragraphs (#560)", async () => {
  const dir = makeTempDir();
  const requests = [];
  try {
    const plugin = createScheduledExportPlugin({
      dataDir: dir,
      platform: "linux",
      fetchImpl: async (url, init = {}) => {
        requests.push({ url, method: init.method || "GET", body: init.body ? JSON.parse(init.body) : null });
        if (url.endsWith("/users/me")) {
          return new Response(JSON.stringify({ id: "bot-n", name: "Notion Bot" }), { status: 200 });
        }
        if (url.endsWith("/pages")) {
          return new Response(JSON.stringify({ id: "page-1", url: "https://notion.so/page-1" }), { status: 200 });
        }
        if (url.includes("/blocks/") && url.endsWith("/children")) {
          return new Response(JSON.stringify({ results: [{ id: "blk-1" }] }), { status: 200 });
        }
        return new Response("unexpected", { status: 404 });
      },
    });

    await plugin.authenticate("notion", {
      apiKey: "secret_notion",
      defaultDatabaseId: "abcdefab-cdef-abcd-efab-cdefabcdefab",
    });

    const longText = "x".repeat(4100);
    assert.equal(chunkRichText(longText).length, 3);
    assert.ok(chunkRichText(longText).every((c) => c.text.content.length <= 1900));

    const dbRes = await plugin.runExport("notion", {
      title: "Weekly Digest",
      summary: "All good",
      content: longText,
      items: [{ title: "Ship #560", status: "done" }],
      tags: ["mana", "weekly"],
    });
    assert.equal(dbRes.ok, true);
    assert.equal(dbRes.mode, "database_page");
    assert.equal(dbRes.url, "https://notion.so/page-1");

    const pagePost = requests.find((r) => r.method === "POST" && r.url.endsWith("/pages"));
    assert.equal(pagePost.body.parent.database_id, "abcdefab-cdef-abcd-efab-cdefabcdefab");
    assert.equal(pagePost.body.properties.Name.title[0].text.content, "Weekly Digest");

    const appendRes = await plugin.runExport(
      "notion",
      { content: "Appended log line" },
      { appendPageId: "11112222333344445555666677778888" },
    );
    assert.equal(appendRes.mode, "append_blocks");
    assert.ok(requests.some((r) => r.method === "PATCH" && r.url.endsWith("/blocks/11112222333344445555666677778888/children")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Linear GraphQL provider verifies viewer/teams and creates issues and comments (#560)", async () => {
  const dir = makeTempDir();
  const calls = [];
  try {
    const plugin = createScheduledExportPlugin({
      dataDir: dir,
      platform: "linux",
      fetchImpl: async (url, init = {}) => {
        const body = JSON.parse(init.body);
        calls.push({ url, auth: init.headers.Authorization, query: body.query, variables: body.variables });
        if (body.query.includes("ManaVerifyViewer")) {
          return new Response(
            JSON.stringify({
              data: {
                viewer: { id: "usr-1", name: "Mana Agent", email: "mana@example.com" },
                teams: { nodes: [{ id: "team-eng", key: "ENG", name: "Engineering" }] },
              },
            }),
            { status: 200 },
          );
        }
        if (body.query.includes("ManaIssueCreate")) {
          return new Response(
            JSON.stringify({
              data: {
                issueCreate: {
                  success: true,
                  issue: { id: "iss-1", identifier: "ENG-42", title: body.variables.input.title, url: "https://linear.app/eng/ENG-42" },
                },
              },
            }),
            { status: 200 },
          );
        }
        if (body.query.includes("ManaCommentCreate")) {
          return new Response(
            JSON.stringify({
              data: {
                commentCreate: {
                  success: true,
                  comment: { id: "cmt-1", url: "https://linear.app/eng/ENG-42#cmt-1" },
                },
              },
            }),
            { status: 200 },
          );
        }
        return new Response("bad query", { status: 400 });
      },
    });

    const auth = await plugin.authenticate("linear", { apiKey: "lin_api_secret" });
    assert.equal(auth.account, "Mana Agent");
    assert.equal(auth.meta.defaultTeamId, "team-eng");

    const issueRes = await plugin.runExport("linear", {
      title: "Automate backlog triage",
      summary: "Daily summary",
      items: ["Verify CI", "Close #560"],
    });
    assert.equal(issueRes.mode, "issue_create");
    assert.equal(issueRes.identifier, "ENG-42");

    const commentRes = await plugin.runExport("linear", "Follow-up note", { issueId: "iss-1" });
    assert.equal(commentRes.mode, "issue_comment");
    assert.equal(commentRes.id, "cmt-1");
    assert.equal(calls.every((c) => c.auth === "lin_api_secret"), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Jira provider validates HTTPS/public URLs, builds ADF, and creates issues/comments (#560)", async () => {
  assert.throws(() => validateJiraBaseUrl("http://acme.atlassian.net"), /https/);
  assert.throws(() => validateJiraBaseUrl("https://127.0.0.1"), /local\/private/);
  assert.throws(() => validateJiraBaseUrl("https://user:pass@acme.atlassian.net"), /credentials/);
  assert.equal(validateJiraBaseUrl("https://acme.atlassian.net/jira/"), "https://acme.atlassian.net");

  const dir = makeTempDir();
  const calls = [];
  try {
    const plugin = createScheduledExportPlugin({
      dataDir: dir,
      platform: "linux",
      fetchImpl: async (url, init = {}) => {
        calls.push({ url, auth: init.headers.Authorization, body: init.body ? JSON.parse(init.body) : null });
        if (url.endsWith("/rest/api/3/myself")) {
          return new Response(JSON.stringify({ accountId: "acc-1", displayName: "Mana Bot" }), { status: 200 });
        }
        if (url.endsWith("/rest/api/3/issue")) {
          return new Response(JSON.stringify({ id: "10001", key: "MANA-7" }), { status: 201 });
        }
        if (url.endsWith("/rest/api/3/issue/MANA-7/comment")) {
          return new Response(JSON.stringify({ id: "20002" }), { status: 201 });
        }
        return new Response("not found", { status: 404 });
      },
    });

    await plugin.authenticate("jira", {
      baseUrl: "https://mana-team.atlassian.net",
      email: "bot@mana.example",
      apiToken: "jira_token_abc",
      defaultProjectKey: "MANA",
    });
    const expectedBasic = `Basic ${Buffer.from("bot@mana.example:jira_token_abc").toString("base64")}`;
    assert.equal(calls[0].auth, expectedBasic);

    const created = await plugin.runExport("jira", {
      title: "Jira write-back",
      summary: "Daily sprint notes",
      items: ["Completed API integration"],
    }, { labels: ["mana"] });
    assert.equal(created.key, "MANA-7");
    assert.equal(created.url, "https://mana-team.atlassian.net/browse/MANA-7");
    assert.equal(calls[1].body.fields.description.type, "doc");
    assert.equal(calls[1].body.fields.project.key, "MANA");

    const commented = await plugin.runExport("jira", "Update from Mana", { issueKey: "MANA-7" });
    assert.equal(commented.mode, "issue_comment");
    assert.equal(commented.id, "20002");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("schedules persist across restarts, runDueSchedules honors cadence, and local-only blocks exports (#560)", async () => {
  const dir = makeTempDir();
  let fakeNow = 1_700_000_000_000;
  let exportedCount = 0;
  try {
    const plugin = createScheduledExportPlugin({
      dataDir: dir,
      platform: "linux",
      now: () => fakeNow,
      dataBuilder: (s) => ({ title: `Digest: ${s.name}`, content: "Freshly generated summary" }),
      fetchImpl: async (url) => {
        if (url.endsWith("/users/me")) {
          return new Response(JSON.stringify({ id: "bot-1", name: "Mana Bot" }), { status: 200 });
        }
        exportedCount++;
        return new Response(JSON.stringify({ id: `pg-${exportedCount}`, url: `https://notion.so/pg-${exportedCount}` }), { status: 200 });
      },
    });

    await plugin.authenticate("notion", {
      apiKey: "ntn_secret",
      defaultDatabaseId: "12345678123456781234567812345678",
    });

    const sched = plugin.createSchedule({
      name: "Hourly Engineering Digest",
      provider: "notion",
      cadence: "hourly",
    });
    assert.equal(sched.nextRunAt, fakeNow + 60 * 60 * 1000);

    // Not due yet
    const early = await plugin.runDueSchedules(fakeNow + 10_000);
    assert.equal(early.ran, 0);

    // Advance clock past 1 hour and simulate restart with new instance
    fakeNow += 61 * 60 * 1000;
    const restarted = createScheduledExportPlugin({
      dataDir: dir,
      platform: "linux",
      now: () => fakeNow,
      dataBuilder: (s) => ({ title: `Digest: ${s.name}`, content: "Restarted summary" }),
      fetchImpl: async () => new Response(JSON.stringify({ id: "pg-restarted", url: "https://notion.so/pg-restarted" }), { status: 200 }),
    });
    const due = await restarted.runDueSchedules();
    assert.equal(due.ran, 1);
    assert.equal(due.results[0].ok, true);
    assert.equal(restarted.getHistory(5).length, 1);
    assert.equal(restarted.listSchedules()[0].lastRunAt, fakeNow);

    // Local-only mode refuses outbound export
    const localOnlyPlugin = createScheduledExportPlugin({
      dataDir: dir,
      platform: "linux",
      env: { MANA_LOCAL_ONLY: "1" },
    });
    await assert.rejects(
      () => localOnlyPlugin.authenticate("notion", { apiKey: "ntn_x" }),
      /Local-only mode is on/,
    );
    await assert.rejects(
      () => localOnlyPlugin.runExport("notion", { content: "blocked" }),
      /Local-only mode is on/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("HTTP routes (/scheduled-export/*) work end-to-end with admin auth and health reporting (#560)", async () => {
  const dir = makeTempDir();
  try {
    const fakePlugin = createScheduledExportPlugin({
      dataDir: dir,
      platform: "linux",
      fetchImpl: async (url) => {
        if (url.endsWith("/users/me")) {
          return new Response(JSON.stringify({ id: "bot-http", name: "HTTP Bot" }), { status: 200 });
        }
        return new Response(JSON.stringify({ id: "page-http", url: "https://notion.so/page-http" }), { status: 200 });
      },
    });

    const pluginSettingsStore = {
      isEnabled: (key, def) => (key === "@mana/scheduled-export" ? true : Boolean(def)),
      setEnabled: (_k, v) => Boolean(v),
      getConsent: () => true,
      setConsent: () => true,
    };

    const app = createApp({
      scheduledExportPlugin: fakePlugin,
      pluginSettingsStore,
    });

    await withServer(app, async (baseUrl) => {
      // Unauthenticated mutation is rejected
      const unauth = await fetch(`${baseUrl}/scheduled-export/export`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ providerName: "notion", data: { content: "hi" } }),
      });
      assert.equal(unauth.status, 401);

      const authRes = await adminFetch(`${baseUrl}/scheduled-export/authenticate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          providerName: "notion",
          options: { apiKey: "ntn_http_secret", defaultDatabaseId: "12345678123456781234567812345678" },
        }),
      });
      assert.equal(authRes.status, 200);
      assert.equal((await authRes.json()).authenticated, true);

      const statusRes = await adminFetch(`${baseUrl}/scheduled-export/status`);
      assert.equal(statusRes.status, 200);
      const statusBody = await statusRes.json();
      assert.equal(statusBody.notion.authenticated, true);
      assert.equal(statusBody.linear.authenticated, false);

      const createSched = await adminFetch(`${baseUrl}/scheduled-export/schedules`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Daily Notes", provider: "notion", cadence: "daily" }),
      });
      assert.equal(createSched.status, 201);
      const schedId = (await createSched.json()).schedule.id;

      const runSched = await adminFetch(`${baseUrl}/scheduled-export/schedules/${schedId}/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(runSched.status, 200);
      assert.equal((await runSched.json()).result.url, "https://notion.so/page-http");

      const histRes = await adminFetch(`${baseUrl}/scheduled-export/history`);
      assert.equal(histRes.status, 200);
      assert.equal((await histRes.json()).history.length, 1);

      const healthRes = await adminFetch(`${baseUrl}/health`);
      const healthBody = await healthRes.json();
      assert.equal(healthBody.components["@mana/scheduled-export"].status, "healthy");
      assert.equal(healthBody.components["@mana/scheduled-export"].authenticatedProviders, 1);
      assert.equal(healthBody.components["@mana/scheduled-export"].activeSchedules, 1);

      const delSched = await adminFetch(`${baseUrl}/scheduled-export/schedules/${schedId}`, {
        method: "DELETE",
      });
      assert.equal(delSched.status, 200);

      const disc = await adminFetch(`${baseUrl}/scheduled-export/disconnect`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ providerName: "notion" }),
      });
      assert.equal(disc.status, 200);
      assert.equal((await disc.json()).authenticated, false);
    });

    // Prompt context contribution helper works cleanly when enabled
    const cap = scheduledExportCapability.createScheduledExportCapability();
    const ctxText = cap.contributePromptContext("Push summary to Notion please", {
      pluginSettingsStore,
      scheduledExportPlugin: fakePlugin,
    });
    assert.match(ctxText, /Scheduled Export Context/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
