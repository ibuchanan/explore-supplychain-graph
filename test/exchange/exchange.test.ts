import { readFileSync } from "node:fs";
import { err, ok } from "@forge-ahead/errors";
import { createWebDispatcher } from "@forge-ahead/rpc";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  createExchangeCommands,
  createLoopbackReceiver,
  exchangeDocumentKey,
  type ExchangeStore,
  type RetainedDocument,
} from "../../src/exchange";
import { options } from "../../src/rpc";

const workdown = readFileSync(
  new URL(
    "../fixtures/workdown-export/epic-empty-description.workdown",
    import.meta.url,
  ),
  "utf8",
);
const document =
  "ari:cloud:jira:00000000-0000-4000-8000-000000000001:issue/10042";
function memory(): ExchangeStore {
  const records = new Map<string, RetainedDocument>();
  return {
    async read(key) {
      return records.get(key);
    },
    async compareAndSet(key, previous, value, publication) {
      const current = records.get(key);
      if ((current?.updateSequenceNumber ?? 0) !== previous) return false;
      if (
        publication &&
        (current?.publishedSequence !== publication.sequence ||
          current?.notificationPending !== publication.pending)
      )
        return false;
      records.set(key, structuredClone(value));
      return true;
    },
  };
}
const params = {
  connection: "development-loopback",
  profile: "jira-epic" as const,
  issue: "DEMO-42",
};
const context = {
  installation: {
    cloudId: "00000000-0000-4000-8000-000000000001",
    apiBase:
      "https://api.atlassian.com/ex/jira/00000000-0000-4000-8000-000000000001",
  },
  principal: { accountId: "source-admin", authorization: "Basic fake" },
};
const read = { connection: params.connection, document };
const defaults = () => ({
  store: memory(),
  environment: () => "DEVELOPMENT",
  generate: async () => ok<string, string>(workdown),
  isProjectAdmin: async () => true,
  now: () => 0,
  random: () => 0.5,
});

