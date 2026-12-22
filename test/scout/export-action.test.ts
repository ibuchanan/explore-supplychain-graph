import { readFileSync } from "node:fs";
import { beforeEach, expect, it, vi } from "vitest";

const boundary = vi.hoisted(() => ({
  read: vi.fn(),
  asApp: vi.fn(),
  entity: vi.fn(),
  publish: vi.fn(),
  ingest: vi.fn(),
  push: vi.fn(),
}));
vi.mock("@forge/api", () => ({
  default: {
    asUser: () => ({ requestJira: boundary.read }),
    asApp: boundary.asApp,
  },
  assumeTrustedRoute: (path: string) => path,
  getAppContext: () => ({
    installationAri: { installationId: "test-installation" },
    environmentAri: { environmentId: "test-environment" },
  }),
}));
vi.mock("@forge/kvs", () => ({ kvs: { entity: boundary.entity } }));
vi.mock("@forge/events", () => ({
  Queue: class {
    push = boundary.push;
  },
}));
vi.mock("@forge/teamwork-graph", () => ({
  default: { ingest: boundary.ingest },
}));

import { readDocumentation } from "../../src/scout/docs-action";
import { previewWorkdown } from "../../src/scout/export-action";

const cloudId = "00000000-0000-4000-8000-000000000001";
const context = {
  installContext: `ari:cloud:jira::site/${cloudId}`,
  principal: { accountId: "reader" },
};
const params = { issue: "DEMO-42" };
const bug = {
  id: "10042",
  key: "DEMO-42",
  fields: {
    summary: "Preview this Bug",
    issuetype: { name: "Bug", subtask: false, hierarchyLevel: 0 },
    project: { simplified: false },
    security: null,
    description: null,
    status: null,
    priority: null,
    updated: "2026-11-15T10:30:00.000Z",
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  boundary.entity.mockImplementation((name: string) => {
    if (name !== "log-event") throw Error("Unexpected state access");
    return { set: boundary.publish };
  });
  boundary.publish.mockResolvedValue(undefined);
  boundary.read.mockImplementation(async (path: string) => {
    if (path === "/rest/api/3/myself")
      return Response.json({
        accountId: "reader",
        active: true,
        accountType: "atlassian",
      });
    if (path.startsWith("/rest/api/3/issue/")) return Response.json(bug);
    if (path === "/rest/api/3/serverInfo")
      return Response.json({ baseUrl: "https://source.example.com" });
    throw Error(`Unexpected Jira request: ${path}`);
  });
});

it("returns bundled documentation with the standard trusted Action context", async () => {
  const path = "docs/how-to/set-up-a-workdown-connection.md";
  await expect(
    readDocumentation({ path, context: { cloudId } }, context),
  ).resolves.toEqual({ ok: true, text: readFileSync(path, "utf8") });
  expect(boundary.read.mock.calls.map(([url]) => url)).toEqual([
    "/rest/api/3/myself",
  ]);
  await expect(readDocumentation({ path }, {})).resolves.toEqual({
    ok: false,
    code: -32001,
  });
});

it("gives issue-only input guidance rather than asking for an export profile", async () => {
  await expect(previewWorkdown({}, context)).resolves.toEqual({
    ok: false,
    code: -32602,
    remediation: {
      action: "correct_input",
      message: "Provide a local Jira issue key, ID, or canonical issue URL.",
    },
  });
});

it.each([
  null,
  [],
  {},
  { ...params, profile: "jira-bug" },
  { ...params, profile: "unknown" },
  { ...params, issue: "" },
  { ...params, method: "exchange.start" },
  { ...params, confirmed: true },
  { ...params, accountId: "admin" },
  { ...params, cloudId: "foreign" },
  { ...params, params: {} },
])(
  "preserves OpenRPC validation for invalid or injected inputs: %j",
  async (payload) => {
    await expect(previewWorkdown(payload, context)).resolves.toMatchObject({
      ok: false,
      code: -32602,
    });
    expect(
      boundary.read.mock.calls.every(([path]) => path === "/rest/api/3/myself"),
    ).toBe(true);
  },
);

it.each([
  {},
  { installContext: context.installContext },
  { principal: context.principal },
  { ...context, principal: { accountId: "forged" } },
  { ...context, installContext: "ari:cloud:confluence::site/foreign" },
])("rejects missing or unverified caller authority: %j", async (trusted) => {
  await expect(previewWorkdown(params, trusted)).resolves.toEqual({
    ok: false,
    code: -32001,
  });
});

it.each([401, 403, 404])(
  "does not fall back to app access after Jira denies the issue (%i)",
  async (status) => {
    const read = boundary.read.getMockImplementation();
    boundary.read.mockImplementation((path: string) =>
      path.includes("/issue/")
        ? Response.json({ diagnostic: "private detail" }, { status })
        : read?.(path),
    );
    const result = await previewWorkdown(params, context);
    expect(result).toEqual({
      ok: false,
      code: -32001,
      remediation: {
        action: "check_reference_and_access",
        message: "Check the local Jira issue reference and your access to it.",
      },
    });
    expect(boundary.asApp).not.toHaveBeenCalled();
  },
);

