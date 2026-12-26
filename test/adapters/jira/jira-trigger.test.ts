import { assert, beforeEach, expect, it, vi } from "vitest";

const cloudId = "00000000-0000-4000-8000-000000000001";
const state = vi.hoisted(() => ({
  environment: "DEVELOPMENT",
  starts: [] as unknown[],
  principals: [] as string[],
  deny: false,
  readScenario: undefined as
    | ((
        context: import("../../../src/adapters/jira/jira").CommandContext,
      ) => Promise<void>)
    | undefined,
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
vi.mock("@forge-ahead/logging", async (original) => {
  const actual = await original<typeof import("@forge-ahead/logging")>();
  const diagnostic = (fields: object, message: string) =>
    state.log.push([{ ...actual.getLogContext(), ...fields }, message]);
  return {
    ...actual,
    createForgeLogger: () => ({
      info: (fields: object, message: string) =>
        message === "workdown.background"
          ? diagnostic(fields, message)
          : state.log.push([fields, message]),
      warn: diagnostic,
      error: diagnostic,
    }),
  };
});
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
    start: async (
      ...args: [
        unknown,
        import("../../../src/adapters/jira/jira").CommandContext,
      ]
    ) => {
      if (state.deny) throw new Error("private access detail");
      if (state.readScenario) {
        try {
          await state.readScenario(args[1]);
        } catch {
          // Like the real Command, return a safe error instead of the Jira failure.
        }
        return { error: "field-unreadable" };
      }
      state.starts.push(args);
      return { value: {} };
    },
  },
}));

import { readSourceJira } from "../../../src/adapters/jira/jira";
import { onJiraChange } from "../../../src/adapters/jira/jira-trigger";

import { onRetry } from "../../../src/retry-trigger";

const context = { installContext: `ari:cloud:jira::site/${cloudId}` };
it.each([
  {
    reason: "authorization",
    dependencyStatus: 403,
    outcome: "failed",
    jobs: 0,
  },
  {
    reason: "malformed-response",
    dependencyStatus: 200,
    outcome: "failed",
    jobs: 0,
  },
  {
    reason: "request-budget",
    dependencyStatus: undefined,
    outcome: "failed",
    jobs: 0,
  },
  {
    reason: "deadline",
    dependencyStatus: undefined,
    outcome: "queued",
    jobs: 1,
  },
] as const)(
  "reports $reason without changing Jira retry policy",
  async ({ reason, dependencyStatus, outcome, jobs }) => {
    state.readScenario = async (command) => {
      const request = () =>
        readSourceJira(
          {
            ...command,
            principal: {
              ...command.principal,
              authorization: async () =>
                new Response("private Jira response", {
                  status: dependencyStatus ?? 200,
                }),
            },
          },
          "private Jira path",
        );
      if (reason === "request-budget") {
        for (let i = 0; i < 61; i++)
          await readSourceJira(
            {
              ...command,
              principal: {
                ...command.principal,
                authorization: async () => Response.json({}),
              },
            },
            "private Jira path",
          );
        return;
      }
      await request();
    };
    const clock =
      reason === "deadline"
        ? vi
            .spyOn(performance, "now")
            .mockReturnValueOnce(0)
            .mockReturnValue(15_000)
        : undefined;
    try {
      await onJiraChange(
        { eventType: "avi:jira:updated:issue", issue: { id: "10042" } },
        context,
      );
      expect(state.jobs).toHaveLength(jobs);
      expect(state.log).toContainEqual([
        expect.objectContaining({
          stage: "jira-change",
          outcome,
          reason,
          dependencyStatus,
        }),
        "workdown.background",
      ]);
      expect(JSON.stringify(state.log)).not.toMatch(
        /private Jira|10042|retained-admin/,
      );
    } finally {
      clock?.mockRestore();
    }
  },
);

beforeEach(() => {
  state.readScenario = undefined;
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
it("gives each Jira change a fresh invocation ID, not an ID supplied by the event", async () => {
  const requestId = "00000000-0000-4000-8000-000000000003";
  const event = {
    eventType: "avi:jira:updated:issue",
    issue: { id: "10042" },
    requestId,
  };
  const ids = [];
  for (const _ of [0, 1]) {
    await onJiraChange(event, context);
    expect(state.log).toContainEqual([
      expect.objectContaining({
        stage: "jira-change",
        outcome: "completed",
        requestId: expect.stringMatching(
          /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
        ),
      }),
      "workdown.background",
    ]);
    ids.push(JSON.stringify(state.log));
    state.log.length = 0;
  }
  expect(ids[0]).not.toEqual(ids[1]);
  expect(ids.join()).not.toContain(requestId);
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
