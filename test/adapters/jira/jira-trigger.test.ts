import { assert, beforeEach, expect, it, vi } from "vitest";

const cloudId = "00000000-0000-4000-8000-000000000001";
const state = vi.hoisted(() => ({
  environment: "DEVELOPMENT",
  starts: [] as unknown[],
  principals: [] as string[],
  deny: false,
  log: [] as unknown[],
  scopes: [] as string[],
  lookupUnavailable: false,
  jobs: [] as import("@forge/events").AsyncEvent["body"][],
}));
vi.mock("@forge/events", async (original) => ({
  ...(await original<typeof import("@forge/events")>()),
  Queue: class {
    async push(job: { body: import("@forge/events").AsyncEvent["body"] }) {
      state.jobs.push(job.body);
    }
  },
}));
vi.mock("@forge/api", () => ({
  getAppContext: () => ({ environmentType: state.environment }),
}));
vi.mock("@forge-ahead/logging", async (original) => ({
  ...(await original<typeof import("@forge-ahead/logging")>()),
  createForgeLogger: () => ({
    info: (...args: unknown[]) => state.log.push(args),
  }),
}));
vi.mock("../../../src/exchange/exchange-registry", () => ({
  registrationsForSubject: async (site: string, document: string) => {
    state.scopes.push(document);
    if (state.lookupUnavailable) throw new Error("private storage detail");
    return [
      {
        cloudId: site,
        connection: "development-loopback",
        document: `ari:cloud:jira:${site}:issue/10042`,
        accountId: "retained-admin",
      },
    ];
  },
}));
vi.mock("../../../src/adapters/jira/jira-event-adapter", () => ({
  eventPrincipal: (accountId: string) => {
    state.principals.push(accountId);
    return {
      accountId,
      authorization: async () => {
        throw new Error("private access detail");
      },
    };
  },
}));
vi.mock("../../../src/rpc", () => ({
  exchange: {
    start: async (...args: unknown[]) => {
      if (state.deny) throw new Error("private access detail");
      state.starts.push(args);
      return { value: {} };
    },
  },
}));

import { onJiraChange } from "../../../src/adapters/jira/jira-trigger";

import { onRetry } from "../../../src/retry-trigger";

const context = { installContext: `ari:cloud:jira::site/${cloudId}` };
beforeEach(() => {
  state.environment = "DEVELOPMENT";
  state.starts.length = 0;
  state.principals.length = 0;
  state.log.length = 0;
  state.scopes.length = 0;
  state.deny = false;
  state.lookupUnavailable = false;
  state.jobs.length = 0;
});
it("binds Subject updates to the installed site and retained sharing principal", async () => {
  await onJiraChange(
    {
      eventType: "avi:jira:updated:issue",
      issue: { id: "10042" },
      atlassianId: "event-actor",
      secret: "private payload",
    },
    context,
  );
  expect(state.scopes).toEqual([`ari:cloud:jira:${cloudId}:issue/10042`]);
  expect(state.starts).toMatchObject([
    [
      {
        issue: "10042",
        profile: "jira-epic",
        connection: "development-loopback",
      },
      { installation: { cloudId }, principal: { accountId: "retained-admin" } },
    ],
  ]);
  expect(state.principals).toEqual(["retained-admin"]);
  expect(JSON.stringify(state.log)).not.toMatch(
    /private payload|event-actor|retained-admin|10042/,
  );
});
it("ignores child-only updates without resolving a sharing principal", async () => {
  await onJiraChange(
    {
      eventType: "avi:jira:updated:issue",
      issue: { id: "10044", fields: { parent: { id: "10042" } } },
    },
    context,
  );
  expect(state.starts).toEqual([]);
  expect(state.principals).toEqual([]);
});
it("reports failed Subject republishing without logging raw exceptions", async () => {
  state.deny = true;
  await onJiraChange(
    { eventType: "avi:jira:updated:issue", issue: { id: "10042" } },
    context,
  );
  expect(state.starts).toEqual([]);
  expect(state.log).toContainEqual([
    { attempted: 1, failed: 1 },
    "workdown.jira-change.completed",
  ]);
  expect(JSON.stringify(state.log)).not.toContain("private access detail");
});
it("does not operate without trusted installation context", async () => {
  const event = { eventType: "avi:jira:updated:issue", issue: { id: "10042" } };
  await onJiraChange(event, {});
  expect(state.starts).toEqual([]);
  expect(state.scopes).toEqual([]);
});

it("recovers a failed Subject lookup without a second Jira event", async () => {
  state.lookupUnavailable = true;
  await onJiraChange(
    { eventType: "avi:jira:updated:issue", issue: { id: "10042" } },
    context,
  );
  expect(state.starts).toHaveLength(0);
  expect(state.jobs).toHaveLength(1);
  state.lookupUnavailable = false;
  const [body] = state.jobs;
  assert.isDefined(body);
  await onRetry(
    {
      body,
      queueName: "workdown-retries",
      jobId: "job",
      eventId: "event",
    },
    context,
  );
  expect(state.starts).toHaveLength(1);
  expect(state.jobs).toHaveLength(1);
  expect(JSON.stringify(state.log)).not.toContain("private storage detail");
});

it("requests only three recovery attempts and reports when lookup recovery is exhausted", async () => {
  state.lookupUnavailable = true;
  await onJiraChange(
    { eventType: "avi:jira:updated:issue", issue: { id: "10042" } },
    context,
  );
  expect(state.jobs).toHaveLength(1);
  const [body] = state.jobs;
  assert.isDefined(body);
  const event = {
    body,
    queueName: "workdown-retries",
    jobId: "job",
    eventId: "event",
  };
  for (const retryCount of [0, 1]) {
    expect(
      await onRetry(
        {
          ...event,
          retryContext: {
            retryCount,
            retryReason: "FUNCTION_RETRY_REQUEST",
            retryData: {},
          },
        },
        context,
      ),
    ).toMatchObject({ _retry: true });
  }
  expect(
    await onRetry(
      {
        ...event,
        retryContext: {
          retryCount: 2,
          retryReason: "FUNCTION_RETRY_REQUEST",
          retryData: {},
        },
      },
      context,
    ),
  ).toBeUndefined();
  expect(state.scopes).toHaveLength(4);
  expect(state.jobs).toHaveLength(1);
  expect(state.log).toContainEqual([
    { outcome: "exhausted", reason: "unknown" },
    "workdown.jira-change.recovery",
  ]);
});
