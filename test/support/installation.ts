import type { RpcClientFailure } from "@forge-ahead/rpc/client";
import { createRpcTestHarness } from "@forge-ahead/rpc/testing";
import { expect } from "vitest";
import { runSync } from "../../src/index";

/** The synthetic Jira site every inbound suite is installed on. */
export const cloudId = "00000000-0000-4000-8000-000000000001";

/** The Forge invocation context for an installation on `site`. */
export const forgeContext = (site = cloudId) => ({
  installContext: `ari:cloud:jira::site/${site}`,
});

/** The installation a Command handler sees once the webtrigger admits a call. */
export const admittedInstallation = {
  cloudId,
  apiBase: `https://api.atlassian.com/ex/jira/${cloudId}`,
};

/** Synthetic Basic credentials; Jira fakes see them forwarded as-is. */
export const authorization = "Basic dGVzdDpmYWtl";

/**
 * Call the real webtrigger, with its ingress, authentication, authorization,
 * and dispatch, as an authenticated caller on `site`.
 */
export const harness = (handler = runSync, site = cloudId) =>
  createRpcTestHarness(handler, forgeContext(site), {
    headers: { Authorization: [authorization] },
  });

/** Resolve to the typed failure of a call that must not succeed. */
export const failure = async (call: Promise<unknown>) => {
  const reason = await call.then(
    (result) =>
      expect.fail(`Expected a failure, got ${JSON.stringify(result)}`),
    (reason: unknown) => reason,
  );
  expect(reason).toHaveProperty("kind");
  return reason as RpcClientFailure & {
    status?: number;
    code?: number;
    error?: { code: number; message: string; data?: unknown };
  };
};
