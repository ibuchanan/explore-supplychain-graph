import { beforeEach, expect, it, vi } from "vitest";
import { receivedWorkdownUrl } from "../../../src/adapters/jira/received-workdown-url";

const { requestJira, getAppContext } = vi.hoisted(() => ({
  requestJira: vi.fn(),
  getAppContext: vi.fn(),
}));
vi.mock("@forge/api", () => ({
  default: { asApp: () => ({ requestJira }) },
  getAppContext,
  route: ([path]: TemplateStringsArray) => path,
}));
const appId = "00000000-0000-4000-8000-000000000001";
const environmentId = "00000000-0000-4000-8000-000000000002";
const cloudId = "00000000-0000-4000-8000-000000000003";
const connection = "00000000-0000-4000-8000-000000000004";
const document = `ari:cloud:jira:${appId}:issue/10042`;

beforeEach(() => {
  requestJira.mockReset();
  getAppContext.mockReturnValue({
    appAri: { appId },
    environmentAri: { environmentId },
    installation: { contexts: [{ cloudId }] },
  });
});

it("uses the destination Jira origin and preserves both references in the link", async () => {
  requestJira.mockResolvedValue(
    Response.json({ baseUrl: "https://blue.example.com" }),
  );
  const url = new URL(
    await receivedWorkdownUrl({ cloudId, connection }, document),
  );
  expect(url.origin).toBe("https://blue.example.com");
  expect(url.pathname).toBe(`/jira/apps/${appId}/${environmentId}`);
  expect(Object.fromEntries(url.searchParams)).toEqual({
    connection,
    document,
  });
  expect(requestJira).toHaveBeenCalledWith("/rest/api/3/serverInfo", {
    signal: expect.any(AbortSignal),
  });
});

it("does not resolve a viewer URL for a different installation", async () => {
  await expect(
    receivedWorkdownUrl({ cloudId: appId, connection }, document),
  ).rejects.toThrow("Viewer installation unavailable");
  expect(requestJira).not.toHaveBeenCalled();
});
