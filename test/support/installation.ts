import type { Result } from "@forge-ahead/errors";
import { expectErr, expectOk } from "@forge-ahead/errors/testing";
import type { RpcClientFailure } from "@forge-ahead/rpc/client";
import { createRpcTestHarness } from "@forge-ahead/rpc/testing";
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

type RpcCall<T> = PromiseLike<Result<T, RpcClientFailure>>;

/** Read the value of a call that must succeed. */
export const success = async <T>(call: RpcCall<T>): Promise<T> =>
  expectOk(await call);

/** Read the original RPC client failure without changing its kind or payload. */
export const failure = async (
  call: RpcCall<unknown>,
): Promise<
  RpcClientFailure & {
    status?: number;
    code?: number;
    error?: { code: number; message: string; data?: unknown };
  }
> => expectErr(await call);
