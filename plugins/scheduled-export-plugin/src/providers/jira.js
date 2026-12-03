// Jira Cloud / Data Center REST v3 write-back provider (#560).
const { isLocalHost } = require("../../../../node-bot/local-only");

function validateJiraBaseUrl(baseUrl, { allowPrivateBaseUrl = false } = {}) {
  let parsed;
  try {
    parsed = new URL(String(baseUrl || "").trim());
  } catch {
    throw new Error("Invalid Jira baseUrl");
  }
  if (parsed.protocol !== "https:") {
    throw new Error("Jira baseUrl must use https://");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Jira baseUrl must not embed credentials");
  }
  if (!parsed.hostname || !/^[a-z0-9.-]+$/i.test(parsed.hostname)) {
    throw new Error("Jira baseUrl has an invalid hostname");
  }
  if (!allowPrivateBaseUrl && isLocalHost(parsed.hostname)) {
    throw new Error(`Refusing local/private Jira baseUrl host: ${parsed.hostname}`);
  }
  return `https://${parsed.host}`;
}

function buildAuthHeader(creds) {
  const token = String(creds?.apiToken || "").trim();
  if (!token) {
    throw new Error("Jira apiToken is required");
  }
  if (creds?.authMode === "bearer" || !creds?.email) {
    return `Bearer ${token}`;
  }
  const email = String(creds.email).trim();
  return `Basic ${Buffer.from(`${email}:${token}`, "utf8").toString("base64")}`;
}

function adfParagraph(text) {
  return {
    type: "paragraph",
    content: [{ type: "text", text: String(text || "") }],
  };
}

function buildAdfDocument(data) {
  const content = [];
  if (typeof data === "string") {
    for (const para of data.split(/\r?\n\r?\n/).map((s) => s.trim()).filter(Boolean)) {
      content.push(adfParagraph(para));
    }
  } else {
    if (data?.summary) {
      content.push(adfParagraph(String(data.summary).trim()));
    }
    if (data?.content) {
      for (const para of String(data.content).split(/\r?\n\r?\n/).map((s) => s.trim()).filter(Boolean)) {
        content.push(adfParagraph(para));
      }
    }
    if (Array.isArray(data?.items) && data.items.length > 0) {
      const listItems = data.items
        .map((item) => {
          const line = typeof item === "string"
            ? item
            : [item?.title || item?.name || "", item?.status ? `[${item.status}]` : "", item?.detail || item?.description || ""]
                .filter(Boolean)
                .join(" — ");
          if (!line) return null;
          return {
            type: "listItem",
            content: [adfParagraph(line)],
          };
        })
        .filter(Boolean);
      if (listItems.length > 0) {
        content.push({ type: "bulletList", content: listItems });
      }
    }
    if (Array.isArray(data?.tags) && data.tags.length > 0) {
      content.push(adfParagraph(`Tags: ${data.tags.join(", ")}`));
    }
  }

  if (content.length === 0) {
    content.push(adfParagraph(JSON.stringify(data || {})));
  }

  return {
    type: "doc",
    version: 1,
    content,
  };
}

async function jiraRequest(creds, apiPath, { method = "GET", body = null, fetchImpl = globalThis.fetch, allowPrivateBaseUrl = false } = {}) {
  if (typeof fetchImpl !== "function") {
    throw new Error("fetch implementation is unavailable");
  }
  const safeOrigin = validateJiraBaseUrl(creds?.baseUrl, { allowPrivateBaseUrl });
  const parsedCheck = new URL(safeOrigin);
  if (parsedCheck.protocol !== "https:" || (!allowPrivateBaseUrl && isLocalHost(parsedCheck.hostname))) {
    throw new Error("Jira URL failed security check");
  }

  const res = await fetchImpl(`${parsedCheck.origin}${apiPath}`, {
    method,
    headers: {
      Authorization: buildAuthHeader(creds),
      Accept: "application/json",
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
    const errList = Array.isArray(parsed?.errorMessages) ? parsed.errorMessages.join("; ") : "";
    const msg = errList || parsed?.message || parsed?.error || `Jira API HTTP ${res.status}`;
    throw new Error(msg);
  }
  return { origin: parsedCheck.origin, body: parsed };
}

async function verify(creds, fetchImpl = globalThis.fetch, { allowPrivateBaseUrl = false } = {}) {
  const { origin, body } = await jiraRequest(creds, "/rest/api/3/myself", {
    method: "GET",
    fetchImpl,
    allowPrivateBaseUrl,
  });
  return {
    account: String(body?.displayName || body?.emailAddress || body?.accountId || "Jira user"),
    accountId: body?.accountId || null,
    baseUrl: origin,
  };
}

async function exportData(creds, data, options = {}, fetchImpl = globalThis.fetch, { allowPrivateBaseUrl = false } = {}) {
  const title =
    (typeof data === "object" && data?.title && String(data.title).trim()) ||
    (options?.title && String(options.title).trim()) ||
    `Mana Export (${new Date().toISOString().slice(0, 10)})`;
  const adfDoc = buildAdfDocument(data);

  if (options.issueKey) {
    const issueKey = String(options.issueKey).trim();
    if (!/^[A-Z][A-Z0-9_]+-\d+$/i.test(issueKey)) {
      throw new Error(`Invalid Jira issueKey: "${issueKey}"`);
    }
    const { origin, body } = await jiraRequest(creds, `/rest/api/3/issue/${encodeURIComponent(issueKey)}/comment`, {
      method: "POST",
      body: { body: adfDoc },
      fetchImpl,
      allowPrivateBaseUrl,
    });
    return {
      id: body?.id || null,
      issueKey,
      mode: "issue_comment",
      url: `${origin}/browse/${issueKey}`,
      title,
    };
  }

  const projectKey = String(options.projectKey || creds?.defaultProjectKey || "").trim();
  if (!projectKey) {
    throw new Error("Jira export requires projectKey (or issueKey for a comment)");
  }

  const fields = {
    project: { key: projectKey },
    issuetype: { name: String(options.issueType || creds?.defaultIssueType || "Task").trim() || "Task" },
    summary: title.slice(0, 255),
    description: adfDoc,
  };
  if (Array.isArray(options.labels) && options.labels.length > 0) {
    fields.labels = options.labels.map((l) => String(l).trim()).filter(Boolean);
  }

  const { origin, body } = await jiraRequest(creds, "/rest/api/3/issue", {
    method: "POST",
    body: { fields },
    fetchImpl,
    allowPrivateBaseUrl,
  });
  return {
    id: body?.id || null,
    key: body?.key || null,
    mode: "issue_create",
    url: body?.key ? `${origin}/browse/${body.key}` : null,
    title,
  };
}

module.exports = {
  validateJiraBaseUrl,
  buildAuthHeader,
  buildAdfDocument,
  verify,
  exportData,
};
