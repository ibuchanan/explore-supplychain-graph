import { readFileSync } from "node:fs";
import { InvocationErrorCode } from "@forge/events";
import { err, ok } from "@forge-ahead/errors";
import { describe, expect, it } from "vitest";
import {
  createExchangeCommands,
  exchangeDocumentKey,
  type RetainedDocument,
} from "../../src/exchange/exchange-commands";
import { type IngestionFailure, stageStatus } from "../../src/exchange/retry";
import { memory, progressOf, withWorkdown } from "./exchange-fixtures";

const cloudId = "00000000-0000-4000-8000-000000000001";
const document = `ari:cloud:jira:${cloudId}:issue/10042`;
const context = {
  installation: {
    cloudId,
    apiBase: `https://api.atlassian.com/ex/jira/${cloudId}`,
  },
  principal: { accountId: "admin", authorization: "Basic fake" },
};
const params = {
  connection: "development-loopback",
  profile: "jira-epic" as const,
  issue: "10042",
};
const read = { connection: params.connection, document };
const workdown = readFileSync(
  new URL(
    "../fixtures/workdown-export/epic-empty-description.workdown",
    import.meta.url,
  ),
  "utf8",
);
function fixture(
  failure: IngestionFailure = { kind: "rate-limited", retryAfter: "5" },
) {
  const queued: Array<{ body: unknown; delay: number }> = [];
  const store = memory({ cloneOnRead: true, guardPublication: false });
  let now = Date.parse("2026-11-20T14:00:00.000Z");
  let calls = 0;
  let authorized = true;
  const commands = createExchangeCommands({
    store,
    environment: () => "DEVELOPMENT",
    generate: async () => ok(workdown),
    isProjectAdmin: async () => authorized,
    now: () => now,
    random: () => 0.5,
    schedule: async (body, delay) => {
      queued.push({ body, delay });
    },
    ingest: async () => {
      calls++;
      return err(failure);
    },
  });
  return {
    commands,
    queued,
    context,
    calls: () => calls,
    deny: () => {
      authorized = false;
    },
    advance: (ms: number) => {
      now += ms;
    },
  };
}
it("requests native retries at 5, 15 and 45 seconds then records exhaustion without throwing", async () => {
  const f = fixture();
  await f.commands.start(params, context);
  expect(f.queued).toHaveLength(1);
  expect(f.queued[0]?.delay).toBe(5);
  expect(await f.commands.status(read, context)).toMatchObject({
    value: {
      ingestion: {
        state: "retrying",
        attempts: 1,
        lastFailure: "rate-limited",
      },
    },
  });
  const body = f.queued[0]?.body;
  f.advance(5000);
  const retry = await f.commands.consume({ body }, context);
  expect(retry).toMatchObject({ retryOptions: { retryAfter: 15 } });
  f.advance(15000);
  expect(
    await f.commands.consume(
      { body, retryContext: { retryCount: 1 } },
      context,
    ),
  ).toMatchObject({ retryOptions: { retryAfter: 45 } });
  f.advance(45000);
  expect(
    await f.commands.consume(
      { body, retryContext: { retryCount: 2 } },
      context,
    ),
  ).toBeUndefined();
  expect(f.calls()).toBe(4);
  expect(await f.commands.status(read, context)).toMatchObject({
    value: {
      ingestion: { state: "exhausted", attempts: 4, nextAttemptAt: null },
    },
  });
  await f.commands.start(params, context);
  await f.commands.consume({ body, retryContext: { retryCount: 3 } }, context);
  expect(f.calls()).toBe(4);
});

