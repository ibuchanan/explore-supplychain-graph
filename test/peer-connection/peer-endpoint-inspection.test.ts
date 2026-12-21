import { expect, it } from "vitest";
import {
  endpoint,
  forge,
  jiraAdmin,
  peerState,
  sourceCloud,
} from "./peer-harness";

async function inspect() {
  const { handler } = await import("../../src/logging/log-resolver");
  const installContext = `ari:cloud:jira::site/${sourceCloud}`;
  return handler(
    {
      call: { functionKey: "diagnostics.peerEndpoint.inspect", payload: {} },
      context: { accountId: "admin", cloudId: sourceCloud, installContext },
    },
    { installContext, principal: { accountId: "admin" } },
  );
}

it("returns hostname-only diagnostic evidence without looking up or changing URLs", async () => {
  jiraAdmin();
  const otherHost =
    "99999999-9999-4999-8999-999999999999.webtrigger.atlassian.app";
  forge.queryUrls.mockResolvedValue([
    { url: endpoint },
    { url: `https://user:password@${otherHost}/public/token?query#fragment` },
    { url: `https://${otherHost}/public/token?query#fragment` },
    { url: "unparseable" },
  ]);
  expect(await inspect()).toEqual({
    ok: true,
    result: {
      runtimeInstallationId: "66666666-6666-4666-8666-666666666666",
      endpoints: [
        { hostname: new URL(endpoint).hostname, issue: null },
        { hostname: otherHost, issue: "unexpected-hostname-format" },
        { hostname: otherHost, issue: "hostname-installation-mismatch" },
        { hostname: null, issue: "unexpected-hostname-format" },
      ],
    },
  });
  expect(forge.queryUrls).toHaveBeenCalledExactlyOnceWith("workdown-peer");
  expect(forge.getUrl).not.toHaveBeenCalled();
  expect(forge.deleteUrl).not.toHaveBeenCalled();
  expect(forge.operational).not.toHaveBeenCalled();
});

it.each([
  { environment: "STAGING", admin: true },
  { environment: "PRODUCTION", admin: true },
  { environment: "DEVELOPMENT", admin: false },
  { environment: "DEVELOPMENT", admin: true, cloud: "other-site" },
] as const)(
  "denies inspection before listing: $environment $admin $cloud",
  async (testCase) => {
    peerState.environmentType = testCase.environment;
    if ("cloud" in testCase)
      peerState.installationCloudOverride = testCase.cloud;
    jiraAdmin(testCase.admin);
    expect(await inspect()).toEqual({ ok: false, code: -32001 });
    expect(forge.queryUrls).not.toHaveBeenCalled();
  },
);

it("does not fall back to getUrl when the inventory is empty", async () => {
  jiraAdmin();
  forge.queryUrls.mockResolvedValue([]);
  expect(await inspect()).toMatchObject({
    ok: true,
    result: { endpoints: [] },
  });
  expect(forge.getUrl).not.toHaveBeenCalled();
});
