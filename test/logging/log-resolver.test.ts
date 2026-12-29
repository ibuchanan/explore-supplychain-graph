import { err, ok } from "@forge-ahead/errors";
import { beforeEach, expect, it, vi } from "vitest";
import * as resolver from "../../src/logging/log-resolver";
import type { invokeCommand } from "../../src/rpc";
import { cloudId, forgeContext } from "../support/installation";

const read = vi.hoisted(() => vi.fn());
vi.mock("@forge/api", () => ({
  default: { asUser: () => ({ requestJira: read }) },
  assumeTrustedRoute: (path: string) => path,
  getAppContext: () => ({
    installationAri: { installationId: "installation" },
    environmentAri: { environmentId: "environment" },
  }),
}));

const context = { accountId: "admin", cloudId, ...forgeContext() };
const invoke = vi.fn<typeof invokeCommand>();
const call = (payload: unknown, trusted = context) =>
  resolver.createLogResolver(invoke)(
    { call: { functionKey: "logs.list", payload }, context: trusted },
    {
      installContext: trusted.installContext,
      principal: { accountId: trusted.accountId },
    },
  );

beforeEach(() => {
  invoke.mockReset();
  read
    .mockReset()
    .mockImplementation(async (path: string) =>
      Response.json(
        path.endsWith("myself")
          ? { accountId: "admin", active: true, accountType: "atlassian" }
          : { permissions: { ADMINISTER: { havePermission: true } } },
      ),
    );
});

it("runs the log Command with trusted session identity and returns its page", async () => {
  const page = { kind: "audit", events: [], order: "newest-first" };
  invoke.mockResolvedValue(ok(page));
  const params = { kind: "audit" };
  await expect(call(params)).resolves.toEqual({ ok: true, page });
  expect(invoke).toHaveBeenCalledWith(
    "logs.list",
    params,
    expect.objectContaining({
      principal: expect.objectContaining({ accountId: "admin" }),
      installation: expect.objectContaining({ cloudId }),
    }),
    expect.objectContaining({ emit: expect.any(Function) }),
    { reader: expect.any(Function), callPath: "resolver" },
  );
});

it("fails closed without trusted identity or with contradictory site binding", async () => {
  await expect(
    call({ accountId: "admin" }, { ...context, accountId: "" }),
  ).resolves.toEqual({ ok: false, error: "forbidden" });
  await expect(call({}, { ...context, cloudId: "foreign" })).resolves.toEqual({
    ok: false,
    error: "forbidden",
  });
  expect(invoke).not.toHaveBeenCalled();
});

it("denies a mismatched Jira account before running the Command", async () => {
  await expect(
    call({ kind: "audit" }, { ...context, accountId: "other" }),
  ).resolves.toEqual({
    ok: false,
    error: "forbidden",
  });
  expect(invoke).not.toHaveBeenCalled();
});

it.each([
  [-32001, "forbidden", "forbidden"],
  [-32602, "invalid-params", "invalid-params"],
  [-32014, "logs-unavailable", "logs-unavailable"],
  [-32603, "logs-unavailable", "internal-error"],
])(
  "maps Command error %s without exposing details",
  async (code, error, kind) => {
    invoke.mockResolvedValue(err({ kind, code, message: "secret" }));
    await expect(call({ kind: "audit" })).resolves.toEqual({
      ok: false,
      error,
    });
  },
);

it("sanitizes thrown failures", async () => {
  invoke.mockRejectedValue(new Error("secret"));
  await expect(call({ kind: "audit" })).resolves.toEqual({
    ok: false,
    error: "logs-unavailable",
  });
});