it.each([
  [{ kind: "authorization" }, "failed", "authorization"],
  [{ kind: "validation" }, "failed", "validation"],
  [
    { kind: "rate-limited", retryAfter: "901" },
    "retry-delay-unsupported",
    "rate-limited",
  ],
  [
    { kind: "rate-limited", retryAfter: "Fri, 20 Nov 2026 14:16:00 GMT" },
    "retry-delay-unsupported",
    "rate-limited",
  ],
] as const)(
  "stops automatic work safely for %j",
  async (failure, state, lastFailure) => {
    const f = fixture(failure);
    await f.commands.start(params, context);
    expect(f.queued).toHaveLength(0);
    expect(await f.commands.status(read, context)).toMatchObject({
      value: {
        ingestion: { state, lastFailure, attempts: 1, nextAttemptAt: null },
      },
    });
    await f.commands.start(params, context);
    expect(
      await f.commands.consume(
        { body: { ...read, stage: "ingestion", sequence: 1 } },
        context,
      ),
    ).toBeUndefined();
    expect(f.calls()).toBe(1);
  },
);
it("does not perform an external call on an early or cross-installation retry", async () => {
  const f = fixture();
  await f.commands.start(params, context);
  expect(
    await f.commands.consume({ body: f.queued[0]?.body }, context),
  ).toMatchObject({ retryOptions: { retryAfter: 5 } });
  await f.commands.consume(
    { body: f.queued[0]?.body },
    {
      ...context,
      installation: {
        ...context.installation,
        cloudId: "00000000-0000-4000-8000-000000000002",
      },
    },
  );
  expect(f.calls()).toBe(1);
});
it("honors a supported provider delay without clamping to the nominal backoff", async () => {
  const f = fixture({ kind: "rate-limited", retryAfter: "900" });
  await f.commands.start(params, context);
  expect(f.queued[0]?.delay).toBe(900);
  f.advance(899000);
  expect(
    await f.commands.consume({ body: f.queued[0]?.body }, context),
  ).toMatchObject({ retryOptions: { retryAfter: 1 } });
  expect(f.calls()).toBe(1);
});

it("records lost sharing authority as permanent without attempting external work", async () => {
  const f = fixture();
  await f.commands.start(params, context);
  f.advance(5000);
  f.deny();
  expect(
    await f.commands.consume({ body: f.queued[0]?.body }, context),
  ).toBeUndefined();
  expect(f.calls()).toBe(1);
  expect(await f.commands.status(read, context)).toMatchObject({
    value: {
      ingestion: {
        state: "failed",
        lastFailure: "authorization",
        nextAttemptAt: null,
      },
    },
  });
});

// A Destination holding sequence 1 published, sequence 2 awaiting ingestion,
// and the sequence-1 notification waiting out a 5 second retry delay.
function destinationFixture(mode: "peer" | "loopback") {
  const connection = mode === "peer" ? "peer-connection" : params.connection;
  const binding = { connection, cloudId };
  const key = exchangeDocumentKey("destination", binding, document);
  const now = Date.parse("2026-11-20T14:00:00.000Z");
  const effects: string[] = [];
  const queued: unknown[] = [];
  let record: RetainedDocument = {
    document,
    workdown,
    updateSequenceNumber: 2,
    publishedSequence: 1,
    notificationPending: true,
    ingestion: stageStatus("pending", 2, 1, 0),
    notification: stageStatus(
      "retrying",
      1,
      null,
      1,
      "rate-limited",
      new Date(now + 5000).toISOString(),
    ),
  };
  let clock = now;
  const commands = createExchangeCommands({
    store: {
      readProgress: async (id) => (id === key ? progressOf(record) : undefined),
      read: async (id) => (id === key ? structuredClone(record) : undefined),
      compareAndSet: async (id, previous, value) => {
        if (id !== key || previous !== record.updateSequenceNumber)
          return false;
        record = structuredClone(withWorkdown(value, record));
        return true;
      },
    },
    environment: () => "DEVELOPMENT",
    generate: async () => ok(workdown),
    isProjectAdmin: async () => true,
    incomingRevision: async () => "active-revision",
    now: () => clock,
    schedule: async (body, delay) => {
      queued.push({ body, delay });
    },
    ingest: async (item) => {
      effects.push(`ingestion:${item.updateSequenceNumber}`);
      return ok(undefined);
    },
    notify: async ({ params }) => {
      effects.push(`notification:${params.updateSequenceNumber}`);
      return ok("delivered");
    },
  });
  return {
    effects,
    queued,
    record: () => record,
    advance: (ms: number) => {
      clock += ms;
    },
    run: (stage: "ingestion" | "notification", sequence: number) => {
      const event = { body: { connection, document, sequence, stage } };
      return mode === "peer"
        ? commands.consumePeerPublication(event, cloudId)
        : commands.consume(event, context);
    },
    connection,
  };
}