it.each([
  [
    503,
    -32006,
    "retry_later",
    "Jira could not complete the read. Try again later.",
  ],
  [
    404,
    -32001,
    "check_reference_and_access",
    "Check the local Jira issue reference and your access to it.",
  ],
])(
  "carries safe remediation from a failed export Command (%s)",
  async (status, code, action, message) => {
    const read = boundary.read.getMockImplementation();
    boundary.read.mockImplementation((path: string) =>
      path.includes("/issue/") && !path.includes("?fields=issuetype&")
        ? new Response("private Jira diagnostics", { status })
        : read?.(path),
    );
    await expect(previewWorkdown(params, context)).resolves.toEqual({
      ok: false,
      code,
      remediation: { action, message },
    });
    expect(
      boundary.read.mock.calls.filter(([path]) => path.includes("/issue/")),
    ).toHaveLength(2);
  },
);

it("refuses secured work without revealing its document", async () => {
  const read = boundary.read.getMockImplementation();
  boundary.read.mockImplementation((path: string) =>
    path.includes("/issue/")
      ? Response.json({
          ...bug,
          fields: { ...bug.fields, security: { id: "10001" } },
        })
      : read?.(path),
  );
  await expect(previewWorkdown(params, context)).resolves.toEqual({
    ok: false,
    code: -32005,
    remediation: {
      action: "check_reference_and_access",
      message: "Check the local Jira issue reference and your access to it.",
    },
  });
});

it("keeps standard audit sink failure noncritical and sanitizes unexpected failures", async () => {
  boundary.publish.mockRejectedValue(Error("private storage diagnostics"));
  await expect(previewWorkdown(params, context)).resolves.toMatchObject({
    ok: true,
  });
  boundary.read.mockRejectedValue(Error("private token diagnostics"));
  await expect(previewWorkdown(params, context)).resolves.toEqual({
    ok: false,
    code: -32603,
  });
});

it("requires supplied installation contexts to contain the selected Jira site", async () => {
  const trusted = {
    ...context,
    installation: {
      ari: { installationId: "test-installation" },
      contexts: [] as { toString(): string }[],
    },
  };
  await expect(previewWorkdown(params, trusted)).resolves.toEqual({
    ok: false,
    code: -32001,
  });
  expect(boundary.read).not.toHaveBeenCalled();
  trusted.installation.contexts.push({
    toString: () => context.installContext,
  });
  await expect(previewWorkdown(params, trusted)).resolves.toMatchObject({
    ok: true,
  });
});

it("fails closed when supplied trusted installation metadata contradicts the local site", async () => {
  await expect(
    previewWorkdown(params, {
      ...context,
      installation: {
        ari: { installationId: "another-installation" },
        contexts: [{ toString: () => context.installContext }],
      },
    }),
  ).resolves.toEqual({ ok: false, code: -32001 });
  expect(boundary.read).not.toHaveBeenCalled();
});

it("accepts Forge page context without treating it as Command input or tenant authority", async () => {
  await expect(
    previewWorkdown(
      {
        ...params,
        context: {
          cloudId,
          moduleKey: "scout-export",
          jira: { issueKey: "OTHER-1" },
        },
      },
      context,
    ),
  ).resolves.toMatchObject({ ok: true });
  await expect(
    previewWorkdown(
      {
        ...params,
        context: { cloudId: "00000000-0000-4000-8000-000000000002" },
      },
      context,
    ),
  ).resolves.toEqual({ ok: false, code: -32001 });
});

it.each(["Test", "Test Set", "Test Plan", "Test Execution"])(
  "infers the standalone profile for %s",
  async (name) => {
    const read = boundary.read.getMockImplementation();
    boundary.read.mockImplementation((path: string) =>
      path.includes("/issue/")
        ? Response.json({
            ...bug,
            fields: {
              ...bug.fields,
              issuetype: { ...bug.fields.issuetype, name },
            },
          })
        : read?.(path),
    );
    await expect(
      previewWorkdown({ issue: "DEMO-42" }, context),
    ).resolves.toMatchObject({
      ok: true,
      workdown: expect.stringContaining(`work_type: "${name}"`),
    });
  },
);

