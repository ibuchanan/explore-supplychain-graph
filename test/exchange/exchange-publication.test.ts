import { err, ok } from "@forge-ahead/errors";
import { createReviewedDispatcher, type UserReader } from "@forge-ahead/rpc";
import { createRecordingSend } from "@forge-ahead/rpc/testing";
import * as fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { createExchangeCommands } from "../../src/exchange/exchange-commands";
import { exchangeDocumentKey } from "../../src/exchange/retained-state";
import { logger } from "../../src/logging/logging";
import { createPublicationDispatcher } from "../../src/publication/publication";
import { options } from "../../src/rpc";
import {
  context,
  defaults,
  document,
  memory,
  params,
  read,
  roleTyped,
  workdown,
} from "./exchange-fixtures";

describe("Exchange publication", () => {
  it("reports acknowledgment storage failure without exposing errors or losing retained content", async () => {
    const store = memory();
    const outcomes: unknown[] = [];
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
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
    expect(
      consoleError.mock.calls.map(([line]) => JSON.parse(line)),
    ).toContainEqual(
      expect.objectContaining({
        msg: "workdown.background",
        stage: "ingestion",
        outcome: "storage-failed",
        attempt: 1,
      }),
    );
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain(
      "private-storage-diagnostic",
    );
    expect(await commands.get(read, context)).toMatchObject({
      value: { workdown },
    });
  });
  it("publishes only acknowledged ingestion and dispatches an identity-only JSON-RPC notification once", async () => {
    const { envelopes, send } = createRecordingSend();
    const commands = createExchangeCommands({
      ...defaults(),
      ingest: async () => ok(undefined),
      notify: createPublicationDispatcher([
        async (notification) => {
          send(notification);
          return ok("delivered");
        },
      ]),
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
    expect(envelopes).toEqual([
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
    "classifies rejected Publication handler status %s without undoing ingestion",
    async (status, state, lastFailure) => {
      const schedule = vi.fn(async () => {});
      const commands = createExchangeCommands({
        ...defaults(),
        ingest: async () => ok(undefined),
        notify: createPublicationDispatcher([
          async () => {
            throw { status };
          },
        ]),
        schedule,
      });
      const log = vi.spyOn(logger, state === "retrying" ? "warn" : "error");
      try {
        expect(await commands.start(params, context)).toHaveProperty("value");
        expect(await commands.status(read, context)).toMatchObject({
          value: {
            publishedSequence: 1,
            notification: { state, lastFailure, attempts: 1 },
          },
        });
        expect(schedule).toHaveBeenCalledTimes(state === "retrying" ? 1 : 0);
        expect(log).toHaveBeenCalledWith(
          expect.objectContaining({
            stage: "notification",
            outcome: state,
            reason: lastFailure,
          }),
          "workdown.background",
        );
      } finally {
        log.mockRestore();
      }
    },
  );

  it("stops the notification stage without queueing an invalid Publication payload", async () => {
    const { envelopes, send } = createRecordingSend();
    const dispatch = createPublicationDispatcher([
      async (notification) => {
        send(notification);
        return ok("delivered");
      },
    ]);
    const schedule = vi.fn(async () => {});
    const commands = createExchangeCommands({
      ...defaults(),
      ingest: async () => ok(undefined),
      notify: (payload) => {
        const invalid = { ...payload, workdown };
        return dispatch(invalid);
      },
      schedule,
    });

    expect(await commands.start(params, context)).toHaveProperty("value");
    expect(await commands.status(read, context)).toMatchObject({
      value: {
        publishedSequence: 1,
        notification: {
          state: "failed",
          lastFailure: "validation",
          attempts: 1,
        },
      },
    });
    expect(envelopes).toEqual([]);
    expect(schedule).not.toHaveBeenCalled();
  });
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
      notify: createPublicationDispatcher([
        async (event) => {
          notifications.push(event);
          return ok("delivered");
        },
      ]),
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
        delivered.push(event.updateSequenceNumber);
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
        sequences.push(event.updateSequenceNumber);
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
        readProgress: async () => {
          throw new Error("private diagnostics");
        },
      },
    });
    expect(await failed.status(read, context)).toEqual({
      error: "storage-unavailable",
    });
  });
  it("reports inconsistent retained progress through the existing status errors", async () => {
    const commands = createExchangeCommands({
      ...defaults(),
      store: roleTyped({
        ...memory(),
        readProgress: async () => ({
          document,
          updateSequenceNumber: 2,
          notificationPending: true,
        }),
      }),
    });
    await expect(commands.sourceStatus(read, context)).resolves.toEqual({
      error: "internal-error",
    });
    await expect(commands.status(read, context)).resolves.toEqual({
      error: "storage-unavailable",
    });
  });
  it("refuses a persisted claim on both loopback status surfaces", async () => {
    const running = {
      state: "running" as const,
      sequence: 2,
      lastSuccessfulSequence: null,
      attempts: 1,
      lastFailure: null,
      nextAttemptAt: null,
    };
    const commands = createExchangeCommands({
      ...defaults(),
      store: roleTyped({
        ...memory(),
        readProgress: async (key) => ({
          document,
          updateSequenceNumber: 2,
          ...(key ===
          exchangeDocumentKey(
            "source",
            {
              cloudId: context.installation.cloudId,
              connection: read.connection,
            },
            document,
          )
            ? { delivery: running }
            : { ingestion: running }),
        }),
      }),
    });
    await expect(commands.sourceStatus(read, context)).resolves.toEqual({
      error: "internal-error",
    });
    await expect(commands.status(read, context)).resolves.toEqual({
      error: "storage-unavailable",
    });
  });
  it("preserves unknown stage fallbacks when retained progress has no stage status", async () => {
    const commands = createExchangeCommands({
      ...defaults(),
      store: {
        ...memory(),
        readProgress: async () => ({ document, updateSequenceNumber: 2 }),
      },
    });
    const unknown = {
      state: "unknown",
      lastSuccessfulSequence: null,
      attempts: null,
      lastFailure: null,
      nextAttemptAt: null,
    };
    await expect(commands.sourceStatus(read, context)).resolves.toEqual({
      value: {
        ...read,
        loopback: true,
        preparedSequence: 2,
        delivery: { ...unknown, sequence: 2 },
      },
    });
    await expect(commands.status(read, context)).resolves.toEqual({
      value: {
        ...read,
        loopback: true,
        retainedSequence: 2,
        publishedSequence: null,
        ingestion: { ...unknown, sequence: 2 },
        notification: { ...unknown, sequence: null },
      },
    });
  });
  it("reports source and destination progress without reading the document body", async () => {
    const store = memory();
    const commands = createExchangeCommands({
      ...defaults(),
      store,
      ingest: async () => ok(undefined),
    });
    expect(await commands.start(params, context)).toHaveProperty("value");
    store.read = async () => {
      throw new Error("Workdown chunks unavailable");
    };
    expect(await commands.sourceStatus(read, context)).toMatchObject({
      value: { preparedSequence: 1, delivery: { state: "succeeded" } },
    });
    expect(await commands.status(read, context)).toMatchObject({
      value: { retainedSequence: 1, publishedSequence: 1 },
    });
    expect(await commands.get(read, context)).toEqual({
      error: "storage-unavailable",
    });
  });
  it("retries a pending notification without loading retained Workdown", async () => {
    const store = memory();
    let now = 0;
    const notify = vi.fn(async () =>
      now === 0
        ? err({ kind: "rate-limited" as const })
        : ok("delivered" as const),
    );
    const commands = createExchangeCommands({
      ...defaults(),
      store,
      now: () => now,
      ingest: async () => ok(undefined),
      notify,
    });
    await commands.start(params, context);
    now = 60000;
    store.read = async () => {
      throw new Error("Workdown chunks unavailable");
    };
    await commands.consume(
      { body: { ...read, stage: "notification", sequence: 1 } },
      context,
    );
    expect(notify).toHaveBeenCalledTimes(2);
    expect(await commands.status(read, context)).toMatchObject({
      value: { notification: { state: "succeeded", sequence: 1 } },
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
    // asUser Commands need a bound reader; these handlers never call it.
    const reader: UserReader = async () => ({ status: 200, body: undefined });
    const business = createExchangeCommands(defaults());
    const dispatch = createReviewedDispatcher({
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
        undefined,
        { reader },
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
        undefined,
        { reader },
      ),
    ).toMatchObject({ error: { code: -32602 } });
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
              delivered.push(event.updateSequenceNumber);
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

  it("does not report success without an accepted same-or-newer candidate", async () => {
    const commands = createExchangeCommands({
      ...defaults(),
      store: { ...memory(), compareAndSet: async () => false },
    });
    expect(await commands.start(params, context)).toEqual({
      error: "delivery-unconfirmed",
    });
  });
});