describe.each(["peer", "loopback"] as const)(
  "%s Destination retries",
  (mode) => {
    it("ignores an ingestion retry for an already published sequence", async () => {
      const f = destinationFixture(mode);
      expect(await f.run("ingestion", 1)).toBeUndefined();
      expect(f.effects).toEqual([]);
      expect(f.record().publishedSequence).toBe(1);
    });

    it("defers an early notification retry by its remaining delay", async () => {
      const f = destinationFixture(mode);
      expect(await f.run("notification", 1)).toMatchObject({
        retryOptions: {
          retryAfter: 5,
          retryReason: InvocationErrorCode.FUNCTION_UPSTREAM_RATE_LIMITED,
          retryData: { stageState: "retrying" },
        },
      });
      expect(f.effects).toEqual([]);
    });

    it("holds newer ingestion until the older notification finishes", async () => {
      const f = destinationFixture(mode);
      expect(await f.run("ingestion", 2)).toBeUndefined();
      expect(f.effects).toEqual([]);
      expect(f.record().publishedSequence).toBe(1);
    });

    it("finishes the older notification first, then ingests and notifies the newer sequence", async () => {
      const f = destinationFixture(mode);
      f.advance(5000);
      expect(await f.run("notification", 1)).toBeUndefined();
      expect(f.effects).toEqual(["notification:1"]);
      expect(f.queued).toEqual([
        {
          body: {
            connection: f.connection,
            document,
            sequence: 2,
            stage: "ingestion",
          },
          delay: 0,
        },
      ]);
      expect(await f.run("ingestion", 2)).toBeUndefined();
      expect(f.effects).toEqual([
        "notification:1",
        "ingestion:2",
        "notification:2",
      ]);
      expect(f.record().publishedSequence).toBe(2);
      expect(f.record().notificationPending).toBe(false);
    });
  },
);

const deliveryEvent = { body: { ...read, stage: "delivery", sequence: 2 } };
const deliveryTime = Date.parse("2026-11-20T14:00:00.000Z");

