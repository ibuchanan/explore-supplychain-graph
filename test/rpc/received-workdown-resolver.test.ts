import { readFileSync } from "node:fs";
import { beforeEach, expect, it, vi } from "vitest";
import { handler } from "../../src/exchange/received-workdown-resolver";

const { get, requestJira } = vi.hoisted(() => ({
  get: vi.fn(),
  requestJira: vi.fn(),
}));
vi.mock("../../src/rpc", () => ({ exchange: { get } }));
vi.mock("@forge/api", () => ({
  default: { asUser: () => ({ requestJira }) },
  route: ([path]: TemplateStringsArray) => path,
}));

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

function read(
  localCloud = cloudId,
  payload: object = { connection, document },
) {
  return handler(
    {
      call: { functionKey: "readReceivedBug", payload },
      context: { cloudId: localCloud, accountId, installContext },
    },
    { installContext, principal: { accountId } },
  );
}

beforeEach(() => {
  get.mockReset();
  requestJira.mockReset().mockImplementation(async (path) => {
    if (path !== "/rest/api/3/myself")
      throw new Error("Unexpected Jira request");
    return Response.json({ accountId, active: true, accountType: "atlassian" });
  });
});

it("returns the exact retained Bug and sequence under the Blue reader context", async () => {
  get.mockResolvedValue({
    value: {
      connection,
      document,
      workdown,
      updateSequenceNumber: 8,
      loopback: false,
    },
  });
  await expect(read()).resolves.toMatchObject({
    state: "ready",
    connection,
    document,
    workdown,
    updateSequenceNumber: 8,
  });
  expect(get).toHaveBeenCalledWith(
    { connection, document },
    expect.objectContaining({
      installation: expect.objectContaining({ cloudId }),
      principal: expect.objectContaining({ accountId }),
    }),
  );
  expect(requestJira).toHaveBeenCalledTimes(1);
});

it("rejects a mismatched site, unrelated input, or unverified caller before reading storage", async () => {
  await expect(read("other")).resolves.toEqual({ state: "unavailable" });
  await expect(
    read(cloudId, { connection, document, cloudId }),
  ).resolves.toEqual({ state: "unavailable" });
  requestJira.mockResolvedValueOnce(
    Response.json({
      accountId: "another-user",
      active: true,
      accountType: "atlassian",
    }),
  );
  await expect(read()).resolves.toEqual({ state: "unavailable" });
  expect(get).not.toHaveBeenCalled();
});

it.each([
  ["connection-unavailable", "unavailable"],
  ["document-unavailable", "empty"],
  ["storage-unavailable", "retry"],
])("maps %s without disclosing any content", async (error, state) => {
  get.mockResolvedValue({ error });
  await expect(read()).resolves.toEqual({ state });
});

it("does not render a retained Epic in the Bug viewer", async () => {
  get.mockResolvedValue({
    value: { connection, document, workdown: epic, updateSequenceNumber: 1 },
  });
  await expect(read()).resolves.toEqual({ state: "unavailable" });
});
