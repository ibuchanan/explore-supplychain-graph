import { readFileSync } from "node:fs";
import { err, ok } from "@forge-ahead/errors";
import { createReviewedDispatcher } from "@forge-ahead/rpc";
import { beforeEach, expect, it, vi } from "vitest";
import {
  createReceivedWorkdownResolver,
  handler,
} from "../../src/exchange/received-workdown-resolver";
import { type invokeCommand, options } from "../../src/rpc";

const boundary = await vi.hoisted(async () =>
  (await import("../support/forge-boundary")).createBoundary(),
);
vi.mock("@forge/api", async () => ({
  ...(await import("../support/forge-boundary")).forgeApi(boundary),
}));
vi.mock("@forge/kvs", async () =>
  (await import("../support/forge-boundary")).forgeKvs(boundary),
);
vi.mock("@forge/events", async () =>
  (await import("../support/forge-boundary")).forgeEvents(boundary),
);
vi.mock("@forge/teamwork-graph", async () =>
  (await import("../support/forge-boundary")).forgeTeamworkGraph(boundary),
);

const invoke = vi.fn<typeof invokeCommand>();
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
  dispatcher: typeof invokeCommand = invoke,
) {
  return readAs(
    createReceivedWorkdownResolver(dispatcher),
    localCloud,
    payload,
  );
}

function readAs(
  resolve: typeof handler,
  localCloud: string,
  payload: object = { connection, document },
) {
  return resolve(
    {
      call: { functionKey: "readReceivedBug", payload },
      context: { cloudId: localCloud, accountId, installContext },
    },
    { installContext, principal: { accountId } },
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  boundary.read.mockImplementation(async (path) => {
    if (path !== "/rest/api/3/myself")
      throw new Error("Unexpected Jira request");
    return Response.json({ accountId, active: true, accountType: "atlassian" });
  });
});

it("returns the exact retained Bug and sequence under the Blue reader context", async () => {
  invoke.mockResolvedValue(ok(retained));
  await expect(read()).resolves.toMatchObject({ state: "ready", ...retained });
  expect(invoke).toHaveBeenCalledWith(
    "document.get",
    { connection, document },
    expect.objectContaining({
      installation: expect.objectContaining({ cloudId }),
      principal: expect.objectContaining({ accountId }),
    }),
    expect.any(Object),
    { callPath: "resolver" },
  );
  expect(boundary.read).toHaveBeenCalledTimes(1);
});

it("rejects a mismatched site, unrelated input, loopback, or unverified caller before dispatch", async () => {
  await expect(read("other")).resolves.toEqual({ state: "unavailable" });
  await expect(
    read(cloudId, { connection, document, cloudId }),
  ).resolves.toEqual({ state: "unavailable" });
  await expect(
    read(cloudId, { connection: "development-loopback", document }),
  ).resolves.toEqual({ state: "unavailable" });
  boundary.read.mockResolvedValueOnce(
    Response.json({
      accountId: "another-user",
      active: true,
      accountType: "atlassian",
    }),
  );
  await expect(read()).resolves.toEqual({ state: "unavailable" });
  expect(invoke).not.toHaveBeenCalled();
});

it.each([
  [-32010, "unavailable", "connection-unavailable"],
  [-32001, "unavailable", "forbidden"],
  [-32013, "empty", "document-unavailable"],
  [-32012, "retry", "storage-unavailable"],
  [-32603, "retry", "internal-error"],
])(
  "maps Command error %s without disclosing any content",
  async (code, state, kind) => {
    invoke.mockResolvedValue(err({ kind, code, message: "private detail" }));
    await expect(read()).resolves.toEqual({ state });
  },
);

it("does not render a retained Epic in the Bug viewer", async () => {
  invoke.mockResolvedValue(ok({ ...retained, workdown: epic }));
  await expect(read()).resolves.toEqual({ state: "unavailable" });
});

it("audits unavailable connections through the manifest-bound handler", async () => {
  boundary.entity.mockImplementation((name: string) => {
    if (name === "peer-lifecycle") return { get: async () => undefined };
    if (name === "log-event") return { set: boundary.publish };
    throw Error("Unexpected state access");
  });

  await expect(readAs(handler, cloudId)).resolves.toEqual({
    state: "unavailable",
  });
  expect(boundary.publish).toHaveBeenCalledTimes(2);
});

it("validates results and persists one content-free audit session per read", async () => {
  const body = "Partner-only description, never an audit field";
  const bug = {
    ...retained,
    workdown: workdown.replace("No description provided.", body),
  };
  const getDocument = vi
    .fn()
    .mockResolvedValueOnce(ok(bug))
    .mockResolvedValueOnce(ok({ ...bug, updateSequenceNumber: 0 }));
  const dispatcher = createReviewedDispatcher({
    ...options,
    handlers: { ["document.get"]: getDocument },
  });
  boundary.entity.mockImplementation((name: string) => {
    if (name !== "log-event") throw Error("Unexpected state access");
    return { set: boundary.publish };
  });

  await expect(
    read(cloudId, { connection, document }, dispatcher.invoke),
  ).resolves.toMatchObject({
    state: "ready",
    sourceUrl: "https://source.example.com/browse/DEMO-42",
    description: body,
  });
  await expect(
    read(cloudId, { connection, document }, dispatcher.invoke),
  ).resolves.toEqual({ state: "retry" });
  expect(getDocument).toHaveBeenCalledTimes(2);

  const records = boundary.publish.mock.calls.map(([, record]) => record.event);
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
  expect(secondOutcome.data.reason).not.toBe("succeeded");
  expect(JSON.stringify(records)).not.toContain(body);
});
