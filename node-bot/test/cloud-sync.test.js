const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { createApp } = require("../server");
const { useTestAdminToken, withServer } = require("./helpers");
const { createCloudSyncPlugin, PROVIDERS } = require("../../plugins/cloud-sync-plugin/src/index");
const { sanitizeErrorMessage } = require("../../plugins/cloud-sync-plugin/src/secret-store");
const cloudSyncCapability = require("../capabilities/cloud-sync-capability");

const adminFetch = useTestAdminToken();

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "mana-cloud-sync-"));
}

test("lazy init, encrypted token storage, DPAPI entropy, and secret stripping (#559)", async () => {
  const baseDir = makeTempDir();
  const lazyDir = path.join(baseDir, "nested-lazy-dir");
  try {
    // Instantiating plugin never creates directories or files eagerly
    const plugin = createCloudSyncPlugin({
      dataDir: lazyDir,
      platform: "linux",
      fetchImpl: async (url) => {
        assert.equal(url, "https://www.googleapis.com/drive/v3/about?fields=user");
        return new Response(
          JSON.stringify({ user: { displayName: "Ada Lovelace", emailAddress: "ada@example.com" } }),
          { status: 200 },
        );
      },
    });
    assert.equal(fs.existsSync(lazyDir), false);
    assert.deepEqual(Object.keys(plugin.getStatus()), [...PROVIDERS]);
    assert.equal(fs.existsSync(lazyDir), false);

    const authRes = await plugin.authenticate("gdrive", {
      accessToken: "ya29.super_secret_access_token",
      refreshToken: "1//super_secret_refresh_token",
      clientId: "client-id-123",
      clientSecret: "super_secret_client_secret",
      expiresIn: 3600,
    });
    assert.equal(authRes.provider, "google-drive");
    assert.equal(authRes.authenticated, true);
    assert.equal(authRes.mounted, true);
    assert.equal(authRes.account, "Ada Lovelace");

    const rawEnc = fs.readFileSync(path.join(lazyDir, "credentials.enc.json"), "utf8");
    assert.equal(rawEnc.includes("ya29.super_secret_access_token"), false);
    assert.equal(rawEnc.includes("1//super_secret_refresh_token"), false);
    assert.equal(rawEnc.includes("super_secret_client_secret"), false);

    const status = plugin.getStatus();
    assert.equal(status["google-drive"].authenticated, true);
    assert.equal(status["google-drive"].mounted, true);
    assert.equal(status["google-drive"].hasRefreshToken, true);
    const statusJson = JSON.stringify(status);
    assert.equal(statusJson.includes("ya29.super_secret_access_token"), false);
    assert.equal(statusJson.includes("1//super_secret_refresh_token"), false);
    assert.equal(statusJson.includes("super_secret_client_secret"), false);

    // Reload from disk on a fresh instance
    const reloaded = createCloudSyncPlugin({ dataDir: lazyDir, platform: "linux" });
    assert.equal(reloaded.getStatus()["google-drive"].authenticated, true);
    assert.equal(reloaded.getStatus()["google-drive"].account, "Ada Lovelace");

    // Windows DPAPI path uses entropy "Mana.CloudSync"
    const dpapiCalls = [];
    const winDir = path.join(baseDir, "win-dpapi");
    const winPlugin = createCloudSyncPlugin({
      dataDir: winDir,
      platform: "win32",
      dpapi: {
        protect(val, entropy) {
          dpapiCalls.push({ op: "protect", entropy });
          return Buffer.from(val, "utf8").toString("base64");
        },
        unprotect(blob, entropy) {
          dpapiCalls.push({ op: "unprotect", entropy });
          return Buffer.from(blob, "base64").toString("utf8");
        },
      },
      fetchImpl: async () =>
        new Response(JSON.stringify({ name: { display_name: "Win User" }, account_id: "dbid:1" }), { status: 200 }),
    });
    await winPlugin.authenticate("dropbox", { accessToken: "sl.win_secret" });
    assert.equal(dpapiCalls[0].op, "protect");
    assert.equal(dpapiCalls[0].entropy, "Mana.CloudSync");

    // Error sanitizer redacts tokens
    const sanitized = sanitizeErrorMessage("Authorization: Bearer secret_abc&access_token=xyz123");
    assert.equal(sanitized.includes("secret_abc"), false);
    assert.equal(sanitized.includes("xyz123"), false);
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test("Google Drive verify, refreshToken, listFiles, readFile, writeFile, and deleteFile (#559)", async () => {
  const dir = makeTempDir();
  const calls = [];
  let fakeNow = 1_700_000_000_000;
  try {
    const plugin = createCloudSyncPlugin({
      dataDir: dir,
      platform: "linux",
      now: () => fakeNow,
      fetchImpl: async (url, init = {}) => {
        const method = init.method || "GET";
        calls.push({ url, method, auth: init.headers?.Authorization, body: init.body });

        if (url === "https://www.googleapis.com/drive/v3/about?fields=user") {
          return new Response(
            JSON.stringify({ user: { displayName: "Drive Owner", emailAddress: "drive@example.com" } }),
            { status: 200 },
          );
        }
        if (url === "https://oauth2.googleapis.com/token") {
          return new Response(
            JSON.stringify({ access_token: "ya29.refreshed", expires_in: 7200, token_type: "Bearer" }),
            { status: 200 },
          );
        }
        if (url.startsWith("https://www.googleapis.com/drive/v3/files?") && method === "GET") {
          if (url.includes("name+%3D+%27notes.txt%27") || url.includes("name%20%3D%20'notes.txt'")) {
            return new Response(JSON.stringify({ files: [] }), { status: 200 });
          }
          return new Response(
            JSON.stringify({
              files: [
                { id: "f-1", name: "notes.txt", mimeType: "text/plain", size: "12" },
                { id: "doc-1", name: "Spec", mimeType: "application/vnd.google-apps.document" },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.startsWith("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart")) {
          return new Response(
            JSON.stringify({ id: "f-new", name: "notes.txt", mimeType: "text/plain; charset=utf-8", size: "11" }),
            { status: 200 },
          );
        }
        if (url === "https://www.googleapis.com/drive/v3/files/f-1?fields=id,name,mimeType,size,modifiedTime&supportsAllDrives=true") {
          return new Response(
            JSON.stringify({ id: "f-1", name: "notes.txt", mimeType: "text/plain", size: "12" }),
            { status: 200 },
          );
        }
        if (url === "https://www.googleapis.com/drive/v3/files/f-1?alt=media&supportsAllDrives=true") {
          return new Response("hello drive", { status: 200 });
        }
        if (url === "https://www.googleapis.com/drive/v3/files/doc-1?fields=id,name,mimeType,size,modifiedTime&supportsAllDrives=true") {
          return new Response(
            JSON.stringify({ id: "doc-1", name: "Spec", mimeType: "application/vnd.google-apps.document" }),
            { status: 200 },
          );
        }
        if (url.startsWith("https://www.googleapis.com/drive/v3/files/doc-1/export?mimeType=")) {
          return new Response("exported doc text", { status: 200 });
        }
        if (url === "https://www.googleapis.com/drive/v3/files/f-1?supportsAllDrives=true" && method === "DELETE") {
          return new Response(null, { status: 204 });
        }
        return new Response("unexpected", { status: 404 });
      },
    });

    await plugin.authenticate("google", {
      accessToken: "ya29.initial",
      refreshToken: "1//refresh",
      clientId: "cid",
      clientSecret: "csec",
      expiresIn: 3600,
    });

    const refreshed = await plugin.refresh("google-drive");
    assert.equal(refreshed.refreshed, true);

    const listed = await plugin.listFiles("google-drive", "/");
    assert.equal(listed.files.length, 2);
    assert.equal(listed.files[0].id, "f-1");
    assert.equal(calls.at(-1).auth, "Bearer ya29.refreshed");

    const written = await plugin.writeFile("google-drive", "/notes.txt", "hello world");
    assert.equal(written.id, "f-new");
    const uploadCall = calls.find((c) => c.url.includes("/upload/drive/v3/files"));
    assert.match(String(uploadCall.body), /hello world/);

    const readText = await plugin.readFile("google-drive", "f-1");
    assert.equal(readText.content, "hello drive");

    const readDoc = await plugin.readFile("google-drive", "doc-1");
    assert.equal(readDoc.content, "exported doc text");

    const del = await plugin.deleteFile("google-drive", "f-1");
    assert.equal(del.ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Dropbox verify, refreshToken, listFiles, readFile, writeFile, and deleteFile (#559)", async () => {
  const dir = makeTempDir();
  const calls = [];
  try {
    const plugin = createCloudSyncPlugin({
      dataDir: dir,
      platform: "linux",
      fetchImpl: async (url, init = {}) => {
        calls.push({ url, method: init.method || "GET", headers: init.headers || {}, body: init.body });
        if (url === "https://api.dropboxapi.com/2/users/get_current_account") {
          return new Response(
            JSON.stringify({ account_id: "dbid:AAH", email: "dbx@example.com", name: { display_name: "DBX User" } }),
            { status: 200 },
          );
        }
        if (url === "https://api.dropboxapi.com/oauth2/token") {
          return new Response(JSON.stringify({ access_token: "sl.dbx_new", expires_in: 14400 }), { status: 200 });
        }
        if (url === "https://api.dropboxapi.com/2/files/list_folder") {
          return new Response(
            JSON.stringify({
              entries: [
                { ".tag": "folder", id: "id:dir1", name: "Projects", path_display: "/Projects" },
                { ".tag": "file", id: "id:file1", name: "todo.md", path_display: "/todo.md", size: 9 },
              ],
              cursor: "cur-1",
              has_more: false,
            }),
            { status: 200 },
          );
        }
        if (url === "https://content.dropboxapi.com/2/files/download") {
          return new Response("- ship #559", {
            status: 200,
            headers: {
              "dropbox-api-result": JSON.stringify({ id: "id:file1", name: "todo.md", path_display: "/todo.md", size: 11 }),
            },
          });
        }
        if (url === "https://content.dropboxapi.com/2/files/upload") {
          return new Response(
            JSON.stringify({ id: "id:file2", name: "out.txt", path_display: "/out.txt", size: 7 }),
            { status: 200 },
          );
        }
        if (url === "https://api.dropboxapi.com/2/files/delete_v2") {
          return new Response(
            JSON.stringify({ metadata: { id: "id:file2", name: "out.txt", path_display: "/out.txt" } }),
            { status: 200 },
          );
        }
        return new Response("not found", { status: 404 });
      },
    });

    await plugin.authenticate("dropbox", {
      accessToken: "sl.dbx_old",
      refreshToken: "rt.dbx",
      clientId: "dbx-cid",
    });
    await plugin.refresh("dropbox");

    const listed = await plugin.listFiles("dropbox", "/");
    assert.equal(listed.files.length, 2);
    assert.equal(listed.files[0].isFolder, true);
    assert.equal(listed.cursor, "cur-1");

    const downloaded = await plugin.readFile("dropbox", "/todo.md");
    assert.equal(downloaded.content, "- ship #559");
    assert.equal(downloaded.id, "id:file1");

    const uploaded = await plugin.writeFile("dropbox", "/out.txt", "payload");
    assert.equal(uploaded.id, "id:file2");

    const deleted = await plugin.deleteFile("dropbox", "/out.txt");
    assert.equal(deleted.ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("OneDrive verify, refreshToken, listFiles, readFile, writeFile, and deleteFile (#559)", async () => {
  const dir = makeTempDir();
  try {
    const plugin = createCloudSyncPlugin({
      dataDir: dir,
      platform: "linux",
      fetchImpl: async (url, init = {}) => {
        const method = init.method || "GET";
        if (url === "https://graph.microsoft.com/v1.0/me") {
          return new Response(
            JSON.stringify({ id: "ms-1", displayName: "OneDrive User", userPrincipalName: "od@example.com" }),
            { status: 200 },
          );
        }
        if (url === "https://login.microsoftonline.com/common/oauth2/v2.0/token") {
          return new Response(JSON.stringify({ access_token: "ms.refreshed", expires_in: 3600 }), { status: 200 });
        }
        if (url === "https://graph.microsoft.com/v1.0/me/drive/root:/Notes:/children") {
          return new Response(
            JSON.stringify({ value: [{ id: "item-1", name: "plan.md", size: 42 }] }),
            { status: 200 },
          );
        }
        if (url === "https://graph.microsoft.com/v1.0/me/drive/root:/Notes/plan.md:/content" && method === "GET") {
          return new Response("onedrive plan", { status: 200 });
        }
        if (url === "https://graph.microsoft.com/v1.0/me/drive/root:/Notes/new.md:/content" && method === "PUT") {
          return new Response(
            JSON.stringify({ id: "item-2", name: "new.md", size: 12 }),
            { status: 200 },
          );
        }
        if (url === "https://graph.microsoft.com/v1.0/me/drive/root:/Notes/new.md" && method === "DELETE") {
          return new Response(null, { status: 204 });
        }
        return new Response("unexpected", { status: 404 });
      },
    });

    await plugin.authenticate("onedrive", {
      accessToken: "ms.initial",
      refreshToken: "ms.refresh",
      clientId: "ms-cid",
    });
    await plugin.refresh("onedrive");

    const listed = await plugin.listFiles("onedrive", "/Notes");
    assert.equal(listed.files[0].name, "plan.md");

    const readRes = await plugin.readFile("onedrive", "/Notes/plan.md");
    assert.equal(readRes.content, "onedrive plan");

    const writeRes = await plugin.writeFile("onedrive", "/Notes/new.md", "new contents");
    assert.equal(writeRes.id, "item-2");

    const delRes = await plugin.deleteFile("onedrive", "/Notes/new.md");
    assert.equal(delRes.ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("MANA_LOCAL_ONLY=1 blocks all cloud-sync network operations (#559)", async () => {
  const dir = makeTempDir();
  try {
    const plugin = createCloudSyncPlugin({
      dataDir: dir,
      platform: "linux",
      env: { MANA_LOCAL_ONLY: "1" },
    });

    await assert.rejects(() => plugin.authenticate("google-drive", { accessToken: "t" }), /Local-only mode is on/);
    await assert.rejects(() => plugin.refresh("google-drive"), /Local-only mode is on/);
    await assert.rejects(() => plugin.listFiles("google-drive", "/"), /Local-only mode is on/);
    await assert.rejects(() => plugin.readFile("dropbox", "/a.txt"), /Local-only mode is on/);
    await assert.rejects(() => plugin.writeFile("onedrive", "/a.txt", "x"), /Local-only mode is on/);
    await assert.rejects(() => plugin.deleteFile("dropbox", "/a.txt"), /Local-only mode is on/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("HTTP routes (/cloud-sync/*) work end-to-end with admin auth, rate limiters, and health (#559)", async () => {
  const dir = makeTempDir();
  try {
    const fakePlugin = createCloudSyncPlugin({
      dataDir: dir,
      platform: "linux",
      fetchImpl: async (url, init = {}) => {
        if (url === "https://api.dropboxapi.com/2/users/get_current_account") {
          return new Response(JSON.stringify({ account_id: "db-1", name: { display_name: "HTTP DBX" } }), { status: 200 });
        }
        if (url === "https://api.dropboxapi.com/oauth2/token") {
          return new Response(JSON.stringify({ access_token: "sl.refreshed", expires_in: 3600 }), { status: 200 });
        }
        if (url === "https://api.dropboxapi.com/2/files/list_folder") {
          return new Response(JSON.stringify({ entries: [{ ".tag": "file", id: "id:1", name: "a.txt", path_display: "/a.txt" }], has_more: false }), { status: 200 });
        }
        if (url === "https://content.dropboxapi.com/2/files/download") {
          return new Response("file-body", { status: 200 });
        }
        if (url === "https://content.dropboxapi.com/2/files/upload") {
          return new Response(JSON.stringify({ id: "id:2", name: "b.txt", path_display: "/b.txt", size: 5 }), { status: 200 });
        }
        if (url === "https://api.dropboxapi.com/2/files/delete_v2") {
          return new Response(JSON.stringify({ metadata: { id: "id:2", path_display: "/b.txt" } }), { status: 200 });
        }
        return new Response("unexpected", { status: 404 });
      },
    });

    const pluginSettingsStore = {
      isEnabled: (key, def) => (key === "@mana/cloud-sync" ? true : Boolean(def)),
      setEnabled: (_k, v) => Boolean(v),
      getConsent: () => true,
      setConsent: () => true,
    };

    const app = createApp({
      cloudSyncPlugin: fakePlugin,
      pluginSettingsStore,
    });

    await withServer(app, async (baseUrl) => {
      // Unauthenticated mutations/data endpoints are rejected with 401
      const unauthWrite = await fetch(`${baseUrl}/cloud-sync/write`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ providerName: "dropbox", filePath: "/b.txt", content: "hello" }),
      });
      assert.equal(unauthWrite.status, 401);

      const unauthList = await fetch(`${baseUrl}/cloud-sync/list?providerName=dropbox`);
      assert.equal(unauthList.status, 401);

      const authRes = await adminFetch(`${baseUrl}/cloud-sync/authenticate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          providerName: "dropbox",
          options: { accessToken: "sl.initial", refreshToken: "rt.http", clientId: "cid" },
        }),
      });
      assert.equal(authRes.status, 200);
      assert.equal((await authRes.json()).authenticated, true);

      const statusRes = await adminFetch(`${baseUrl}/cloud-sync/status`);
      assert.equal(statusRes.status, 200);
      const statusBody = await statusRes.json();
      assert.equal(statusBody.dropbox.mounted, true);
      assert.equal(statusBody["google-drive"].mounted, false);

      const refreshRes = await adminFetch(`${baseUrl}/cloud-sync/refresh`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ providerName: "dropbox" }),
      });
      assert.equal(refreshRes.status, 200);
      assert.equal((await refreshRes.json()).refreshed, true);

      const listRes = await adminFetch(`${baseUrl}/cloud-sync/list?providerName=dropbox`);
      assert.equal(listRes.status, 200);
      assert.equal((await listRes.json()).files[0].name, "a.txt");

      const writeRes = await adminFetch(`${baseUrl}/cloud-sync/write`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ providerName: "dropbox", filePath: "/b.txt", content: "hello" }),
      });
      assert.equal(writeRes.status, 200);
      assert.equal((await writeRes.json()).success, true);

      const readRes = await adminFetch(`${baseUrl}/cloud-sync/read`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ providerName: "dropbox", filePath: "/a.txt" }),
      });
      assert.equal(readRes.status, 200);
      assert.equal((await readRes.json()).content, "file-body");

      const healthRes = await adminFetch(`${baseUrl}/health`);
      const healthBody = await healthRes.json();
      assert.equal(healthBody.components["@mana/cloud-sync"].status, "healthy");
      assert.equal(healthBody.components["@mana/cloud-sync"].mountedProviders, 1);

      const delRes = await adminFetch(`${baseUrl}/cloud-sync/delete`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ providerName: "dropbox", filePath: "/b.txt" }),
      });
      assert.equal(delRes.status, 200);
      assert.equal((await delRes.json()).success, true);

      const discRes = await adminFetch(`${baseUrl}/cloud-sync/disconnect`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ providerName: "dropbox" }),
      });
      assert.equal(discRes.status, 200);
      assert.equal((await discRes.json()).authenticated, false);
    });

    const cap = cloudSyncCapability.createCloudSyncCapability();
    const ctxText = cap.contributePromptContext("Read notes from Google Drive please", {
      pluginSettingsStore,
      cloudSyncPlugin: fakePlugin,
    });
    assert.match(ctxText, /Cloud Storage Context/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
