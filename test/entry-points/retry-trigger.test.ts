import {
  type AsyncEvent,
  InvocationError,
  InvocationErrorCode,
} from "@forge/events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const cloudId = "00000000-0000-4000-8000-000000000001";
const document = `ari:cloud:jira:${cloudId}:issue/10042`;
const state = vi.hoisted(() => ({
  environment: "DEVELOPMENT",
  consume: vi.fn(),
  calls: [] as unknown[][],
  present: true,
  lookups: [] as string[][],
}));
vi.mock("@forge/api", () => ({
  getAppContext: () => ({ environmentType: state.environment }),
}));
vi.mock("../../src/exchange/exchange-registry", () => ({
  findRegistration: async (...reference: string[]) => {
    state.lookups.push(reference);
    if (!state.present || reference[0] !== cloudId) return undefined;
    return { accountId: "retained-admin" };
  },
}));
vi.mock("../../src/adapters/jira/jira-event-adapter", () => ({
  eventPrincipal: (accountId: string) => ({
    accountId,
    authorization: "trusted-reader",
  }),
}));
vi.mock("../../src/rpc", () => ({
  exchange: {
    consume: async (...args: unknown[]) => {
      state.calls.push(args);
      return state.consume();
    },
  },
}));

import { onRetry } from "../../src/retry-trigger";

const context = { installContext: `ari:cloud:jira::site/${cloudId}` };
const event = {
  body: {
    connection: "00000000-0000-4000-8000-000000000003",
    document,
    stage: "delivery",
    sequence: 1,
  },
  queueName: "workdown-retries",
  jobId: "job",
  eventId: "event",
} satisfies AsyncEvent;
beforeEach(() => {
  state.consume.mockReset();
  state.calls.length = 0;
  state.lookups.length = 0;
  state.present = true;
  state.environment = "DEVELOPMENT";
});
afterEach(() => vi.restoreAllMocks());

it("binds native retry requests to trusted installation and retained sharing authority", async () => {
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  const directive = new InvocationError({
    retryAfter: 15,
    retryReason: InvocationErrorCode.FUNCTION_RETRY_REQUEST,
    retryData: { private: "private retry data" },
  });
  state.consume.mockReturnValue(directive);
  expect(await onRetry(event, context)).toBe(directive);
  const records = info.mock.calls.map(([line]) => JSON.parse(String(line)));
  const record = records.find(
    ({ msg }) => msg === "workdown.retry.retry-requested",
  );
  expect(records).toContainEqual(
    expect.objectContaining({
      msg: "workdown.background",
      stage: "retry",
      outcome: "retry-requested",
    }),
  );
  expect(record).toMatchObject({
    msg: "workdown.retry.retry-requested",
    outcome: "retry-requested",
    requestId: expect.any(String),
  });
  expect(JSON.stringify(record)).not.toContain("private retry data");
  expect(JSON.stringify(record)).not.toContain(document);
  expect(state.lookups).toEqual([[cloudId, event.body.connection, document]]);
  expect(state.calls).toMatchObject([
    [
      event,
      { installation: { cloudId }, principal: { accountId: "retained-admin" } },
    ],
  ]);
});
it("ignores unregistered, cross-installation and inactive work without resolving a caller-selected principal", async () => {
  state.present = false;
  await onRetry(event, context);
  state.present = true;
  await onRetry(event, {
    installContext: "ari:cloud:jira::site/00000000-0000-4000-8000-000000000002",
  });
  await onRetry(event, {});
  expect(state.calls).toEqual([]);
});

it("logs and rethrows the original consumer failure", async () => {
  const output = vi.spyOn(console, "error").mockImplementation(() => {});
  const failure = new TypeError("private exception text");
  state.consume.mockRejectedValue(failure);
  await expect(onRetry(event, context)).rejects.toBe(failure);
  const records = output.mock.calls.map(([line]) => JSON.parse(String(line)));
  const record = records.find(({ msg }) => msg === "workdown.retry.failed");
  expect(records).toContainEqual(
    expect.objectContaining({
      msg: "workdown.background",
      stage: "retry",
      outcome: "failed",
    }),
  );
  expect(record).toMatchObject({
    msg: "workdown.retry.failed",
    outcome: "failure",
    exceptionKind: "type-error",
    level: "error",
  });
  expect(JSON.stringify(record)).not.toContain("private exception text");
});