it("infers an Epic profile and includes its allowlisted Epic fields", async () => {
  const read = boundary.read.getMockImplementation();
  boundary.read.mockImplementation((path: string) => {
    if (path.includes("/issue/"))
      return Response.json({
        ...bug,
        fields: {
          ...bug.fields,
          issuetype: { name: "Epic", hierarchyLevel: 1, subtask: false },
          resolution: null,
          labels: ["epic-fixture"],
          created: null,
          duedate: null,
        },
      });
    if (path.includes("/field/search"))
      return Response.json({ values: [], total: 0, startAt: 0, isLast: true });
    if (path.includes("/search/jql"))
      return Response.json({ issues: [], isLast: true });
    return read?.(path);
  });
  await expect(
    previewWorkdown({ issue: "DEMO-42" }, context),
  ).resolves.toMatchObject({
    ok: true,
    workdown: expect.stringContaining('tags:\n  - "epic-fixture"'),
  });
});

it.each([
  [undefined, -32006],
  [{ name: "Bug", hierarchyLevel: 0 }, -32006],
  [{ name: "Story", hierarchyLevel: 0, subtask: false }, -32002],
  [{ name: "Story", hierarchyLevel: 1, subtask: false }, -32002],
  [{ name: "Bug", hierarchyLevel: 1, subtask: false }, -32002],
])(
  "stops when Jira type metadata does not establish a profile: %j",
  async (issuetype, code) => {
    const read = boundary.read.getMockImplementation();
    boundary.read.mockImplementation((path: string) =>
      path.includes("/issue/")
        ? Response.json({ fields: { issuetype } })
        : read?.(path),
    );
    await expect(
      previewWorkdown({ issue: "DEMO-42" }, context),
    ).resolves.toEqual({
      ok: false,
      code,
      remediation:
        code === -32002
          ? {
              action: "review_profile",
              message:
                "This preview did not match a supported Workdown profile. Choose another eligible local work item.",
            }
          : {
              action: "check_reference_and_access",
              message:
                "Check the local Jira issue reference and your access to it.",
            },
    });
    expect(boundary.read.mock.calls.map(([path]) => path)).toEqual([
      "/rest/api/3/myself",
      "/rest/api/3/issue/DEMO-42?fields=issuetype&failFast=true",
    ]);
  },
);

it("suggests trying later when Jira cannot transiently verify an issue URL", async () => {
  const read = boundary.read.getMockImplementation();
  boundary.read.mockImplementation((path: string) =>
    path.endsWith("/serverInfo")
      ? new Response("private Jira diagnostics", { status: 503 })
      : read?.(path),
  );
  await expect(
    previewWorkdown(
      { issue: "https://source.example.com/browse/DEMO-42" },
      context,
    ),
  ).resolves.toEqual({
    ok: false,
    code: -32602,
    remediation: {
      action: "retry_later",
      message: "Jira could not complete the read. Try again later.",
    },
  });
  expect(
    boundary.read.mock.calls.some(([path]) => path.includes("/issue/")),
  ).toBe(false);
});

it("previews a Bug from a verified local Jira issue URL", async () => {
  await expect(
    previewWorkdown(
      { issue: "https://source.example.com/browse/DEMO-42" },
      context,
    ),
  ).resolves.toMatchObject({
    ok: true,
    workdown: expect.stringContaining("Preview this Bug"),
  });
});

it.each([
  "https://other.example.com/browse/DEMO-42",
  "https://source.example.com@other.example.com/browse/DEMO-42",
  "https://source.example.com/jira/software/projects/DEMO?selectedIssue=DEMO-42",
  "https://source.example.com/browse/DEMO-42/../DEMO-43",
])(
  "rejects a remote or ambiguous Jira link without reading an issue: %s",
  async (issue) => {
    await expect(previewWorkdown({ issue }, context)).resolves.toMatchObject({
      ok: false,
      code: -32602,
    });
    expect(
      boundary.read.mock.calls.some(([path]) => path.includes("/issue/")),
    ).toBe(false);
  },
);

it("infers a Bug profile from a local key without Exchange or Publication effects", async () => {
  const result = await previewWorkdown({ issue: "DEMO-42" }, context);
  expect(result).toMatchObject({ ok: true });
  expect(result).toHaveProperty(
    "workdown",
    expect.stringContaining("Preview this Bug"),
  );
  expect(result).toHaveProperty(
    "workdown",
    expect.stringContaining(`ari:cloud:jira:${cloudId}:issue/10042`),
  );
  expect(boundary.asApp).not.toHaveBeenCalled();
  expect(boundary.ingest).not.toHaveBeenCalled();
  expect(boundary.push).not.toHaveBeenCalled();
  expect(
    boundary.entity.mock.calls.every(([name]) => name === "log-event"),
  ).toBe(true);
  const records = boundary.publish.mock.calls.map(([, record]) => record.event);
  expect(records).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        type: "com.forge-ahead.rpc.outcome",
        data: expect.objectContaining({
          method: "workdown.export",
          accountId: "reader",
          reason: "succeeded",
        }),
      }),
    ]),
  );
  expect(JSON.stringify(records)).not.toContain("Preview this Bug");
});
