import { beforeEach, expect, it, vi } from "vitest";

const boundary = await vi.hoisted(async () =>
  (await import("../support/forge-boundary")).createBoundary(),
);
vi.mock("@forge/api", async () =>
  (await import("../support/forge-boundary")).forgeApi(boundary),
);
vi.mock("@forge/kvs", async () =>
  (await import("../support/forge-boundary")).forgeKvs(boundary),
);
vi.mock("@forge/events", async () =>
  (await import("../support/forge-boundary")).forgeEvents(boundary),
);
vi.mock("@forge/teamwork-graph", async () =>
  (await import("../support/forge-boundary")).forgeTeamworkGraph(boundary),
);

import { readDocumentation } from "../../src/scout/actions";

const cloudId = "00000000-0000-4000-8000-000000000001";
const installContext = `ari:cloud:jira::site/${cloudId}`;
const principal = { accountId: "reader" };
const path = "docs/reference/scout-actions.md";
const context = {
  installContext,
  principal,
  installation: {
    ari: { installationId: "test-installation" },
    contexts: [{ cloudId, toString: () => "a-different-format" }],
  },
};

beforeEach(() => {
  vi.resetAllMocks();
  boundary.read.mockImplementation(() =>
    Response.json({ ...principal, active: true, accountType: "atlassian" }),
  );
});

it("uses the verified caller as audit actor and strips matching page context", async () => {
  boundary.entity.mockReturnValue({ set: boundary.publish });
  await expect(
    readDocumentation({ path, context: { cloudId } }, context),
  ).resolves.toMatchObject({ ok: true });
  expect(boundary.publish).toHaveBeenCalledWith(
    expect.stringMatching(/^audit:/),
    expect.objectContaining({
      event: expect.objectContaining({
        data: expect.objectContaining({
          accountId: "reader",
          actor: { kind: "human", id: "reader", role: "not-established" },
          networkOrigin: "unavailable",
          authenticationMechanism: "forge-session",
          method: "docs.read",
          correlationId: expect.any(String),
          callPath: "action",
          installationId: "test-installation",
          environment: "test-environment",
        }),
      }),
    }),
    expect.anything(),
  );
});

it("stores a successful action without an HTTP status", async () => {
  boundary.entity.mockReturnValue({ set: boundary.publish });
  await expect(readDocumentation({ path }, context)).resolves.toMatchObject({
    ok: true,
  });
  const records = boundary.publish.mock.calls.map(([, record]) => record.event);
  const command = records.find(
    ({ data }) => data.event === "workdown.command",
  )?.data;
  const audit = records.find(
    ({ type }) => type === "com.forge-ahead.rpc.outcome",
  );
  expect(audit?.data.correlationId).toEqual(expect.any(String));
  expect(command).toMatchObject({
    correlationId: audit?.data.correlationId,
    invocationId: expect.any(String),
    callPath: "action",
    method: "docs.read",
    outcome: "succeeded",
    level: "info",
    durationMs: expect.any(Number),
  });
  expect(command).not.toHaveProperty("statusCode");
});

it("stores a missing documentation page as a domain refusal without recording its path", async () => {
  boundary.entity.mockReturnValue({ set: boundary.publish });
  const missing = "docs/reference/private-missing-fixture.md";
  await expect(
    readDocumentation({ path: missing }, context),
  ).resolves.toMatchObject({ ok: false, code: -32020 });
  const command = boundary.publish.mock.calls
    .map(([, record]) => record.event.data)
    .find((data) => data.event === "workdown.command");
  expect(command).toMatchObject({
    callPath: "action",
    method: "docs.read",
    level: "warn",
    outcome: "refused",
    rpcErrorCode: -32020,
  });
  expect(command).not.toHaveProperty("gate");
  expect(command).not.toHaveProperty("statusCode");
  expect(JSON.stringify(command)).not.toContain(missing);
});

it.each([401, 403, "mismatch"] as const)(
  "refuses an unverified caller (%s)",
  async (failure) => {
    boundary.read.mockImplementationOnce(() =>
      failure === "mismatch"
        ? Response.json({
            accountId: "another-user",
            active: true,
            accountType: "atlassian",
          })
        : new Response(null, { status: failure }),
    );
    await expect(readDocumentation({ path }, context)).resolves.toEqual({
      ok: false,
      code: -32001,
    });
    expect(boundary.read).toHaveBeenCalledTimes(1);
  },
);

it.each([
  [{ path, context: { cloudId: "foreign" } }, context],
  [{ path }, { ...context, principal: { accountId: "" } }],
  [
    { path },
    {
      ...context,
      installation: {
        ...context.installation,
        ari: { installationId: "foreign" },
      },
    },
  ],
  [
    { path },
    { ...context, installation: { ...context.installation, contexts: [] } },
  ],
])(
  "stores a bounded refusal for rejected Scout context (%#)",
  async (payload, trusted) => {
    boundary.entity.mockReturnValue({ set: boundary.publish });
    await expect(readDocumentation(payload, trusted)).resolves.toEqual({
      ok: false,
      code: -32001,
    });
    expect(boundary.read).not.toHaveBeenCalled();
    const [record] = boundary.publish.mock.calls.map(
      ([, value]) => value.event,
    );
    expect(record?.data).toMatchObject({
      event: "workdown.command",
      method: "docs.read",
      callPath: "action",
      outcome: "refused",
      level: "warn",
      rpcErrorCode: -32001,
      gate:
        "context" in payload
          ? "input"
          : trusted.principal.accountId
            ? "installation"
            : "identity",
      durationMs: expect.any(Number),
    });
    expect(record?.data).not.toHaveProperty("statusCode");
    expect(JSON.stringify(record)).not.toContain("foreign");
  },
);