function deliveryFixture({
  authorized = true,
  state = "retrying",
  supersede = false,
}: {
  authorized?: boolean;
  state?: "retrying" | "succeeded";
  supersede?: boolean;
} = {}) {
  const storageKey = exchangeDocumentKey(
    "source",
    { cloudId, ...read },
    document,
  );
  let record: RetainedDocument = {
    document,
    workdown,
    updateSequenceNumber: 2,
    delivery: stageStatus(
      state,
      2,
      1,
      1,
      "rate-limited",
      new Date(deliveryTime + 5000).toISOString(),
    ),
  };
  const reads: string[] = [];
  const writes: RetainedDocument[] = [];
  let sends = 0;
  const commands = createExchangeCommands({
    store: {
      readProgress: async () => undefined,
      async read(key) {
        reads.push(key);
        return key === storageKey ? structuredClone(record) : undefined;
      },
      async compareAndSet(key, previous, next) {
        if (key !== storageKey || previous !== record.updateSequenceNumber)
          return false;
        record = withWorkdown(next, record);
        writes.push(record);
        return true;
      },
    },
    environment: () => "DEVELOPMENT",
    generate: async () => ok(workdown),
    isProjectAdmin: async () => authorized,
    now: () => now,
    random: () => 0.5,
    deliver: async () => {
      sends++;
      if (supersede)
        record = {
          ...record,
          updateSequenceNumber: 3,
          delivery: stageStatus("pending", 3, 1, 0),
        };
      throw { status: 429 };
    },
  });
  let now = deliveryTime;
  return {
    commands,
    reads,
    writes,
    sends: () => sends,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

it.each([
  null,
  "delivery",
  { ...deliveryEvent.body, stage: "unknown" },
  { ...deliveryEvent.body, sequence: 0 },
  { ...deliveryEvent.body, sequence: 1.5 },
  { ...deliveryEvent.body, connection: "unavailable" },
  {
    ...deliveryEvent.body,
    document: document.replace(cloudId, "00000000-0000-4000-8000-000000000002"),
  },
])(
  "ignores malformed or out-of-scope delivery event %j before storage",
  async (body) => {
    const f = deliveryFixture();
    expect(await f.commands.consume({ body }, context)).toBeUndefined();
    expect(f.reads).toEqual([]);
    expect(f.sends()).toBe(0);
  },
);

it("ignores stale and stopped delivery retries without overwriting status", async () => {
  const active = deliveryFixture();
  const stopped = deliveryFixture({ state: "succeeded" });
  expect(
    await active.commands.consume(
      { body: { ...deliveryEvent.body, sequence: 1 } },
      context,
    ),
  ).toBeUndefined();
  expect(
    await stopped.commands.consume(deliveryEvent, context),
  ).toBeUndefined();
  for (const f of [active, stopped]) {
    expect(f.writes).toEqual([]);
    expect(f.sends()).toBe(0);
  }
});

it("defers an early delivery retry without sending or writing", async () => {
  const f = deliveryFixture();
  expect(await f.commands.consume(deliveryEvent, context)).toMatchObject({
    retryOptions: {
      retryAfter: 5,
      retryReason: InvocationErrorCode.FUNCTION_UPSTREAM_RATE_LIMITED,
    },
  });
  expect(f.sends()).toBe(0);
  expect(f.writes).toEqual([]);
});

it("records lost delivery authority even if the retry is early", async () => {
  const f = deliveryFixture({ authorized: false });
  expect(await f.commands.consume(deliveryEvent, context)).toBeUndefined();
  expect(f.sends()).toBe(0);
  expect(f.writes).toMatchObject([
    {
      delivery: {
        state: "failed",
        sequence: 2,
        lastSuccessfulSequence: 1,
        attempts: 1,
        lastFailure: "authorization",
        nextAttemptAt: null,
      },
    },
  ]);
});

it.each([false, true])(
  "retries due delivery only while the same sequence is current (superseded: %s)",
  async (supersede) => {
    const f = deliveryFixture({ supersede });
    f.advance(5000);
    const result = await f.commands.consume(deliveryEvent, context);
    expect(f.sends()).toBe(1);
    if (supersede) {
      expect(result).toBeUndefined();
      expect(f.writes).toEqual([]);
    } else {
      expect(result).toMatchObject({ retryOptions: { retryAfter: 15 } });
      expect(f.writes).toMatchObject([
        { delivery: { state: "retrying", sequence: 2, attempts: 2 } },
      ]);
    }
  },
);

it.each(["claim rejected", "claim superseded"] as const)(
  "does not ingest a peer publication when its %s",
  async (scenario) => {
    const connection = "peer-connection";
    const binding = { connection, cloudId };
    const storageKey = exchangeDocumentKey("destination", binding, document);
    let record: RetainedDocument = {
      document,
      workdown,
      updateSequenceNumber: 1,
      ingestion: stageStatus("pending", 1, null, 0),
    };
    const fences: unknown[] = [];
    const ingested: unknown[] = [];
    const commands = createExchangeCommands({
      store: {
        readProgress: async (key) =>
          key === storageKey ? progressOf(record) : undefined,
        read: async (key) =>
          key === storageKey ? structuredClone(record) : undefined,
        async compareAndSet(key, previous, next, _publication, peer) {
          expect(key).toBe(storageKey);
          expect(previous).toBe(record.updateSequenceNumber);
          expect(next.ingestion?.state).toBe("running");
          fences.push(peer);
          if (scenario === "claim rejected") return false;
          record = {
            ...withWorkdown(next, record),
            updateSequenceNumber: 2,
            ingestion: stageStatus("pending", 2, null, 0),
          };
          return true;
        },
      },
      environment: () => "PRODUCTION",
      generate: async () => ok(workdown),
      isProjectAdmin: async () => true,
      incomingRevision: async () => "revision",
      ingest: async (value) => {
        ingested.push(value);
        return ok(undefined);
      },
    });
    expect(
      await commands.consumePeerPublication(
        { body: { ...binding, document, sequence: 1, stage: "ingestion" } },
        cloudId,
      ),
    ).toBeUndefined();
    expect(fences).toEqual([{ fence: { connection, revision: "revision" } }]);
    expect(ingested).toEqual([]);
    expect(record.publishedSequence).toBeUndefined();
  },
);

it.each([
  ["current", false],
  ["current", true],
  ["replaced", false],
  ["replaced", true],
] as const)(
  "checks a %s peer revision after destination work (write threw: %s)",
  async (revisionState, throws) => {
    const connection = "peer-connection";
    const storageKey = exchangeDocumentKey(
      "destination",
      { connection, cloudId },
      document,
    );
    let revision = "original";
    let record: RetainedDocument = {
      document,
      workdown,
      updateSequenceNumber: 1,
      ingestion: stageStatus("pending", 1, null, 0),
    };
    let reads = 0;
    const failure = new Error("local storage simulation");
    const commands = createExchangeCommands({
      store: {
        async readProgress(key) {
          expect(key).toBe(storageKey);
          reads++;
          return progressOf(record);
        },
        async read(key) {
          expect(key).toBe(storageKey);
          reads++;
          return structuredClone(record);
        },
        async compareAndSet(_key, _previous, next) {
          if (next.ingestion?.state === "retrying" && throws) throw failure;
          record = withWorkdown(next, record);
          return true;
        },
      },
      environment: () => "PRODUCTION",
      generate: async () => ok(workdown),
      isProjectAdmin: async () => true,
      incomingRevision: async () => revision,
      now: () => deliveryTime,
      random: () => 0.5,
      ingest: async () => {
        if (revisionState === "replaced") revision = "replacement";
        return err({ kind: "rate-limited" });
      },
    });
    const result = commands.consumePeerPublication(
      { body: { connection, document, sequence: 1, stage: "ingestion" } },
      cloudId,
    );
    if (revisionState === "replaced") {
      await expect(result).resolves.toBeUndefined();
    } else if (throws) {
      await expect(result).rejects.toBe(failure);
    } else {
      await expect(result).resolves.toMatchObject({
        retryOptions: { retryAfter: 5 },
      });
    }
    expect(reads).toBe(throws ? 2 : revisionState === "replaced" ? 3 : 4);
  },
);

it.each([
  ["loopback", "retrying"],
  ["peer", "retrying"],
  ["loopback", "pending"],
  ["peer", "pending"],
] as const)(
  "uses the existing clock sampling for an early %s destination retry in state %s",
  async (mode, state) => {
    const connection = mode === "peer" ? "peer-connection" : params.connection;
    const expectedKey = exchangeDocumentKey(
      "destination",
      { connection, cloudId },
      document,
    );
    let samples = 0;
    const commands = createExchangeCommands({
      store: {
        readProgress: async () => undefined,
        async read(key) {
          expect(key).toBe(expectedKey);
          return {
            document,
            workdown,
            updateSequenceNumber: 1,
            ingestion: stageStatus(
              state,
              1,
              null,
              1,
              "rate-limited",
              new Date(deliveryTime + 5000).toISOString(),
            ),
          };
        },
        async compareAndSet() {
          throw new Error("Unexpected write");
        },
      },
      environment: () => "DEVELOPMENT",
      generate: async () => ok(workdown),
      isProjectAdmin: async () => true,
      incomingRevision: async () => "original",
      now: () => deliveryTime + 1000 * samples++,
      ingest: async () => {
        throw new Error("Unexpected ingestion");
      },
    });
    const event = {
      body: { connection, document, sequence: 1, stage: "ingestion" },
    };
    const result = await (mode === "peer"
      ? commands.consumePeerPublication(event, cloudId)
      : commands.consume(event, context));
    if (state === "pending") expect(result).toBeUndefined();
    else
      expect(result).toMatchObject({
        retryOptions: { retryAfter: mode === "peer" ? 4 : 5 },
      });
    expect(samples).toBe(mode === "peer" ? 2 : 1);
  },
);
