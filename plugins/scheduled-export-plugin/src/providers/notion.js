// Notion write-back provider for scheduled-export-plugin (#560).
const NOTION_API_BASE = "https://api.notion.com/v1";
const NOTION_VERSION = "2022-06-28";

function sanitizeNotionId(rawId) {
  const cleaned = String(rawId || "").trim();
  if (!/^[a-f0-9-]{32,36}$/i.test(cleaned)) {
    throw new Error(`Invalid Notion ID: "${cleaned || "(empty)"}"`);
  }
  return cleaned;
}

function chunkRichText(text, maxLen = 1900) {
  const str = String(text || "");
  if (!str) return [];
  const chunks = [];
  for (let i = 0; i < str.length; i += maxLen) {
    chunks.push({
      type: "text",
      text: { content: str.slice(i, i + maxLen) },
    });
  }
  return chunks;
}

function buildNotionBlocks(data) {
  const blocks = [];
  if (typeof data === "string") {
    for (const para of data.split(/\r?\n\r?\n/).map((s) => s.trim()).filter(Boolean)) {
      blocks.push({
        object: "block",
        type: "paragraph",
        paragraph: { rich_text: chunkRichText(para) },
      });
    }
    return blocks;
  }

  const summary = data?.summary ? String(data.summary).trim() : "";
  const content = data?.content ? String(data.content).trim() : "";
  const items = Array.isArray(data?.items) ? data.items : [];
  const tags = Array.isArray(data?.tags) ? data.tags.map((t) => String(t).trim()).filter(Boolean) : [];

  if (summary) {
    blocks.push({
      object: "block",
      type: "heading_2",
      heading_2: { rich_text: chunkRichText("Summary") },
    });
    blocks.push({
      object: "block",
      type: "paragraph",
      paragraph: { rich_text: chunkRichText(summary) },
    });
  }

  if (content) {
    for (const para of content.split(/\r?\n\r?\n/).map((s) => s.trim()).filter(Boolean)) {
      blocks.push({
        object: "block",
        type: "paragraph",
        paragraph: { rich_text: chunkRichText(para) },
      });
    }
  }

  if (items.length > 0) {
    blocks.push({
      object: "block",
      type: "heading_3",
      heading_3: { rich_text: chunkRichText("Items") },
    });
    for (const item of items.slice(0, 80)) {
      const line = typeof item === "string"
        ? item
        : [item?.title || item?.name || "", item?.status ? `[${item.status}]` : "", item?.detail || item?.description || ""]
            .filter(Boolean)
            .join(" — ");
      if (!line) continue;
      blocks.push({
        object: "block",
        type: "bulleted_list_item",
        bulleted_list_item: { rich_text: chunkRichText(line) },
      });
    }
  }

  if (tags.length > 0) {
    blocks.push({
      object: "block",
      type: "paragraph",
      paragraph: { rich_text: chunkRichText(`Tags: ${tags.join(", ")}`) },
    });
  }

  if (blocks.length === 0) {
    blocks.push({
      object: "block",
      type: "paragraph",
      paragraph: { rich_text: chunkRichText(JSON.stringify(data || {})) },
    });
  }

  return blocks.slice(0, 100);
}

async function notionRequest(apiKey, endpointPath, { method = "GET", body = null, fetchImpl = globalThis.fetch } = {}) {
  if (typeof fetchImpl !== "function") {
    throw new Error("fetch implementation is unavailable");
  }
  const url = `${NOTION_API_BASE}${endpointPath}`;
  const res = await fetchImpl(url, {
    method,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Notion-Version": NOTION_VERSION,
      "Content-Type": "application/json",
    },
    ...(body !== null ? { body: JSON.stringify(body) } : {}),
  });

  let parsed = {};
  try {
    parsed = await res.json();
  } catch {
    parsed = {};
  }
  if (!res.ok) {
    const errMsg = parsed?.message || parsed?.error || `Notion API HTTP ${res.status}`;
    throw new Error(errMsg);
  }
  return parsed;
}

async function verify(creds, fetchImpl = globalThis.fetch) {
  const apiKey = String(creds?.apiKey || "").trim();
  if (!apiKey) {
    throw new Error("Notion apiKey is required");
  }
  const body = await notionRequest(apiKey, "/users/me", { method: "GET", fetchImpl });
  const account =
    body?.name ||
    body?.bot?.owner?.workspace_name ||
    body?.person?.email ||
    body?.id ||
    "Notion workspace";
  return {
    account: String(account),
    botId: body?.id || null,
  };
}

async function exportData(creds, data, options = {}, fetchImpl = globalThis.fetch) {
  const apiKey = String(creds?.apiKey || "").trim();
  if (!apiKey) {
    throw new Error("Notion credentials are missing an apiKey");
  }

  const title =
    (typeof data === "object" && data?.title && String(data.title).trim()) ||
    (options?.title && String(options.title).trim()) ||
    `Mana Export (${new Date().toISOString().slice(0, 10)})`;
  const blocks = buildNotionBlocks(data);

  const appendPageId = options.appendPageId || creds.defaultAppendPageId;
  const databaseId = options.databaseId || creds.defaultDatabaseId;
  const parentPageId = options.parentPageId || creds.defaultPageId;

  if (appendPageId) {
    const safeId = sanitizeNotionId(appendPageId);
    const body = await notionRequest(apiKey, `/blocks/${safeId}/children`, {
      method: "PATCH",
      body: { children: blocks },
      fetchImpl,
    });
    return {
      id: safeId,
      mode: "append_blocks",
      appendedCount: Array.isArray(body?.results) ? body.results.length : blocks.length,
      url: null,
      title,
    };
  }

  if (databaseId) {
    const safeDbId = sanitizeNotionId(databaseId);
    const titleProp = String(options.titleProperty || creds.titleProperty || "Name").trim() || "Name";
    const body = await notionRequest(apiKey, "/pages", {
      method: "POST",
      body: {
        parent: { database_id: safeDbId },
        properties: {
          [titleProp]: {
            title: [{ text: { content: title.slice(0, 1900) } }],
          },
        },
        children: blocks,
      },
      fetchImpl,
    });
    return {
      id: body?.id || null,
      mode: "database_page",
      url: body?.url || null,
      title,
    };
  }

  if (parentPageId) {
    const safeParentId = sanitizeNotionId(parentPageId);
    const body = await notionRequest(apiKey, "/pages", {
      method: "POST",
      body: {
        parent: { page_id: safeParentId },
        properties: {
          title: {
            title: [{ text: { content: title.slice(0, 1900) } }],
          },
        },
        children: blocks,
      },
      fetchImpl,
    });
    return {
      id: body?.id || null,
      mode: "child_page",
      url: body?.url || null,
      title,
    };
  }

  throw new Error("Notion export requires databaseId, parentPageId, or appendPageId");
}

module.exports = {
  NOTION_API_BASE,
  NOTION_VERSION,
  sanitizeNotionId,
  chunkRichText,
  buildNotionBlocks,
  verify,
  exportData,
};
