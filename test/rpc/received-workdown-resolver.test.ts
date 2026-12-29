import { readFileSync } from "node:fs";
import { err, ok } from "@forge-ahead/errors";
import { beforeEach, expect, it, vi } from "vitest";
import { handler } from "../../src/rpc/resolver";

const boundary = await vi.hoisted(async () =>
  (await import("../support/forge-boundary")).createBoundary(),
);
const getDocument = vi.hoisted(() => vi.fn());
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
vi.mock("../../src/rpc", async (original) => {
  const rpc = await original<typeof import("../../src/rpc")>();
  const get = rpc.options.handlers["document.get"];
  if (!get) throw Error("Missing document read Command");
  getDocument.mockImplementation(get);
  return {
    ...rpc,
    options: {
      ...rpc.options,
      handlers: { ...rpc.options.handlers, "document.get": getDocument },
    },
  };
});

const cloudId = "00000000-0000-4000-8000-000000000002";
const accountId = "blue-recipient";
const installContext = `ari:cloud:jira::site/${cloudId}`;
const document =
  "ari:cloud:jira:00000000-0000-4000-8000-000000000001:issue/10042";
const connection = "00000000-0000-4000-8000-000000000003";
const epic = readFileSync(
  new URL(
    "../fixtures/workdown-export/epic-empty-description.workdown",
    import.meta.url,
  ),
  "utf8",
);
const workdown = epic.replace('work_type: "Epic"', 'work_type: "Bug"');
const retained = {
  connection,
  document,
  workdown,
  updateSequenceNumber: 8,
  loopback: false,
};

function read(
  localCloud = cloudId,
  payload: object = { connection, document },
) {
  return handler(
    {
      call: { functionKey: "document.get", payload },
      context: { cloudId: localCloud, accountId, installContext },
    },
    { installContext, principal: { accountId } },
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  boundary.read.mockImplementation(async (path) => {
    if (path !== "/rest/api/3/myself")
      throw new Error("Unexpected Jira request");
    return Response.json({ accountId, active: true, accountType: "atlassian" });
  });
  boundary.entity.mockImplementation((name: string) => {
    if (name === "peer-lifecycle") return { get: async () => undefined };
    if (name === "log-event") return { set: boundary.publish };
    throw Error("Unexpected state access");
  });
});

it.each([401, 403, "mismatch", 429, 503, "throw"] as const)(
  "classifies current-user read %s before reading a received Bug",
  async (outcome) => {
    if (outcome === "throw")
      boundary.read.mockRejectedValue(new Error("Jira unavailable"));
    else if (outcome === "mismatch")
      boundary.read.mockImplementation(async () =>
        Response.json({
          accountId: "another-user",
          active: true,
          accountType: "atlassian",
        }),
      );
    else
      boundary.read.mockImplementation(
        async () => new Response(null, { status: outcome }),
      );

    const unavailable =
      outcome === 429 || outcome === 503 || outcome === "throw";
    await expect(read()).resolves.toEqual({
      error: unavailable
        ? {
            code: -32002,
            message: "Identity verification unavailable",
            data: {
              remediation: { action: "retry_later", message: "Retry later." },
            },
          }
        : { code: -32001, message: "Not permitted" },
    });
    expect(getDocument).not.toHaveBeenCalled();
  },
);

it("returns the exact retained Bug and sequence under the Blue reader context", async () => {
  getDocument.mockResolvedValueOnce(ok(retained));
  await expect(read()).resolves.toMatchObject({
    result: { state: "ready", ...retained },
  });
  expect(getDocument).toHaveBeenCalledWith(
    { connection, document },
    expect.objectContaining({
      installation: expect.objectContaining({ cloudId }),
      principal: expect.objectContaining({ accountId }),
    }),
  );
  expect(boundary.read).toHaveBeenCalledTimes(1);
});

it("rejects a mismatched site, unrelated input, or loopback before running the Command", async () => {
  await expect(read("other")).resolves.toEqual({
    error: { code: -32001, message: "Not permitted" },
  });
  await expect(
    read(cloudId, { connection, document, cloudId }),
  ).resolves.toEqual({
    error: { code: -32602, message: "Invalid params" },
  });
  await expect(
    read(cloudId, { connection: "development-loopback", document }),
  ).resolves.toEqual({
    error: { code: -32001, message: "Forbidden" },
  });
  expect(getDocument).not.toHaveBeenCalled();
});

it.each([
  [-32010, "Connection unavailable", "connection-unavailable"],
  [-32001, "Not permitted", "forbidden"],
  [-32013, "Document unavailable", "document-unavailable"],
  [-32012, "Storage unavailable", "storage-unavailable"],
  [-32603, "Internal error", "internal-error"],
])(
  "returns public Command error %s without disclosing any content",
  async (code, message, name) => {
    getDocument.mockResolvedValueOnce(err({ name, detail: "private detail" }));
    await expect(read()).resolves.toEqual({ error: { code, message } });
  },
);

it("does not render a retained Epic in the Bug viewer", async () => {
  getDocument.mockResolvedValueOnce(ok({ ...retained, workdown: epic }));
  await expect(read()).resolves.toEqual({
    error: { code: -32001, message: "Forbidden" },
  });
});

it("audits unavailable connections through the manifest-bound handler", async () => {
  await expect(read()).resolves.toEqual({
    error: { code: -32010, message: "Connection unavailable" },
  });
  expect(
    boundary.publish.mock.calls.filter(([key]) => key.startsWith("audit:")),
  ).toHaveLength(2);
});

it("validates results and persists one content-free audit session per read", async () => {
  const body = "Partner-only description, never an audit field";
  const bug = {
    ...retained,
    workdown: workdown.replace("No description provided.", body),
  };
  getDocument
    .mockResolvedValueOnce(ok(bug))
    .mockResolvedValueOnce(ok({ ...bug, updateSequenceNumber: 0 }));

  await expect(read()).resolves.toMatchObject({
    result: {
      state: "ready",
      sourceUrl: "https://source.example.com/browse/DEMO-42",
      description: body,
    },
  });
  await expect(read()).resolves.toEqual({
    error: { code: -32603, message: "Internal error" },
  });
  expect(getDocument).toHaveBeenCalledTimes(2);

  const records = boundary.publish.mock.calls
    .filter(([key]) => key.startsWith("audit:"))
    .map(([, record]) => record.event);
  expect(records).toHaveLength(4);
  const [firstAttempt, firstOutcome, secondAttempt, secondOutcome] = records;
  for (const [attempt, outcome] of [
    [firstAttempt, firstOutcome],
    [secondAttempt, secondOutcome],
  ]) {
    expect(attempt).toMatchObject({
      type: "com.forge-ahead.rpc.authorization",
      data: {
        method: "document.get",
        accountId,
        correlationId: expect.any(String),
      },
    });
    expect(outcome).toMatchObject({
      type: "com.forge-ahead.rpc.outcome",
      data: {
        method: "document.get",
        accountId,
        correlationId: attempt.data.correlationId,
      },
    });
  }
  expect(firstAttempt.data.correlationId).not.toBe(
    secondAttempt.data.correlationId,
  );
  expect(firstOutcome.data.reason).toBe("succeeded");
  expect(secondOutcome.data.reason).toBe("failed");
  expect(JSON.stringify(records)).not.toContain(body);
});
