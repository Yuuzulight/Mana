// Linear GraphQL write-back provider for scheduled-export-plugin (#560).
const LINEAR_API_URL = "https://api.linear.app/graphql";

async function linearGraphQL(apiKey, query, variables = {}, fetchImpl = globalThis.fetch) {
  if (typeof fetchImpl !== "function") {
    throw new Error("fetch implementation is unavailable");
  }
  const res = await fetchImpl(LINEAR_API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: apiKey,
    },
    body: JSON.stringify({ query, variables }),
  });

  let parsed = {};
  try {
    parsed = await res.json();
  } catch {
    parsed = {};
  }
  if (!res.ok) {
    const msg = parsed?.errors?.[0]?.message || parsed?.message || `Linear API HTTP ${res.status}`;
    throw new Error(msg);
  }
  if (Array.isArray(parsed?.errors) && parsed.errors.length > 0) {
    throw new Error(parsed.errors.map((e) => e?.message || String(e)).join("; "));
  }
  return parsed?.data || {};
}

function buildLinearMarkdown(data) {
  if (typeof data === "string") return data;
  const parts = [];
  if (data?.summary) parts.push(`## Summary\n${String(data.summary).trim()}`);
  if (data?.content) parts.push(String(data.content).trim());
  if (Array.isArray(data?.items) && data.items.length > 0) {
    const lines = data.items
      .map((item) => {
        if (typeof item === "string") return `- ${item}`;
        const label = [item?.title || item?.name || "", item?.status ? `[${item.status}]` : "", item?.detail || item?.description || ""]
          .filter(Boolean)
          .join(" — ");
        return label ? `- ${label}` : "";
      })
      .filter(Boolean);
    if (lines.length > 0) parts.push(`## Items\n${lines.join("\n")}`);
  }
  if (Array.isArray(data?.tags) && data.tags.length > 0) {
    parts.push(`Tags: ${data.tags.join(", ")}`);
  }
  return parts.join("\n\n") || JSON.stringify(data || {});
}

async function verify(creds, fetchImpl = globalThis.fetch) {
  const apiKey = String(creds?.apiKey || "").trim();
  if (!apiKey) {
    throw new Error("Linear apiKey is required");
  }
  const query = `
    query ManaVerifyViewer {
      viewer { id name email }
      teams(first: 25) { nodes { id key name } }
    }
  `;
  const data = await linearGraphQL(apiKey, query, {}, fetchImpl);
  const viewer = data?.viewer || {};
  const teams = Array.isArray(data?.teams?.nodes) ? data.teams.nodes : [];
  return {
    account: String(viewer.name || viewer.email || viewer.id || "Linear user"),
    viewerId: viewer.id || null,
    teams,
  };
}

async function exportData(creds, data, options = {}, fetchImpl = globalThis.fetch) {
  const apiKey = String(creds?.apiKey || "").trim();
  if (!apiKey) {
    throw new Error("Linear credentials are missing an apiKey");
  }

  const title =
    (typeof data === "object" && data?.title && String(data.title).trim()) ||
    (options?.title && String(options.title).trim()) ||
    `Mana Export (${new Date().toISOString().slice(0, 10)})`;
  const markdown = buildLinearMarkdown(data);

  if (options.issueId) {
    const mutation = `
      mutation ManaCommentCreate($input: CommentCreateInput!) {
        commentCreate(input: $input) {
          success
          comment { id url }
        }
      }
    `;
    const result = await linearGraphQL(
      apiKey,
      mutation,
      { input: { issueId: String(options.issueId).trim(), body: markdown } },
      fetchImpl,
    );
    const comment = result?.commentCreate?.comment || {};
    if (!result?.commentCreate?.success) {
      throw new Error("Linear commentCreate returned success=false");
    }
    return {
      id: comment.id || null,
      mode: "issue_comment",
      url: comment.url || null,
      title,
    };
  }

  const teamId = String(options.teamId || creds.defaultTeamId || "").trim();
  if (!teamId) {
    throw new Error("Linear export requires teamId (or issueId for a comment)");
  }

  const input = {
    teamId,
    title,
    description: markdown,
  };
  if (typeof options.priority === "number") input.priority = options.priority;
  if (options.stateId) input.stateId = String(options.stateId).trim();
  if (Array.isArray(options.labelIds) && options.labelIds.length > 0) {
    input.labelIds = options.labelIds;
  }

  const mutation = `
    mutation ManaIssueCreate($input: IssueCreateInput!) {
      issueCreate(input: $input) {
        success
        issue { id identifier title url }
      }
    }
  `;
  const result = await linearGraphQL(apiKey, mutation, { input }, fetchImpl);
  if (!result?.issueCreate?.success) {
    throw new Error("Linear issueCreate returned success=false");
  }
  const issue = result?.issueCreate?.issue || {};
  return {
    id: issue.id || null,
    identifier: issue.identifier || null,
    mode: "issue_create",
    url: issue.url || null,
    title: issue.title || title,
  };
}

module.exports = {
  LINEAR_API_URL,
  buildLinearMarkdown,
  verify,
  exportData,
};
