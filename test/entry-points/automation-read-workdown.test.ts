import { readFileSync } from "node:fs";
import { err, ok } from "@forge-ahead/errors";
import { beforeEach, expect, it, vi } from "vitest";
import { parse } from "yaml";
import * as action from "../../src/automation/read-workdown";
import type { options } from "../../src/rpc";

const boundary = vi.hoisted(() => ({
  context: vi.fn(),
  read: vi.fn(),
}));
vi.mock("@forge/api", () => ({
  default: { asUser: () => ({ requestJira: boundary.read }) },
  assumeTrustedRoute: (path: string) => path,
  getAppContext: boundary.context,
}));
vi.mock("@forge/kvs", () => ({ kvs: {} }));
vi.mock("@forge/events", () => ({ Queue: class {} }));
vi.mock("@forge/teamwork-graph", () => ({ default: {} }));
vi.mock("../../src/rpc", async (load) => {
  const actual = (await load()) as typeof import("../../src/rpc");
  return {
    ...actual,
    options: {
      ...actual.options,
      handlers: {
        ...actual.options.handlers,
        "document.get": (
          ...args: Parameters<(typeof options.handlers)[string]>
        ) => invoke(...args),
      },
    },
  };
});

const invoke = vi.fn<(typeof options.handlers)[string]>();
const readWorkdown = (payload: unknown) =>
  action.readWorkdown(payload, {
    installContext: `ari:cloud:jira::site/${cloudId}`,
    principal: { accountId: "reader" },
  });

const cloudId = "00000000-0000-4000-8000-000000000001";
const inputs = {
  connection: "incoming",
  document: "ari:cloud:jira:00000000-0000-4000-8000-000000000002:issue/42",
};
const result = {
  ...inputs,
  loopback: false,
  updateSequenceNumber: 7,
  workdown: "Received Workdown",
};
const runtime = {
  environmentType: "PRODUCTION",
  environmentAri: { environmentId: "environment" },
  installationAri: { installationId: "installed" },
  installation: {
    ari: { installationId: "installed" },
    contexts: [{ toString: () => `ari:cloud:jira::site/${cloudId}` }],
  },
};

beforeEach(() => {
  vi.resetAllMocks();
  boundary.context.mockReturnValue(runtime);
  boundary.read.mockImplementation(() =>
    Response.json({
      accountId: "reader",
      active: true,
      accountType: "atlassian",
    }),
  );
  invoke.mockResolvedValue(ok(result));
});

it("exposes the document read only through the Automation provider and declares its outputs", () => {
  const manifest = parse(readFileSync("manifest.yml", "utf8"));
  const key = "automation-read-workdown";
  expect(manifest.modules["automation:actionProvider"][0].actions).toContain(
    key,
  );
  expect(manifest.modules["rovo:agent"][0].actions).not.toContain(key);
  const action = manifest.modules.action.find(
    (entry: { key: string }) => entry.key === key,
  );
  expect(Object.keys(action.inputs)).toEqual(Object.keys(inputs));
  expect(Object.keys(action.outputs).sort()).toEqual(
    Object.keys(result).sort(),
  );
  expect(manifest.modules.function).toContainEqual({
    key: action.function,
    handler: "automation/read-workdown.readWorkdown",
  });
  expect(manifest.resources).toContainEqual({
    key: action.config.resource,
    path: "src/frontend/automation-workdown.tsx",
  });
});

it("reads with the verified Automation user's destination identity outside Development", async () => {
  await expect(readWorkdown(inputs)).resolves.toEqual(result);
  expect(boundary.read).toHaveBeenCalledWith(
    "/rest/api/3/myself",
    expect.anything(),
  );
  expect(invoke).toHaveBeenCalledWith(
    inputs,
    expect.objectContaining({
      installation: expect.objectContaining({ cloudId }),
      principal: expect.objectContaining({ accountId: "reader" }),
      callPath: "action",
    }),
  );
});

it.each([
  [
    "domain refusal",
    () => invoke.mockResolvedValueOnce(err("forbidden")),
    "refused",
    -32001,
    "warn",
  ],
  [
    "unexpected failure",
    () => invoke.mockRejectedValueOnce(Error("private Automation failure")),
    "failed",
    -32603,
    "error",
  ],
] as const)(
  "records an Automation %s without HTTP fields",
  async (_, setup, outcome, rpcErrorCode, level) => {
    setup();
    const sink = vi.spyOn(console, level).mockImplementation(() => {});
    try {
      await expect(readWorkdown(inputs)).resolves.toHaveProperty("errors");
      const commands = sink.mock.calls
        .map(([line]) => JSON.parse(String(line)))
        .filter(({ msg }) => msg === "workdown.command");
      expect(commands).toMatchObject([
        { callPath: "action", method: "document.get", outcome, rpcErrorCode },
      ]);
      expect(commands[0]).not.toHaveProperty("statusCode");
      expect(JSON.stringify(commands)).not.toContain(
        "private Automation failure",
      );
    } finally {
      sink.mockRestore();
    }
  },
);

it.each([
  {},
  { ...inputs, cloudId },
  { ...inputs, connection: "development-loopback" },
])(
  "rejects invalid or non-peer inputs before Jira verification",
  async (payload) => {
    await expect(readWorkdown(payload)).resolves.toHaveProperty("errors");
    expect(boundary.read).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  },
);

it("denies mismatched installation context and unverified users", async () => {
  boundary.context.mockReturnValueOnce({
    ...runtime,
    installationAri: { installationId: "other" },
  });
  await expect(readWorkdown(inputs)).resolves.toHaveProperty("errors");
  expect(boundary.read).not.toHaveBeenCalled();

  boundary.read.mockResolvedValueOnce(new Response(null, { status: 401 }));
  await expect(readWorkdown(inputs)).resolves.toHaveProperty("errors");
  expect(invoke).not.toHaveBeenCalled();
});

it.each([401, 403, "mismatch"] as const)(
  "refuses an unverified Automation user (%s)",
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
    await expect(readWorkdown(inputs)).resolves.toEqual({
      errors: [
        {
          message:
            "Could not verify the Jira user for this Automation connection. Check the connection and app consent.",
        },
      ],
    });
    expect(invoke).not.toHaveBeenCalled();
  },
);

it.each([429, 503, "throw"] as const)(
  "fails the rule with retry advice when identity verification is unavailable (%s)",
  async (failure) => {
    boundary.read.mockImplementationOnce(async () => {
      if (failure === "throw") throw Error("private identity details");
      return new Response(null, { status: failure });
    });
    await expect(readWorkdown(inputs)).resolves.toEqual({
      errors: [{ message: "Identity verification unavailable. Retry later." }],
    });
  },
);

it("fails the rule without exposing command diagnostics", async () => {
  invoke.mockResolvedValue(err("connection-unavailable"));
  await expect(readWorkdown(inputs)).resolves.toEqual({
    errors: [
      {
        message:
          "The received Workdown or its incoming Peer Connection is unavailable.",
      },
    ],
  });
});
