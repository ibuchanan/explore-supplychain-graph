import { readFileSync } from "node:fs";
import { beforeEach, expect, it, vi } from "vitest";
import { parse } from "yaml";

const boundary = vi.hoisted(() => ({
  context: vi.fn(),
  read: vi.fn(),
  dispatch: vi.fn(),
}));
vi.mock("@forge/api", () => ({
  default: { asUser: () => ({ requestJira: boundary.read }) },
  assumeTrustedRoute: (path: string) => path,
  getAppContext: boundary.context,
}));
vi.mock("@forge-ahead/rpc", () => ({
  createWebDispatcher: () => ({ dispatch: boundary.dispatch }),
}));
vi.mock("../../src/rpc", () => ({ options: {} }));
vi.mock("../../src/logging/audit", () => ({ bridgeAudit: () => undefined }));

import { readWorkdown } from "../../src/automation/read-workdown";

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
  invocationId: "invocation",
  environmentType: "PRODUCTION",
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
  boundary.dispatch.mockResolvedValue({ result });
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
  expect(boundary.dispatch).toHaveBeenCalledWith(
    {
      jsonrpc: "2.0",
      id: "invocation",
      method: "document.get",
      params: inputs,
    },
    expect.objectContaining({
      installation: expect.objectContaining({ cloudId }),
      principal: expect.objectContaining({ accountId: "reader" }),
    }),
    undefined,
  );
});

it.each([
  {},
  { ...inputs, cloudId },
  { ...inputs, connection: "development-loopback" },
])(
  "rejects invalid or non-peer inputs before Jira verification",
  async (payload) => {
    await expect(readWorkdown(payload)).resolves.toHaveProperty("errors");
    expect(boundary.read).not.toHaveBeenCalled();
    expect(boundary.dispatch).not.toHaveBeenCalled();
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
  expect(boundary.dispatch).not.toHaveBeenCalled();
});

it("fails the rule without exposing command diagnostics", async () => {
  boundary.dispatch.mockResolvedValue({
    error: { code: -32010, message: "private detail" },
  });
  await expect(readWorkdown(inputs)).resolves.toEqual({
    errors: [
      {
        message:
          "The received Workdown or its incoming Peer Connection is unavailable.",
      },
    ],
  });
});
