import { beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  accountIds: [] as string[],
  paths: [] as string[],
  appCalls: 0,
  denied: false,
}));
vi.mock("@forge/api", () => ({
  default: {
    asUser: (accountId: string) => {
      state.accountIds.push(accountId);
      return {
        requestJira: async (path: string, init?: RequestInit) => {
          state.paths.push(path);
          if (path === "/rest/api/3/myself") {
            if (init?.redirect === "error")
              throw new Error("Unexpected redirect");
            return { ok: true, status: 200, json: async () => ({}) };
          }
          if (state.denied) throw new Error("private authorization details");
          return {
            ok: true,
            status: 200,
            json: async () => ({ fields: { parent: { id: "10042" } } }),
          };
        },
      };
    },
    asApp: () => {
      state.appCalls++;
      throw new Error("must not use app access");
    },
  },
  assumeTrustedRoute: (path: string) => path,
}));

import { jiraGet } from "../../../src/adapters/jira/jira";
import { userJiraReader } from "../../../src/adapters/jira/jira-user-reader";
import { eventPrincipal } from "../../../src/adapters/jira/jira-event-adapter";

it("does not follow redirects on a Forge Jira read", async () => {
  await expect(
    userJiraReader()("myself", new AbortController().signal),
  ).rejects.toThrow("Unexpected redirect");
});

beforeEach(() => {
  state.accountIds.length = 0;
  state.paths.length = 0;
  state.appCalls = 0;
  state.denied = false;
});
it("routes Jira reads as the retained account without caller tokens or app fallback", async () => {
  const principal = eventPrincipal("sharing-admin");
  const response = await jiraGet(
    { cloudId: "site", apiBase: "unused" },
    principal.authorization,
    "issue/10044?fields=parent",
  );
  expect(await response.json()).toEqual({
    fields: { parent: { id: "10042" } },
  });
  expect(state.accountIds).toEqual(["sharing-admin"]);
  expect(state.paths).toEqual(["/rest/api/3/issue/10044?fields=parent"]);
  state.denied = true;
  await expect(
    jiraGet(
      { cloudId: "site", apiBase: "unused" },
      principal.authorization,
      "field/search",
    ),
  ).rejects.toThrow();
  expect(state.appCalls).toBe(0);
});

it("rejects noncanonical Jira paths without calling Forge", async () => {
  const read = userJiraReader();
  const signal = new AbortController().signal;
  for (const path of ["/myself", "issue\\detail", "issue/../myself"]) {
    await expect(read(path, signal)).rejects.toThrow(
      "Unsupported product path",
    );
  }
  expect(state.paths).toEqual([]);
});
