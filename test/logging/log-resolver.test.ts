import { beforeEach, expect, it, vi } from "vitest";
import { handler } from "../../src/rpc/resolver";
import { cloudId, forgeContext } from "../support/installation";

const read = vi.hoisted(() => vi.fn());
const readPage = vi.hoisted(() => vi.fn());
const store = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("@forge/api", () => ({
  default: { asUser: () => ({ requestJira: read }) },
  assumeTrustedRoute: (path: string) => path,
  getAppContext: () => ({
    installationAri: { installationId: "installation" },
    environmentAri: { environmentId: "environment" },
  }),
}));
vi.mock("@forge/kvs", async (original) => ({
  ...(await original<object>()),
  kvs: {
    entity: () => ({
      set: store,
      query: () => {
        const query = {
          index: () => query,
          where: () => query,
          sort: () => query,
          limit: () => query,
          getMany: readPage,
        };
        return query;
      },
    }),
  },
}));

const context = { accountId: "admin", cloudId, ...forgeContext() };
const call = (payload: unknown, trusted = context) =>
  handler(
    { call: { functionKey: "logs.list", payload }, context: trusted },
    {
      installContext: trusted.installContext,
      principal: { accountId: trusted.accountId },
    },
  );

beforeEach(() => {
  store.mockClear();
  readPage.mockReset().mockResolvedValue({ results: [] });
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
  await expect(call({ kind: "audit" })).resolves.toEqual({
    result: { kind: "audit", events: [], order: "newest-first" },
  });
  expect(readPage).toHaveBeenCalledOnce();
});

it("records resolver attribution rather than caller-supplied execution context", async () => {
  await expect(
    call({
      kind: "audit",
      callPath: "web",
      authenticationMechanism: "jira-basic",
      installationId: "remote",
      environment: "remote",
    }),
  ).resolves.toMatchObject({ error: { code: -32602 } });
  expect(store).toHaveBeenCalledWith(
    expect.stringMatching(/^audit:/),
    expect.objectContaining({
      event: expect.objectContaining({
        data: expect.objectContaining({
          callPath: "resolver",
          authenticationMechanism: "forge-session",
          actor: { kind: "human", id: "admin", role: "site-admin" },
          networkOrigin: "unavailable",
          installationId: "installation",
          environment: "environment",
        }),
      }),
    }),
    expect.anything(),
  );
});

it("fails closed without trusted identity or with contradictory site binding", async () => {
  const forbidden = { error: { code: -32001, message: "Not permitted" } };
  await expect(
    call({ kind: "audit", accountId: "admin" }, { ...context, accountId: "" }),
  ).resolves.toEqual(forbidden);
  await expect(
    call({ kind: "audit" }, { ...context, cloudId: "foreign" }),
  ).resolves.toEqual(forbidden);
  expect(read).not.toHaveBeenCalled();
  expect(readPage).not.toHaveBeenCalled();
});

it("denies a mismatched Jira account before running the Command", async () => {
  await expect(
    call({ kind: "audit" }, { ...context, accountId: "other" }),
  ).resolves.toEqual({ error: { code: -32001, message: "Not permitted" } });
  expect(readPage).not.toHaveBeenCalled();
});

it("rejects invalid parameters without reading storage", async () => {
  await expect(call({ kind: "private-invalid-kind" })).resolves.toEqual({
    error: { code: -32602, message: "Invalid params" },
  });
  expect(readPage).not.toHaveBeenCalled();
});

it("sanitizes thrown storage failures", async () => {
  readPage.mockRejectedValueOnce(new Error("private storage details"));
  await expect(call({ kind: "audit" })).resolves.toEqual({
    error: { code: -32014, message: "Logs unavailable" },
  });
});
