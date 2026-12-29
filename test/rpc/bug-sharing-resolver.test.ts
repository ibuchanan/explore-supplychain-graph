import { err, ok } from "@forge-ahead/errors";
import { beforeEach, expect, it, vi } from "vitest";
import { audit } from "../../src/logging/audit";
import { handler } from "../../src/rpc/resolver";

const { read, getSettings, setSettings } = vi.hoisted(() => ({
  read: vi.fn(),
  getSettings: vi.fn(),
  setSettings: vi.fn(),
}));
vi.mock("@forge/api", () => ({
  default: { asUser: () => ({ requestJira: read }) },
  assumeTrustedRoute: (path: string) => path,
  getAppContext: () => ({
    installationAri: { installationId: "installation" },
    environmentAri: { environmentId: "environment" },
  }),
}));
vi.mock("../../src/rpc", async (original) => {
  const rpc = await original<typeof import("../../src/rpc")>();
  return {
    ...rpc,
    options: {
      ...rpc.options,
      handlers: {
        ...rpc.options.handlers,
        "bugSharing.get": getSettings,
        "bugSharing.set": setSettings,
      },
    },
  };
});

const cloudId = "00000000-0000-4000-8000-000000000001";
const accountId = "project-admin";
const installContext = `ari:cloud:jira::site/${cloudId}`;
const context = {
  cloudId,
  accountId,
  installContext,
  extension: { project: { id: "10001" } },
};
const call = (functionKey: string, payload: unknown) =>
  handler(
    { call: { functionKey, payload }, context },
    { installContext, principal: { accountId } },
  );

beforeEach(() => {
  getSettings.mockReset();
  setSettings.mockReset();
  read.mockReset().mockImplementation(async (path) => {
    if (path !== "/rest/api/3/myself") throw Error("Unexpected Jira request");
    return Response.json({ accountId, active: true, accountType: "atlassian" });
  });
});

it("validates settings updates through the production Forge handler", async () => {
  await expect(call("bugSharing.set", {})).resolves.toEqual({
    error: { code: -32602, message: "Invalid params" },
  });
  expect(setSettings).not.toHaveBeenCalled();
});

it.each([401, 403, "mismatch", 429, 503, "throw"] as const)(
  "classifies current-user read %s before running Bug sharing Commands",
  async (outcome) => {
    if (outcome === "throw")
      read.mockRejectedValue(new Error("Jira unavailable"));
    else if (outcome === "mismatch")
      read.mockImplementation(async () =>
        Response.json({
          accountId: "another-user",
          active: true,
          accountType: "atlassian",
        }),
      );
    else
      read.mockImplementation(
        async () => new Response(null, { status: outcome }),
      );

    const unavailable =
      outcome === 429 || outcome === 503 || outcome === "throw";
    for (const [method, payload] of [
      ["bugSharing.get", {}],
      ["bugSharing.set", { connectionId: null }],
    ] as const) {
      await expect(call(method, payload)).resolves.toEqual({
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
    }
    expect(getSettings).not.toHaveBeenCalled();
    expect(setSettings).not.toHaveBeenCalled();
  },
);

it("runs the Command with the Forge project ID and audits the verified account", async () => {
  const result = { projectId: "10001", connectionId: null, connections: [] };
  const publish = vi.spyOn(audit, "publish").mockResolvedValue(undefined);
  try {
    getSettings.mockResolvedValue(ok(result));
    await expect(
      call("bugSharing.get", { projectId: "99999" }),
    ).resolves.toEqual({ result });
    expect(getSettings).toHaveBeenCalledWith(
      { projectId: "10001" },
      expect.objectContaining({
        installation: expect.objectContaining({ cloudId }),
        principal: expect.objectContaining({ accountId }),
        user: { request: expect.any(Function) },
      }),
    );
    const events = publish.mock.calls.map(([event]) => event);
    expect(events).toHaveLength(2);
    expect(events).toMatchObject([
      {
        type: "com.forge-ahead.rpc.authorization",
        data: {
          accountId,
          method: "bugSharing.get",
          correlationId: expect.any(String),
        },
      },
      {
        type: "com.forge-ahead.rpc.outcome",
        data: {
          accountId,
          method: "bugSharing.get",
          correlationId: events[0]?.data.correlationId,
        },
      },
    ]);
  } finally {
    publish.mockRestore();
  }
});

it("checks Project Admin permission on the Forge project, not the payload project", async () => {
  const { options } =
    await vi.importActual<typeof import("../../src/rpc")>("../../src/rpc");
  const set = options.handlers["bugSharing.set"];
  if (!set) throw Error("Missing Bug sharing settings Command");
  setSettings.mockImplementationOnce(set);
  read.mockResolvedValueOnce(
    Response.json({ accountId, active: true, accountType: "atlassian" }),
  );
  const permissionPath =
    "/rest/api/3/mypermissions?permissions=ADMINISTER_PROJECTS&projectId=";
  read.mockImplementation(async (path) =>
    Response.json({
      permissions: {
        ADMINISTER_PROJECTS: {
          havePermission: path === `${permissionPath}99999`,
        },
      },
    }),
  );

  await expect(
    call("bugSharing.set", { projectId: "99999", connectionId: null }),
  ).resolves.toEqual({
    error: { code: -32001, message: "Not permitted" },
  });
  expect(read).toHaveBeenLastCalledWith(
    `${permissionPath}10001`,
    expect.any(Object),
  );
});

it("returns the public Command error for a failed settings update", async () => {
  setSettings.mockResolvedValue(
    err({ name: "connection-unavailable", detail: "private detail" }),
  );
  await expect(
    call("bugSharing.set", {
      connectionId: "00000000-0000-4000-8000-000000000003",
    }),
  ).resolves.toEqual({
    error: { code: -32010, message: "Connection unavailable" },
  });
});
