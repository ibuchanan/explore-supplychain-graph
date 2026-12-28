import { expect, it, vi } from "vitest";
import type {
  ConnectionRecord,
  Lifecycle,
} from "../../src/peer-connection/connection-storage";
import {
  destination,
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
    expect(JSON.stringify([result, info.mock.calls])).not.toContain(
      "routing-token",
    );
  } finally {
    info.mockRestore();
  }
});

const pending = {
  connectionId: "77777777-7777-4777-8777-777777777777",
  direction: "outgoing",
  peer: destination,
  invitationExpiresAt: "2026-12-29T00:00:00.000Z",
  state: "pending",
} satisfies ConnectionRecord;

const revoked = {
  revision: "revoked",
  payload: {
    record: {
      ...pending,
      state: "revoked",
      revocationNotification: "not-applicable",
    },
    revokedAt: Date.parse("2026-12-28T00:00:00.000Z"),
  },
} satisfies Lifecycle;

it("repairs when the insertion snapshot is pending but the lifecycle is revoked", async () => {
  fixture({ results: [{ value: pending }] });
  forge.readEntity.mockResolvedValue(revoked);
  expect(await run()).toMatchObject({
    ok: true,
    result: { outcome: "repaired", retiredCount: 1 },
  });
  expect(forge.deleteUrl).toHaveBeenCalledExactlyOnceWith(old);
});

it.each(["active", "pending", "incomplete"])(
  "refuses an unsafe or incomplete connection inventory: %s",
  async (state) => {
    fixture({
      results: [{ value: pending }],
      ...(state === "incomplete" ? { nextCursor: "more" } : {}),
    });
    if (state === "active") {
      forge.readEntity.mockResolvedValue({
        revision: "active",
        payload: {
          record: {
            ...pending,
            state: "active",
            readiness: "confirmed",
            credentialGeneration: 1,
          },
        },
      });
    } else if (state === "incomplete") {
      forge.readEntity.mockResolvedValue(revoked);
    }
    expect(await run()).toMatchObject({ ok: false, code: -32001 });
    expect(forge.queryUrls).not.toHaveBeenCalled();
    expect(forge.getUrl).not.toHaveBeenCalled();
  },
);

it("keeps the old route if a new pending Connection appears before retirement", async () => {
  const page: { results: { value: ConnectionRecord }[] } = {
    results: [{ value: pending }],
  };
  fixture(page);
  forge.readEntity.mockImplementation(async (id: string) =>
    id === pending.connectionId ? revoked : undefined,
  );
  forge.getUrl.mockImplementationOnce(async () => {
    page.results.push({
      value: {
        ...pending,
        connectionId: "88888888-8888-4888-8888-888888888888",
      },
    });
    return fresh;
  });
  expect(await run()).toMatchObject({
    ok: false,
    outcome: "partial",
    step: "recheck-connection-inventory",
    reason: "connection-inventory-not-clear",
  });
  expect(forge.deleteUrl).not.toHaveBeenCalled();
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

const claimKey = `peer-endpoint-repair:v1:${installationId}`;

it("refuses a repeat run once the installation's claim exists", async () => {
  fixture();
  forge.get.mockImplementation(async (key) => key === claimKey || undefined);
  expect(await run()).toEqual({
    ok: false,
    code: -32001,
    reason: "repair-already-claimed",
  });
  expect(forge.queryUrls).not.toHaveBeenCalled();
  expect(forge.getUrl).not.toHaveBeenCalled();
  expect(forge.set).not.toHaveBeenCalled();
});

it("refuses without force-creating when a concurrent run claims first", async () => {
  fixture();
  forge.get.mockResolvedValueOnce(undefined).mockResolvedValue(true);
  forge.set.mockRejectedValue(new Error("claim already exists"));
  expect(await run()).toEqual({
    ok: false,
    code: -32001,
    reason: "repair-already-claimed",
  });
  expect(forge.getUrl).not.toHaveBeenCalled();
});

it("reports the claim check step when the claim cannot be read", async () => {
  fixture();
  forge.get.mockRejectedValue(new Error("storage unavailable"));
  expect(await run()).toMatchObject({
    ok: false,
    outcome: "failed",
    step: "check-claim",
    reason: "operation-failed",
  });
  expect(forge.queryUrls).not.toHaveBeenCalled();
});

it("fails safely to rerun when the claim write records nothing", async () => {
  fixture();
  forge.set.mockRejectedValue(new Error("storage unavailable"));
  expect(await run()).toEqual({
    ok: false,
    code: -32603,
    outcome: "failed",
    step: "claim-once",
    reason: "claim-not-recorded",
    retiredCount: 0,
  });
  expect(forge.getUrl).not.toHaveBeenCalled();
});

it("reports partial at force-create when the mutation outcome is unknown", async () => {
  fixture();
  forge.getUrl.mockRejectedValue(new Error("request outcome unknown"));
  expect(await run()).toEqual({
    ok: false,
    code: -32603,
    outcome: "partial",
    step: "force-create",
    reason: "operation-failed",
    retiredCount: 0,
  });
  expect(forge.deleteUrl).not.toHaveBeenCalled();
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