describe("Exchange business Commands", () => {
  it("reads source delivery progress only after current Subject authorization", async () => {
    let authorized = true;
    const business = createExchangeCommands({
      ...defaults(),
      isProjectAdmin: async () => authorized,
    });
    await business.start(params, context);
    expect(await business.sourceStatus(read, context)).toMatchObject({
      value: {
        ...read,
        preparedSequence: 1,
        delivery: {
          state: "succeeded",
          sequence: 1,
          lastSuccessfulSequence: 1,
          attempts: 1,
        },
      },
    });
    authorized = false;
    expect(await business.sourceStatus(read, context)).toEqual({
      error: "forbidden",
    });
  });
  it("does not disclose when principal retention fails", async () => {
    let deliveries = 0;
    const commands = createExchangeCommands({
      ...defaults(),
      remember: async () => {
        throw new Error("private storage detail");
      },
      deliver: async () => {
        deliveries++;
        return ok(1);
      },
    });
    expect(await commands.start(params, context)).toEqual({
      error: "storage-unavailable",
    });
    expect(deliveries).toBe(0);
  });
  it("retains the authorized sharing principal without retaining the API token", async () => {
    const registrations: unknown[] = [];
    const commands = createExchangeCommands({
      ...defaults(),
      remember: async (registration) => {
        registrations.push(registration);
      },
    });
    await commands.start(params, context);
    await commands.start(params, {
      ...context,
      principal: {
        accountId: "source-admin",
        authorization: async () => Response.json({}),
      },
    });
    expect(registrations).toEqual([
      {
        cloudId: context.installation.cloudId,
        connection: params.connection,
        document,
        accountId: "source-admin",
      },
    ]);
  });
  it("reports acknowledgment storage failure without exposing errors or losing retained content", async () => {
    const store = memory();
    const outcomes: unknown[] = [];
    const commands = createExchangeCommands({
      ...defaults(),
      store: {
        ...store,
        compareAndSet: async (key, previous, value, publication) => {
          if (value.publishedSequence)
            throw new Error("private-storage-diagnostic");
          return store.compareAndSet(key, previous, value, publication);
        },
      },
      ingest: async () => ok(undefined),
      reportPublication: (stage, outcome) => {
        outcomes.push({ stage, outcome });
      },
    });
    expect(await commands.start(params, context)).toHaveProperty("value");
    expect(await commands.status(read, context)).toMatchObject({
      value: { retainedSequence: 1, publishedSequence: null },
    });
    expect(outcomes).toEqual([
      { stage: "acknowledgment-storage", outcome: "exception" },
    ]);
    expect(await commands.get(read, context)).toMatchObject({
      value: { workdown },
    });
  });
  it("publishes only acknowledged ingestion and dispatches an identity-only JSON-RPC notification once", async () => {
    const notifications: unknown[] = [];
    const commands = createExchangeCommands({
      ...defaults(),
      ingest: async () => ok(undefined),
      notify: async (notification) => {
        notifications.push(notification);
        return ok("delivered" as const);
      },
    });
    await commands.start(params, context);
    expect(await commands.status(read, context)).toMatchObject({
      value: {
        ...read,
        loopback: true,
        retainedSequence: 1,
        publishedSequence: 1,
      },
    });
    await commands.start(params, context);
    expect(notifications).toEqual([
      {
        jsonrpc: "2.0",
        method: "publication.published",
        params: { ...read, loopback: true, updateSequenceNumber: 1 },
      },
    ]);
    expect(await commands.get(read, context)).toEqual({
      value: { ...read, loopback: true, updateSequenceNumber: 1, workdown },
    });
  });
  it("reports publication summary only after durable destination stage status persistence", async () => {
    const summaries: unknown[] = [];
    const commands = createExchangeCommands({
      ...defaults(),
      ingest: async () => ok(undefined),
      notificationEnabled: false,
      reportPublicationSummary: (stage, outcome) =>
        summaries.push({ stage, outcome }),
    });

    await expect(commands.start(params, context)).resolves.toMatchObject({
      value: { document, updateSequenceNumber: 1 },
    });
    await expect(commands.start(params, context)).resolves.toMatchObject({
      value: { document, updateSequenceNumber: 1 },
    });

    expect(await commands.status(read, context)).toMatchObject({
      value: {
        notification: { state: "disabled", sequence: null, attempts: 0 },
      },
    });
    expect(summaries).toEqual([{ stage: "ingestion", outcome: "succeeded" }]);
  });
  it.each(["conflict", "exception"] as const)(
    "preserves the published sequence when disabling notification encounters a storage %s",
    async (failure) => {
      const store = memory();
      const schedule = vi.fn(async () => {});
      const reportPublication = vi.fn();
      const reportPublicationSummary = vi.fn();
      const commands = createExchangeCommands({
        ...defaults(),
        store: {
          ...store,
          async compareAndSet(...args) {
            if (args[2].notification?.state === "disabled") {
              if (failure === "exception")
                throw { status: 429, retryAfter: "20" };
              return false;
            }
            return store.compareAndSet(...args);
          },
        },
        ingest: async () => ok(undefined),
        notify: async () => ok("disabled"),
        schedule,
        reportPublication,
        reportPublicationSummary,
      });
      expect(await commands.start(params, context)).toHaveProperty("value");
      const status = await commands.status(read, context);
      expect(status).toMatchObject({
        value: { publishedSequence: 1, ingestion: { state: "succeeded" } },
      });
      expect(reportPublication).not.toHaveBeenCalled();
      if (failure === "conflict") {
        expect(status).toMatchObject({
          value: { notification: { state: "unknown" } },
        });
        expect(reportPublicationSummary.mock.calls).toEqual([
          ["ingestion", "succeeded"],
        ]);
        expect(schedule).not.toHaveBeenCalled();
      } else {
        expect(status).toMatchObject({
          value: {
            notification: { state: "retrying", lastFailure: "rate-limited" },
          },
        });
        expect(reportPublicationSummary.mock.calls).toEqual([
          ["ingestion", "succeeded"],
          ["notification", "failed"],
        ]);
        expect(schedule).toHaveBeenCalledWith(
          { ...read, stage: "notification", sequence: 1 },
          20,
        );
      }
    },
  );
  it.each([
    [403, "failed", "authorization"],
    [503, "retrying", "unavailable"],
  ] as const)(
    "classifies thrown notification status %s without undoing ingestion",
    async (status, state, lastFailure) => {
      const schedule = vi.fn(async () => {});
      const commands = createExchangeCommands({
        ...defaults(),
        ingest: async () => ok(undefined),
        notify: async () => {
          throw { status };
        },
        schedule,
      });
      expect(await commands.start(params, context)).toHaveProperty("value");
      expect(await commands.status(read, context)).toMatchObject({
        value: {
          publishedSequence: 1,
          notification: { state, lastFailure, attempts: 1 },
        },
      });
      expect(schedule).toHaveBeenCalledTimes(state === "retrying" ? 1 : 0);
    },
  );
  it("does not publish a superseded acknowledgment or regress the latest retained sequence", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = () => {};
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let bytes = workdown;
    const notifications: unknown[] = [];
    const commands = createExchangeCommands({
      ...defaults(),
      generate: async () => ok(bytes),
      ingest: async (record) => {
        if (record.updateSequenceNumber === 1) {
          entered();
          await gate;
        }
        return ok(undefined);
      },
      notify: async (event) => {
        notifications.push(event);
        return ok("delivered" as const);
      },
    });
    const first = commands.start(params, context);
    await started;
    bytes = workdown.replace("No description provided.", "Newer description.");
    await commands.start(params, context);
    release();
    await first;
    expect(await commands.status(read, context)).toMatchObject({
      value: { retainedSequence: 2, publishedSequence: 2 },
    });
    expect(notifications).toEqual([
      {
        jsonrpc: "2.0",
        method: "publication.published",
        params: { ...read, loopback: true, updateSequenceNumber: 2 },
      },
    ]);
  });
  it("retains a rejected newer update without inventing a Publication and retries pending notification independently", async () => {
    let bytes = workdown;
    let acknowledged = true;
    let clock = 0;
    let notifyFails = true;
    let ingestions = 0;
    const delivered: number[] = [];
    const commands = createExchangeCommands({
      ...defaults(),
      generate: async () => ok(bytes),
      now: () => clock,
      ingest: async () => {
        ingestions++;
        return acknowledged ? ok(undefined) : err({ kind: "unknown" as const });
      },
      notify: async (event) => {
        if (notifyFails) return err({ kind: "unknown" as const });
        delivered.push(event.params.updateSequenceNumber);
        return ok("delivered" as const);
      },
    });
    await commands.start(params, context);
    expect(await commands.status(read, context)).toMatchObject({
      value: { retainedSequence: 1, publishedSequence: 1 },
    });
    notifyFails = false;
    await commands.start(params, context);
    expect(ingestions).toBe(1);
    await commands.consume(
      { body: { ...read, stage: "notification", sequence: 1 } },
      context,
    );
    expect(delivered).toEqual([]);
    acknowledged = false;
    bytes = workdown.replace("No description provided.", "Not yet ingested.");
    await commands.start(params, context);
    expect(await commands.status(read, context)).toMatchObject({
      value: { retainedSequence: 2, publishedSequence: 1 },
    });
    expect(await commands.get(read, context)).toMatchObject({
      value: { workdown: bytes },
    });
    expect(delivered).toEqual([]);
    acknowledged = true;
    clock = 60000;
    await commands.consume(
      { body: { ...read, stage: "notification", sequence: 1 } },
      context,
    );
    await commands.consume(
      { body: { ...read, stage: "ingestion", sequence: 2 } },
      context,
    );
    await Promise.all([
      commands.start(params, context),
      commands.start(params, context),
    ]);
    expect(await commands.status(read, context)).toMatchObject({
      value: { retainedSequence: 2, publishedSequence: 2 },
    });
    expect(delivered).toEqual([1, 2]);
  });
  it("does not discard a failed Publication notification when newer content is retained", async () => {
    let fail = true;
    let clock = 0;
    let bytes = workdown;
    const sequences: number[] = [];
    const commands = createExchangeCommands({
      ...defaults(),
      generate: async () => ok(bytes),
      now: () => clock,
      ingest: async () => ok(undefined),
      notify: async (event) => {
        if (fail) throw new Error("offline");
        sequences.push(event.params.updateSequenceNumber);
        return ok("delivered" as const);
      },
    });
    await commands.start(params, context);
    bytes = workdown.replace("No description provided.", "New content.");
    await commands.start(params, context);
    fail = false;
    clock = 60000;
    await commands.consume(
      { body: { ...read, stage: "notification", sequence: 1 } },
      context,
    );
    await commands.consume(
      { body: { ...read, stage: "ingestion", sequence: 2 } },
      context,
    );
    expect(sequences).toEqual([1, 2]);
  });
  it("keeps status destination-authenticated, installation-scoped, and fails closed on storage errors", async () => {
    const commands = createExchangeCommands(defaults());
    expect(await commands.status(read, context)).toMatchObject({
      error: "document-unavailable",
    });
    expect(
      await commands.status(read, {
        ...context,
        principal: { accountId: "", authorization: "" },
      }),
    ).toEqual({ error: "forbidden" });
    expect(
      await commands.status({ ...read, connection: "revoked" }, context),
    ).toEqual({ error: "connection-unavailable" });
    await commands.start(params, context);
    expect(
      await commands.status(read, {
        ...context,
        installation: {
          ...context.installation,
          cloudId: "00000000-0000-4000-8000-000000000002",
        },
      }),
    ).toEqual({ error: "document-unavailable" });
    const failed = createExchangeCommands({
      ...defaults(),
      store: {
        ...memory(),
        read: async () => {
          throw new Error("private diagnostics");
        },
      },
    });
    expect(await failed.status(read, context)).toEqual({
      error: "storage-unavailable",
    });
  });
  it("reports accepted content as unpublished until TWG acknowledges it", async () => {
    const commands = createExchangeCommands(defaults());
    await commands.start(params, context);
    expect(await commands.status(read, context)).toMatchObject({
      value: {
        ...read,
        loopback: true,
        retainedSequence: 1,
        publishedSequence: null,
      },
    });
  });
  it("serves both Commands through validated dispatcher inputs and outputs", async () => {
    const business = createExchangeCommands(defaults());
    const dispatch = createWebDispatcher({
      ...options,
      handlers: {
        ...options.handlers,
        "exchange.start": business.start,
        "document.get": business.get,
        "publication.status": business.status,
      },
    }).dispatch;
    expect(
      await dispatch(
        { jsonrpc: "2.0", id: 1, method: "exchange.start", params },
        context,
      ),
    ).toMatchObject({ result: { document, updateSequenceNumber: 1 } });
    expect(
      await dispatch(
        { jsonrpc: "2.0", id: 2, method: "document.get", params: read },
        context,
      ),
    ).toMatchObject({
      result: { document, workdown, updateSequenceNumber: 1 },
    });
    expect(
      await dispatch(
        { jsonrpc: "2.0", id: 3, method: "publication.status", params: read },
        context,
      ),
    ).toMatchObject({
      result: {
        ...read,
        loopback: true,
        retainedSequence: 1,
        publishedSequence: null,
      },
    });
    expect(
      await dispatch(
        {
          jsonrpc: "2.0",
          id: 3,
          method: "exchange.start",
          params: { ...params, endpoint: "https://attacker.invalid" },
        },
        context,
      ),
    ).toMatchObject({ error: { code: -32602 } });
  });
  it("keeps two peer roles isolated and rejects stale and conflicting duplicate deliveries", async () => {
    const destination = memory();
    const receive = createLoopbackReceiver(destination, () => "DEVELOPMENT");
    const binding = {
      cloudId: context.installation.cloudId,
      connection: params.connection,
    };
    const newer = workdown.replace(
      "No description provided.",
      "Newer retained description.",
    );
    expect(
      await receive(
        { document, workdown: newer, updateSequenceNumber: 2 },
        binding,
      ),
    ).toEqual({ value: 2 });
    expect(
      await receive({ document, workdown, updateSequenceNumber: 1 }, binding),
    ).toEqual({ value: 2 });
    expect(
      await receive({ document, workdown, updateSequenceNumber: 2 }, binding),
    ).toEqual({ error: "invalid-params" });
    const reader = createExchangeCommands({
      ...defaults(),
      store: destination,
    });
    expect(await reader.get(read, context)).toMatchObject({
      value: { workdown: newer, updateSequenceNumber: 2 },
    });
    const source = createExchangeCommands({ ...defaults(), deliver: receive });
    expect(await source.start(params, context)).toMatchObject({
      value: { updateSequenceNumber: 2 },
    });
  });
  describe("loopback receipts", () => {
    const binding = {
      cloudId: context.installation.cloudId,
      connection: params.connection,
    };
    const candidate = { document, workdown, updateSequenceNumber: 2 };

    it.each([
      ["PRODUCTION", binding, candidate, "connection-unavailable"],
      [
        "DEVELOPMENT",
        { ...binding, cloudId: "00000000-0000-4000-8000-000000000002" },
        candidate,
        "invalid-params",
      ],
      [
        "DEVELOPMENT",
        binding,
        { ...candidate, updateSequenceNumber: 0 },
        "invalid-params",
      ],
    ] as const)(
      "rejects ineligible receipts without touching storage (%s, case %#)",
      async (env, scope, record, error) => {
        const read = vi.fn(async () => undefined);
        const compareAndSet = vi.fn(async () => false);
        const receive = createLoopbackReceiver(
          { read, compareAndSet },
          () => env,
        );
        expect(await receive(record, scope)).toEqual({ error });
        expect(read).not.toHaveBeenCalled();
        expect(compareAndSet).not.toHaveBeenCalled();
      },
    );

    it("republishes a matching retained receipt but not a stale or conflicting one", async () => {
      const destination = memory();
      const storageKey = exchangeDocumentKey("destination", binding, document);
      await destination.compareAndSet(storageKey, 0, candidate);
      const ingest = vi.fn(async () => ok(undefined));
      const receive = createLoopbackReceiver(destination, () => "DEVELOPMENT", {
        ingest,
      });
      expect(
        await receive({ ...candidate, updateSequenceNumber: 1 }, binding),
      ).toEqual({ value: 2 });
      expect(
        await receive(
          {
            ...candidate,
            workdown: workdown.replace(
              "No description provided.",
              "Conflicting bytes.",
            ),
          },
          binding,
        ),
      ).toEqual({ error: "invalid-params" });
      expect(ingest).not.toHaveBeenCalled();
      expect(await receive(candidate, binding)).toEqual({ value: 2 });
      expect(ingest).toHaveBeenCalledOnce();
      expect(await destination.read(storageKey)).toMatchObject({
        publishedSequence: 2,
      });
    });

    it("publishes a newer durable record after winning a write but acknowledges the submitted sequence", async () => {
      const destination = memory();
      const newer = { ...candidate, updateSequenceNumber: 3 };
      const ingested: number[] = [];
      const receive = createLoopbackReceiver(
        {
          ...destination,
          async compareAndSet(...args) {
            if (!(await destination.compareAndSet(...args))) return false;
            if (args[1] === 0)
              await destination.compareAndSet(args[0], 2, newer);
            return true;
          },
        },
        () => "DEVELOPMENT",
        {
          ingest: async (record) => {
            ingested.push(record.updateSequenceNumber);
            return ok(undefined);
          },
        },
      );
      expect(await receive(candidate, binding)).toEqual({ value: 2 });
      expect(ingested).toEqual([3]);
    });

    it("rechecks the destination after contention and acknowledges the newer winner without publishing", async () => {
      const destination = memory();
      const compareAndSet = vi.fn<ExchangeStore["compareAndSet"]>(
        async (key) => {
          await destination.compareAndSet(key, 0, {
            ...candidate,
            updateSequenceNumber: 3,
          });
          return false;
        },
      );
      const ingest = vi.fn(async () => ok(undefined));
      const receive = createLoopbackReceiver(
        { ...destination, compareAndSet },
        () => "DEVELOPMENT",
        { ingest },
      );
      expect(await receive(candidate, binding)).toEqual({ value: 3 });
      expect(compareAndSet).toHaveBeenCalledOnce();
      expect(ingest).not.toHaveBeenCalled();
    });

    it("bounds contention without publishing an unretained candidate", async () => {
      const compareAndSet = vi.fn(async () => false);
      const ingest = vi.fn(async () => ok(undefined));
      const receive = createLoopbackReceiver(
        { ...memory(), compareAndSet },
        () => "DEVELOPMENT",
        { ingest },
      );
      expect(await receive(candidate, binding)).toEqual({
        error: "delivery-unconfirmed",
      });
      expect(compareAndSet).toHaveBeenCalledTimes(3);
      expect(ingest).not.toHaveBeenCalled();
    });
  });
  describe("source delivery outcomes", () => {
    it.each([
      [
        err("connection-unavailable"),
        "connection-unavailable",
        "failed",
        "authorization",
      ],
      [err("invalid-params"), "delivery-unconfirmed", "failed", "validation"],
      [err("delivery-expired"), "delivery-unconfirmed", "failed", "validation"],
      [err("other"), "delivery-unconfirmed", "retrying", "unknown"],
      [ok(0), "delivery-unconfirmed", "retrying", "unknown"],
      [ok(1.5), "delivery-unconfirmed", "retrying", "unknown"],
      [
        ok(Number.MAX_SAFE_INTEGER + 1),
        "delivery-unconfirmed",
        "retrying",
        "unknown",
      ],
    ] as const)(
      "persists receipt %j and does not resend a blocked candidate",
      async (receipt, error, state, lastFailure) => {
        const deliver = vi.fn(async () => receipt);
        const schedule = vi.fn(async () => {});
        const commands = createExchangeCommands({
          ...defaults(),
          deliver,
          schedule,
        });
        expect(await commands.start(params, context)).toEqual({ error });
        expect(await commands.sourceStatus(read, context)).toMatchObject({
          value: {
            delivery: {
              state,
              lastFailure,
              attempts: 1,
              lastSuccessfulSequence: null,
            },
          },
        });
        expect(schedule).toHaveBeenCalledTimes(state === "retrying" ? 1 : 0);
        expect(await commands.start(params, context)).toEqual({
          error: "delivery-unconfirmed",
        });
        expect(deliver).toHaveBeenCalledTimes(1);
      },
    );

    it("does not schedule a retry when its status could not be persisted", async () => {
      const store = memory();
      const schedule = vi.fn(async () => {});
      const commands = createExchangeCommands({
        ...defaults(),
        store: {
          ...store,
          compareAndSet: (...args) =>
            args[2].delivery?.state === "retrying"
              ? Promise.resolve(false)
              : store.compareAndSet(...args),
        },
        deliver: async () => {
          throw { status: 429 };
        },
        schedule,
      });
      expect(await commands.start(params, context)).toEqual({
        error: "delivery-unconfirmed",
      });
      expect(await commands.sourceStatus(read, context)).toMatchObject({
        value: { delivery: { state: "pending", attempts: 0 } },
      });
      expect(schedule).not.toHaveBeenCalled();
    });

    it("persists a thrown provider retry delay and caps native retry attempts", async () => {
      let now = 0;
      const deliver = vi.fn(async () => {
        throw { status: 429, retryAfter: "20" };
      });
      const schedule = vi.fn(async () => {});
      const commands = createExchangeCommands({
        ...defaults(),
        deliver,
        schedule,
        now: () => now,
      });
      expect(await commands.start(params, context)).toEqual({
        error: "delivery-unconfirmed",
      });
      const body = { ...read, stage: "delivery", sequence: 1 };
      expect(schedule).toHaveBeenCalledWith(body, 20);
      now = 20_000;
      expect(
        await commands.consume(
          { body, retryContext: { retryCount: 3 } },
          context,
        ),
      ).toBeUndefined();
      expect(await commands.sourceStatus(read, context)).toMatchObject({
        value: {
          delivery: {
            state: "exhausted",
            lastFailure: "rate-limited",
            attempts: 4,
          },
        },
      });
      expect(schedule).toHaveBeenCalledTimes(1);
      expect(deliver).toHaveBeenCalledTimes(2);
    });

    it("reuses a persisted newer peer acknowledgment without resending", async () => {
      const connection = "peer-connection";
      const peerParams = { ...params, connection };
      const sendPeer = vi.fn(async () => ok(3));
      const commands = createExchangeCommands({
        ...defaults(),
        outgoingRevision: async () => "revision",
        sendPeer,
      });
      const expected = {
        value: {
          connection,
          document,
          loopback: false,
          updateSequenceNumber: 3,
        },
      };
      expect(await commands.start(peerParams, context)).toEqual(expected);
      expect(await commands.start(peerParams, context)).toEqual(expected);
      expect(sendPeer).toHaveBeenCalledTimes(1);
      expect(
        await commands.sourceStatus({ connection, document }, context),
      ).toMatchObject({
        value: {
          delivery: {
            state: "succeeded",
            sequence: 1,
            lastSuccessfulSequence: 1,
          },
        },
      });
    });

    it("preserves a peer authorization failure for a retained candidate", async () => {
      const sendPeer = vi.fn(async () => err("connection-unavailable"));
      const commands = createExchangeCommands({
        ...defaults(),
        outgoingRevision: async () => "revision",
        sendPeer,
      });
      const peerParams = { ...params, connection: "peer-connection" };
      for (let attempt = 0; attempt < 2; attempt++) {
        expect(await commands.start(peerParams, context)).toEqual({
          error: "connection-unavailable",
        });
      }
      expect(sendPeer).toHaveBeenCalledTimes(1);
    });

    it("does not send a peer candidate after its revision becomes unavailable", async () => {
      const outgoingRevision = vi
        .fn<() => Promise<string | undefined>>()
        .mockResolvedValueOnce("revision")
        .mockResolvedValueOnce("revision")
        .mockResolvedValue(undefined);
      const sendPeer = vi.fn(async () => ok(1));
      const commands = createExchangeCommands({
        ...defaults(),
        outgoingRevision,
        sendPeer,
      });
      expect(
        await commands.start(
          { ...params, connection: "peer-connection" },
          context,
        ),
      ).toEqual({ error: "connection-unavailable" });
      expect(sendPeer).not.toHaveBeenCalled();
    });
  });
  it("reuses a durable candidate after an uncertain delivery", async () => {
    const destination = memory();
    const receive = createLoopbackReceiver(destination, () => "DEVELOPMENT");
    let uncertain = true;
    const source = createExchangeCommands({
      ...defaults(),
      deliver: async (candidate, binding) => {
        const result = await receive(candidate, binding);
        if (uncertain) {
          uncertain = false;
          throw new Error("lost acknowledgment");
        }
        return result;
      },
    });
    expect(await source.start(params, context)).toEqual({
      error: "delivery-unconfirmed",
    });
    expect(await source.start(params, context)).toEqual({
      error: "delivery-unconfirmed",
    });
  });
  it("starts immediately and reads retained bytes as a destination reader without source access", async () => {
    const commands = createExchangeCommands(defaults());
    expect(await commands.start(params, context)).toEqual({
      value: { ...read, loopback: true, updateSequenceNumber: 1 },
    });
    expect(
      await commands.get(read, {
        ...context,
        principal: {
          accountId: "destination-reader",
          authorization: "Basic reader",
        },
      }),
    ).toEqual({
      value: { ...read, loopback: true, updateSequenceNumber: 1, workdown },
    });
  });
  describe("source candidate preparation", () => {
    it.each([undefined, "new-revision"])(
      "does not retain or send when the connection changes after generation (%j)",
      async (current) => {
        const outgoingRevision = vi
          .fn<() => Promise<string | undefined>>()
          .mockResolvedValueOnce("original-revision")
          .mockResolvedValue(current);
        const generate = vi.fn(defaults().generate);
        const remember = vi.fn(async () => {});
        const compareAndSet = vi.fn(async () => true);
        const sendPeer = vi.fn(async () => ok(1));
        const commands = createExchangeCommands({
          ...defaults(),
          outgoingRevision,
          generate,
          remember,
          sendPeer,
          store: { ...memory(), compareAndSet },
        });
        expect(
          await commands.start(
            { ...params, connection: "peer-connection" },
            context,
          ),
        ).toEqual({ error: "connection-unavailable" });
        expect(generate).toHaveBeenCalledOnce();
        expect(remember).not.toHaveBeenCalled();
        expect(compareAndSet).not.toHaveBeenCalled();
        expect(sendPeer).not.toHaveBeenCalled();
      },
    );

    it.each([
      [
        "corrupt retained bytes",
        { document, workdown: "invalid", updateSequenceNumber: 1 },
        "internal-error",
      ],
      [
        "exhausted sequence",
        {
          document,
          workdown: workdown.replace(
            "No description provided.",
            "Older content.",
          ),
          updateSequenceNumber: Number.MAX_SAFE_INTEGER,
        },
        "storage-unavailable",
      ],
    ] as const)("does not overwrite %s", async (_label, record, error) => {
      const compareAndSet = vi.fn(async () => true);
      const deliver = vi.fn(async () => ok(1));
      const commands = createExchangeCommands({
        ...defaults(),
        deliver,
        store: { read: async () => record, compareAndSet },
      });
      expect(await commands.start(params, context)).toEqual({ error });
      expect(compareAndSet).not.toHaveBeenCalled();
      expect(deliver).not.toHaveBeenCalled();
    });

    it("bounds candidate write contention without sending an unretained candidate", async () => {
      const compareAndSet = vi.fn(async () => false);
      const deliver = vi.fn(async () => ok(1));
      const commands = createExchangeCommands({
        ...defaults(),
        deliver,
        store: { ...memory(), compareAndSet },
      });
      expect(await commands.start(params, context)).toEqual({
        error: "delivery-unconfirmed",
      });
      expect(compareAndSet).toHaveBeenCalledTimes(3);
      expect(deliver).not.toHaveBeenCalled();
    });

    it("sends the newer durable candidate when it supersedes preparation", async () => {
      const newer = {
        document,
        updateSequenceNumber: 2,
        workdown: workdown.replace(
          "No description provided.",
          "Concurrent content.",
        ),
      };
      const store = memory();
      const deliver = vi.fn(async (record: RetainedDocument) =>
        ok(record.updateSequenceNumber),
      );
      const commands = createExchangeCommands({
        ...defaults(),
        deliver,
        store: {
          ...store,
          async compareAndSet(...args) {
            if (!(await store.compareAndSet(...args))) return false;
            if (args[1] === 0) await store.compareAndSet(args[0], 1, newer);
            return true;
          },
        },
      });
      expect(await commands.start(params, context)).toMatchObject({
        value: { updateSequenceNumber: 2 },
      });
      expect(deliver).toHaveBeenCalledOnce();
      expect(deliver).toHaveBeenCalledWith(newer, {
        cloudId: context.installation.cloudId,
        connection: params.connection,
      });
    });

    it("does not rewrite an unchanged durable candidate", async () => {
      const retained = { document, updateSequenceNumber: 2, workdown };
      const store = memory();
      const compareAndSet = vi.fn(store.compareAndSet);
      const storageKey = exchangeDocumentKey(
        "source",
        {
          cloudId: context.installation.cloudId,
          connection: params.connection,
        },
        document,
      );
      await store.compareAndSet(storageKey, 0, retained);
      const commands = createExchangeCommands({
        ...defaults(),
        store: { ...store, compareAndSet },
        deliver: async () => ok(2),
      });
      expect(await commands.start(params, context)).toMatchObject({
        value: { updateSequenceNumber: 2 },
      });
      expect(compareAndSet).toHaveBeenCalledOnce();
      expect(compareAndSet.mock.calls[0]?.[2].delivery?.state).toBe(
        "succeeded",
      );
    });
  });
  it("matches the retained and published sequence model across starts and acknowledgments", async () => {
    const revision = fc.integer({ min: 0, max: 3 });
    const action = fc.oneof(
      revision.map((value) => ({ kind: "start" as const, value })),
      fc.constant({ kind: "current" as const }),
      fc
        .integer({ min: 1, max: 8 })
        .map((age) => ({ kind: "stale" as const, age })),
    );
    const renderRevision = (value: number) =>
      workdown.replace(
        "No description provided.",
        `Property revision ${value}.`,
      );
    await fc.assert(
      fc.asyncProperty(
        revision,
        fc.array(action, { minLength: 1, maxLength: 12 }),
        async (initial, actions) => {
          let bytes = renderRevision(initial);
          let clock = 0;
          let acceptIngestion = false;
          const ingested: number[] = [];
          const delivered: number[] = [];
          const commands = createExchangeCommands({
            ...defaults(),
            generate: async () => ok(bytes),
            now: () => clock,
            ingest: async (candidate) => {
              if (!acceptIngestion) return err({ kind: "unknown" as const });
              ingested.push(candidate.updateSequenceNumber);
              return ok(undefined);
            },
            notify: async (event) => {
              delivered.push(event.params.updateSequenceNumber);
              return ok("delivered" as const);
            },
          });
          const revisions: number[] = [];
          const published: number[] = [];
          for (const step of [
            { kind: "start" as const, value: initial },
            ...actions,
          ]) {
            if (step.kind === "start") {
              bytes = renderRevision(step.value);
              if (revisions.at(-1) !== step.value) revisions.push(step.value);
              expect(await commands.start(params, context)).toMatchObject({
                value: { updateSequenceNumber: revisions.length },
              });
            } else {
              const sequence =
                step.kind === "current"
                  ? revisions.length
                  : Math.max(1, revisions.length - step.age);
              if (step.kind === "stale" && revisions.length === 1) continue;
              clock += 60_000;
              acceptIngestion = true;
              await commands.consume(
                { body: { ...read, stage: "ingestion", sequence } },
                context,
              );
              acceptIngestion = false;
              if (step.kind === "current" && published.at(-1) !== sequence)
                published.push(sequence);
            }
            expect(await commands.status(read, context)).toMatchObject({
              value: {
                retainedSequence: revisions.length,
                publishedSequence: published.at(-1) ?? null,
              },
            });
            expect(await commands.get(read, context)).toMatchObject({
              value: {
                updateSequenceNumber: revisions.length,
                workdown: bytes,
              },
            });
            expect(ingested).toEqual(published);
            expect(delivered).toEqual(published);
          }
        },
      ),
    );
  });

  it("reuses unchanged sequences and advances changed bytes under concurrent starts", async () => {
    let bytes = workdown;
    const commands = createExchangeCommands({
      ...defaults(),
      generate: async () => ok(bytes),
    });
    await commands.start(params, context);
    expect(await commands.start(params, context)).toMatchObject({
      value: { updateSequenceNumber: 1 },
    });
    bytes = workdown.replace(
      "No description provided.",
      "Changed description.",
    );
    const results = await Promise.all([
      commands.start(params, context),
      commands.start(params, context),
    ]);
    for (const result of results)
      expect(result).toMatchObject({ value: { updateSequenceNumber: 2 } });
    expect(await commands.get(read, context)).toMatchObject({
      value: { workdown: bytes, updateSequenceNumber: 2 },
    });
  });
  it("does not report success without an accepted same-or-newer candidate", async () => {
    const commands = createExchangeCommands({
      ...defaults(),
      store: { ...memory(), compareAndSet: async () => false },
    });
    expect(await commands.start(params, context)).toEqual({
      error: "delivery-unconfirmed",
    });
  });
  it("rejects corrupted retained Workdown instead of disclosing it", async () => {
    const commands = createExchangeCommands({
      ...defaults(),
      store: {
        ...memory(),
        read: async () => ({
          document,
          updateSequenceNumber: 1,
          workdown: "secret corrupt bytes",
        }),
      },
    });
    expect(await commands.get(read, context)).toEqual({
      error: "internal-error",
    });
  });
  it.each(["PRODUCTION", "STAGING", "UNKNOWN"])(
    "disables loopback in %s without generation or storage",
    async (environment) => {
      const commands = createExchangeCommands({
        ...defaults(),
        environment: () => environment,
        generate: async () => {
          throw new Error("must not generate");
        },
        store: {
          read: async () => {
            throw new Error("must not read");
          },
          compareAndSet: async () => {
            throw new Error("must not write");
          },
        },
      });
      expect(await commands.start(params, context)).toEqual({
        error: "connection-unavailable",
      });
      expect(await commands.get(read, context)).toEqual({
        error: "connection-unavailable",
      });
    },
  );
  it.each(["pending", "revoked", "incoming", "unknown"])(
    "rejects non-loopback Connection %s",
    async (connection) => {
      const commands = createExchangeCommands(defaults());
      expect(await commands.start({ ...params, connection }, context)).toEqual({
        error: "connection-unavailable",
      });
      expect(await commands.get({ ...read, connection }, context)).toEqual({
        error: "connection-unavailable",
      });
    },
  );
  it("requires authentication and rechecks Project Admin authority without retaining anything", async () => {
    const commands = createExchangeCommands({
      ...defaults(),
      isProjectAdmin: async () => false,
      generate: async () => {
        throw new Error("must not generate");
      },
    });
    expect(await commands.start(params, context)).toEqual({
      error: "forbidden",
    });
    const anonymous = {
      ...context,
      principal: { accountId: "", authorization: "" },
    };
    expect(await commands.start(params, anonymous)).toEqual({
      error: "forbidden",
    });
    expect(await commands.get(read, anonymous)).toEqual({ error: "forbidden" });
    expect(await commands.get(read, context)).toEqual({
      error: "document-unavailable",
    });
  });
  it("preserves the last successful document after generation fails", async () => {
    let fail = false;
    const commands = createExchangeCommands({
      ...defaults(),
      generate: async () => (fail ? err("issue-ineligible") : ok(workdown)),
    });
    await commands.start(params, context);
    fail = true;
    expect(await commands.start(params, context)).toEqual({
      error: "issue-ineligible",
    });
    expect(await commands.get(read, context)).toMatchObject({
      value: { workdown, updateSequenceNumber: 1 },
    });
  });
  it("keeps installation identities isolated", async () => {
    const commands = createExchangeCommands(defaults());
    await commands.start(params, context);
    expect(
      await commands.get(read, {
        ...context,
        installation: {
          ...context.installation,
          cloudId: "00000000-0000-4000-8000-000000000002",
        },
      }),
    ).toEqual({ error: "document-unavailable" });
  });
  it("reports storage failure, not a missing document or successful delivery", async () => {
    const commands = createExchangeCommands({
      ...defaults(),
      store: {
        ...memory(),
        read: async () => {
          throw new Error("private storage diagnostics");
        },
      },
    });
    expect(await commands.start(params, context)).toEqual({
      error: "storage-unavailable",
    });
    expect(await commands.get(read, context)).toEqual({
      error: "storage-unavailable",
    });
  });
});
