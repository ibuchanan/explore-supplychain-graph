type AdfNode = {
  type: string;
  attrs?: { level?: number };
  text?: string;
  content?: AdfNode[];
};

function adfNode(value: unknown): value is AdfNode {
  return (
    !!value &&
    typeof value === "object" &&
    "type" in value &&
    typeof value.type === "string" &&
    (!("content" in value) ||
      (Array.isArray(value.content) && value.content.every(adfNode)))
  );
}

export function appendChangelog(
  description: unknown,
  title: string,
  timestamp: Date,
) {
  if (
    description !== null &&
    (!adfNode(description) ||
      description.type !== "doc" ||
      !("version" in description) ||
      description.version !== 1 ||
      !description.content)
  )
    throw new Error("Expected Jira description in ADF; content suppressed");

  const doc = description ?? { type: "doc", version: 1, content: [] };
  const content = [...(doc.content ?? [])];
  const entry = {
    type: "listItem",
    content: [
      {
        type: "paragraph",
        content: [
          { type: "text", text: `${timestamp.toISOString()}: ${title}` },
        ],
      },
    ],
  };
  const list = { type: "bulletList", content: [entry] };
  const heading = content.findIndex(
    (node) =>
      node.type === "heading" &&
      node.content
        ?.map((child) => child.text ?? "")
        .join("")
        .trim()
        .toLowerCase() === "changelog",
  );
  if (heading < 0) {
    content.push(
      {
        type: "heading",
        attrs: { level: 1 },
        content: [{ type: "text", text: "Changelog" }],
      },
      list,
    );
  } else {
    const nextHeading = content.findIndex(
      (node, i) => i > heading && node.type === "heading",
    );
    const index = content.findIndex(
      (node, i) =>
        i > heading &&
        (nextHeading < 0 || i < nextHeading) &&
        node.type === "bulletList",
    );
    const existing = content[index];
    if (existing)
      content[index] = {
        ...existing,
        content: [...(existing.content ?? []), entry],
      };
    else content.splice(heading + 1, 0, list);
  }
  return { ...doc, content };
}

export async function createDeployedJira(
  env = process.env,
  request: typeof fetch = fetch,
) {
  const site = env["FORGE_SITE"];
  if (!site || !/^[a-z0-9-]+\.atlassian\.net$/.test(site))
    throw new Error("Require FORGE_SITE hostname");
  const email = env["WORKDOWN_TEST_EMAIL"];
  const token = env["WORKDOWN_TEST_API_TOKEN"];
  if (!email || !token)
    throw new Error(
      "Require WORKDOWN_TEST_EMAIL and WORKDOWN_TEST_API_TOKEN through SecretSpec",
    );
  const authorization = `Basic ${Buffer.from(`${email}:${token}`).toString("base64")}`;
  async function send(url: string, operation: string, options?: RequestInit) {
    let response: Response;
    try {
      response = await request(url, {
        ...options,
        redirect: "error",
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new Error(
        `${operation} request failed; connection details suppressed`,
      );
    }
    if (!response.ok)
      throw new Error(
        `${operation} HTTP ${response.status}; content suppressed`,
      );
    if (response.status === 204) return undefined;
    try {
      return await response.json();
    } catch {
      throw new Error(`${operation} returned invalid JSON; content suppressed`);
    }
  }
  const tenant = await send(
    `https://${site}/_edge/tenant_info`,
    "Tenant lookup",
  );
  const cloudId: unknown = tenant?.cloudId;
  if (
    typeof cloudId !== "string" ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(cloudId)
  )
    throw new Error("Invalid tenant binding");
  const base = `https://api.atlassian.com/ex/jira/${cloudId}/rest/api/3/`;
  async function jira<T = undefined>(
    path: string,
    method = "GET",
    body?: unknown,
  ): Promise<T> {
    return (await send(`${base}${path}`, `Fixture Jira ${method}`, {
      method,
      headers: {
        Authorization: authorization,
        "Content-Type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })) as T;
  }
  return Object.assign(jira, { cloudId });
}

export async function recordJiraChangelog(
  jira: Awaited<ReturnType<typeof createDeployedJira>>,
  issue: string,
  title: string,
  timestamp = new Date(),
) {
  if (!/^[A-Z][A-Z0-9_]*-[1-9][0-9]*$/.test(issue))
    throw new Error("Require a valid Jira fixture issue key");
  const path = `issue/${issue}`;
  const current = await jira<{ fields?: { description?: unknown } }>(
    `${path}?fields=description`,
  );
  const description = appendChangelog(
    current?.fields?.description,
    title,
    timestamp,
  );
  await jira(path, "PUT", { fields: { description } });
}
