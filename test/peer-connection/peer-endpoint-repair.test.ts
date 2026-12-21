import { expect, it, vi } from "vitest";
import {
  endpoint,
  forge,
  jiraAdmin,
  peerState,
  sourceCloud,
} from "./peer-harness";

const installationId = new URL(endpoint).hostname.split(".")[0];
const old =
  "https://99999999-9999-4999-8999-999999999999.webtrigger.atlassian.app/public/old-routing-token";
const fresh = `${endpoint}-fresh-routing-token`;

async function run(target = installationId) {
  const { handler } = await import("../../src/logging/log-resolver");
  const installContext = `ari:cloud:jira::site/${sourceCloud}`;
  return handler(
    {
      call: {
        functionKey: "diagnostics.peerEndpoint.repair",
        payload: { installationId: target },
      },
      context: { accountId: "admin", cloudId: sourceCloud, installContext },
    },
    { installContext, principal: { accountId: "admin" } },
  );
}

function fixture(page: unknown = { results: [] }) {
  vi.stubEnv("WORKDOWN_PEER_REPAIR_TARGET", installationId);
  jiraAdmin();
  forge.query.mockReturnValue({
    where: () => ({ limit: () => ({ getMany: async () => page }) }),
  });
  forge.queryUrls
    .mockResolvedValueOnce([
      route(old),
      route(endpoint),
      route(old, "other-module"),
    ])
    .mockResolvedValueOnce([route(old), route(endpoint), route(fresh)])
    .mockResolvedValue([route(endpoint), route(fresh)]);
  forge.getUrl.mockResolvedValue(fresh);
}

const route = (url: string, moduleKey = "workdown-peer") => ({
  url,
  moduleKey,
});

it("retires only the mismatched route after verifying a registered replacement", async () => {
  fixture();
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  try {
    const result = await run();
    expect(result).toEqual({
      ok: true,
      result: {
        outcome: "repaired",
        retiredCount: 1,
        hostname: new URL(fresh).hostname,
      },
    });
    expect(forge.getUrl.mock.calls).toEqual([
      ["workdown-peer", true],
      ["workdown-peer"],
    ]);
    expect(forge.set).toHaveBeenCalledWith(
      `peer-endpoint-repair:v1:${installationId}`,
      true,
      { keyPolicy: "FAIL_IF_EXISTS" },
    );
    expect(forge.deleteUrl).toHaveBeenCalledExactlyOnceWith(old);
    expect(forge.queryUrls.mock.invocationCallOrder[1]).toBeLessThan(
      forge.deleteUrl.mock.invocationCallOrder[0] ?? 0,
    );
    expect(JSON.stringify([result, info.mock.calls])).not.toContain(
      "routing-token",
    );
  } finally {
    info.mockRestore();
  }
});

it.each([
  { results: [{ value: { state: "active" } }] },
  { results: [{ value: { state: "pending" } }] },
  { results: [], nextCursor: "more" },
])("refuses an unsafe or incomplete connection inventory", async (page) => {
  fixture(page);
  expect(await run()).toMatchObject({ ok: false, code: -32001 });
  expect(forge.queryUrls).not.toHaveBeenCalled();
  expect(forge.getUrl).not.toHaveBeenCalled();
});

it("requires an armed and confirmed Development installation and Jira admin", async () => {
  fixture();
  expect(await run("wrong-installation")).toMatchObject({ ok: false });
  vi.stubEnv("WORKDOWN_PEER_REPAIR_TARGET", undefined);
  expect(await run()).toMatchObject({ ok: false });
  vi.stubEnv("WORKDOWN_PEER_REPAIR_TARGET", installationId);
  peerState.environmentType = "PRODUCTION";
  expect(await run()).toMatchObject({ ok: false });
  peerState.environmentType = "DEVELOPMENT";
  jiraAdmin(false);
  expect(await run()).toMatchObject({ ok: false });
  expect(forge.queryUrls).not.toHaveBeenCalled();
  expect(forge.getUrl).not.toHaveBeenCalled();
});

it("does not force-create when the one-shot claim fails", async () => {
  fixture();
  forge.set.mockRejectedValue(new Error("claim already exists"));
  expect(await run()).toMatchObject({ ok: false, code: -32603 });
  expect(forge.getUrl).not.toHaveBeenCalled();
});

it.each(["invalid", "unregistered"])(
  "does not delete without a verified replacement: %s",
  async (variant) => {
    fixture();
    if (variant === "invalid") forge.getUrl.mockResolvedValue(old);
    else forge.queryUrls.mockReset().mockResolvedValue([route(old)]);
    expect(await run()).toMatchObject({
      ok: false,
      outcome: "partial",
      retiredCount: 0,
    });
    expect(forge.getUrl).toHaveBeenCalledExactlyOnceWith("workdown-peer", true);
    expect(forge.deleteUrl).not.toHaveBeenCalled();
  },
);

it("reports partial retirement and stops after a deletion error", async () => {
  fixture();
  const more = [old, `${old}-second`, `${old}-third`].map((url) => route(url));
  forge.queryUrls
    .mockReset()
    .mockResolvedValueOnce(more)
    .mockResolvedValueOnce([...more, route(fresh)]);
  forge.deleteUrl
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error("private error"));
  expect(await run()).toMatchObject({
    ok: false,
    outcome: "partial",
    step: "retire-mismatched",
    retiredCount: 1,
  });
  expect(forge.deleteUrl).toHaveBeenCalledTimes(2);
  expect(forge.getUrl).toHaveBeenCalledTimes(1);
});

it("does not claim success if ordinary lookup returns an invalid URL", async () => {
  fixture();
  forge.getUrl.mockResolvedValueOnce(fresh).mockResolvedValueOnce(old);
  expect(await run()).toMatchObject({
    ok: false,
    outcome: "partial",
    step: "ordinary-lookup",
    retiredCount: 1,
  });
});
