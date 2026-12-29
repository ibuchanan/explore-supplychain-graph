import { withLogContext } from "@forge-ahead/logging";
import { afterEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  persisted: [] as { kind: string; event: Record<string, unknown> }[],
  identity: {
    installationId: "test-installation",
    environment: "test-environment",
  },
}));

vi.mock("../../src/logging/log-events", async (importOriginal) => ({
  ...(await importOriginal()),
  runtimeIdentity: () => state.identity,
  persistEvent: async (kind: string, event: Record<string, unknown>) => {
    state.persisted.push({ kind, event: structuredClone(event) });
  },
}));

afterEach(() => {
  vi.restoreAllMocks();
  state.persisted.length = 0;
});

it("captures approved publication logs to operational storage while preserving console severity", async () => {
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const { logger, withOperationalLogs } = await import(
    "../../src/logging/logging"
  );

  await withOperationalLogs(async () => {
    logger.info(
      { stage: "ingestion", outcome: "succeeded", secret: "drop-me" },
      "workdown.publication.summary",
    );
    logger.warn(
      { stage: "notification", outcome: "failed", detail: "drop-me" },
      "workdown.publication.summary",
    );
  });

  expect(info).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(state.persisted).toHaveLength(2);
  expect(state.persisted.map(({ kind }) => kind)).toEqual([
    "operational",
    "operational",
  ]);
  expect(state.persisted.map(({ event }) => event["data"])).toEqual([
    {
      installationId: "test-installation",
      environment: "test-environment",
      level: "info",
      event: "workdown.publication.summary",
      stage: "ingestion",
      outcome: "succeeded",
    },
    {
      installationId: "test-installation",
      environment: "test-environment",
      level: "warn",
      event: "workdown.publication.summary",
      stage: "notification",
      outcome: "failed",
    },
  ]);
  for (const { event } of state.persisted) {
    expect(event).toMatchObject({
      specversion: "1.0",
      source: "urn:workdown:operational",
      id: expect.any(String),
      time: expect.any(String),
    });
    expect(String(event["type"])).toMatch(/^com\.workdown\.log\.(info|warn)$/);
  }
  expect(JSON.stringify(state.persisted)).not.toContain("drop-me");
});

const requestId = "12345678-1234-4234-8234-123456789abc";

it.each([
  {
    event: "workdown.background",
    data: { stage: "delivery", outcome: "succeeded", attempt: 2 },
    trace: { correlationId: requestId, invocationId: requestId },
    fields: { handoffId: requestId },
    invalid: { stage: "unknown" },
  },
  {
    event: "workdown.command",
    data: { callPath: "web", outcome: "succeeded", durationMs: 4 },
    fields: { correlationId: requestId },
    trace: { correlationId: requestId, invocationId: requestId },
    invalid: { outcome: "unknown" },
  },
  {
    event: "workdown.publication",
    data: { stage: "acknowledgment-storage", outcome: "recorded" },
    trace: { correlationId: requestId },
    invalid: { stage: "unknown" },
  },
  {
    event: "workdown.publication.summary",
    data: { stage: "notification", outcome: "succeeded" },
    trace: { correlationId: requestId },
    invalid: { outcome: "unknown" },
  },
  {
    event: "workdown.connection.setup",
    data: { stage: "import", outcome: "refused", reason: "same-site" },
    trace: { correlationId: requestId, invocationId: requestId },
    invalid: { stage: "unknown" },
  },
  {
    event: "workdown.jira-refresh",
    data: { outcome: "queued", attempt: 1, correlationId: requestId },
    invalid: { outcome: "unknown" },
  },
])(
  "stores allowed $event fields and drops unknown stages or outcomes",
  async ({ event, data, trace, fields, invalid }) => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    const { logger, withOperationalLogs } = await import(
      "../../src/logging/logging"
    );
    await withLogContext({ requestId }, () =>
      withOperationalLogs(() => {
        logger.info({ ...data, ...fields, extra: "not stored" }, event);
        logger.info({ ...data, ...fields, ...invalid }, event);
      }),
    );
    expect(state.persisted.map(({ event }) => event["data"])).toEqual([
      { ...state.identity, level: "info", event, ...data, ...trace },
    ]);
  },
);

it("caps capture at five events, drops unknown records, and isolates invocations", async () => {
  vi.spyOn(console, "info").mockImplementation(() => {});
  const { logger, withOperationalLogs } = await import(
    "../../src/logging/logging"
  );
  await withOperationalLogs(async () => {
    logger.info({ stage: "ingestion", outcome: "succeeded" }, "unapproved");
    for (let i = 0; i < 9; i++)
      logger.info(
        { stage: "ingestion", outcome: "succeeded" },
        "workdown.publication.summary",
      );
  });
  expect(state.persisted).toHaveLength(5);
  await withOperationalLogs(async () => {});
  expect(state.persisted).toHaveLength(5);
});

it("keeps a late failure when routine events fill capture", async () => {
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { logger, withOperationalLogs } = await import(
    "../../src/logging/logging"
  );
  await withOperationalLogs(async () => {
    for (let i = 0; i < 6; i++)
      logger.info(
        { stage: "ingestion", outcome: "succeeded" },
        "workdown.publication.summary",
      );
    logger.error(
      { stage: "notification", outcome: "failed" },
      "workdown.publication.summary",
    );
  });
  expect(state.persisted).toHaveLength(5);
  expect(state.persisted.at(-1)?.event["data"]).toMatchObject({
    stage: "notification",
    outcome: "failed",
  });
});

it("flushes partial failures once and returns the business result at the elapsed budget", async () => {
  vi.useFakeTimers();
  vi.spyOn(console, "info").mockImplementation(() => {});
  const events = await import("../../src/logging/log-events");
  const write = vi
    .spyOn(events, "persistEvent")
    .mockRejectedValueOnce(Error("private"))
    .mockImplementationOnce(() => new Promise(() => {}));
  const { logger, withOperationalLogs } = await import(
    "../../src/logging/logging"
  );
  const work = withOperationalLogs(async () => {
    for (let i = 0; i < 2; i++)
      logger.info(
        { stage: "ingestion", outcome: "succeeded" },
        "workdown.publication.summary",
      );
    return "business-result";
  });
  await vi.advanceTimersByTimeAsync(250);
  expect(await work).toBe("business-result");
  expect(write).toHaveBeenCalledTimes(2);
  vi.useRealTimers();
});
