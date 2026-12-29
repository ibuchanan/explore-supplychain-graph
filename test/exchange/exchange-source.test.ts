import { err, ok, type Result } from "@forge-ahead/errors";
import { describe, expect, it, vi } from "vitest";
import {
  createExchangeCommands,
  createLoopbackReceiver,
} from "../../src/exchange/exchange-commands";
import {
  exchangeDocumentKey,
  type RetainedDocument,
} from "../../src/exchange/retained-state";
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

describe("Exchange source preparation and delivery", () => {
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

  describe("source delivery outcomes", () => {
    it.each(["development-loopback", "peer-connection"])(
      "restarts unchanged delivery on %s after the retry principal loses Project Admin",
      async (connection) => {
        let registeredAdminAllowed = true;
        let now = 0;
        const send = vi
          .fn(async (): Promise<Result<number, string>> => ok(1))
          .mockResolvedValueOnce(err("delivery-unconfirmed"));
        const schedule = vi.fn(async () => {});
        const commands = createExchangeCommands({
          ...defaults(),
          deliver: send,
          sendPeer: send,
          schedule,
          now: () => now,
          outgoingRevision: async () => "revision",
          isProjectAdmin: async (_issue, { principal }) =>
            principal.accountId !== context.principal.accountId ||
            registeredAdminAllowed,
        });
        const start = { ...params, connection };
        const status = { connection, document };
        const nextAdmin = {
          ...context,
          principal: { ...context.principal, accountId: "next-admin" },
        };
        expect(await commands.start(start, context)).toEqual({
          error: "delivery-unconfirmed",
        });
        expect(schedule).toHaveBeenCalledOnce();
        registeredAdminAllowed = false;
        await commands.consume(
          { body: { ...status, stage: "delivery", sequence: 1 } },
          context,
        );
        expect(await commands.sourceStatus(status, nextAdmin)).toMatchObject({
          value: {
            delivery: {
              state: "failed",
              lastFailure: "local-authority-lost",
              attempts: 1,
              nextAttemptAt: null,
            },
          },
        });
        expect(await commands.start(start, context)).toEqual({
          error: "forbidden",
        });
        expect(send).toHaveBeenCalledTimes(1);
        now = 86_400_000;
        expect(await commands.start(start, nextAdmin)).toMatchObject({
          value: { connection, document, updateSequenceNumber: 1 },
        });
        expect(send).toHaveBeenCalledTimes(2);
        expect(await commands.sourceStatus(status, nextAdmin)).toMatchObject({
          value: {
            delivery: {
              state: "succeeded",
              attempts: 1,
              lastFailure: null,
              lastSuccessfulSequence: 1,
            },
          },
        });
      },
    );

    it.each([
      ["development-loopback", "delivery-unconfirmed"],
      ["peer-connection", "connection-unavailable"],
    ])(
      "does not restart a delivery rejected by its receiver on %s",
      async (connection, error) => {
        const send = vi.fn(async () => err("connection-unavailable"));
        const commands = createExchangeCommands({
          ...defaults(),
          deliver: send,
          sendPeer: send,
          outgoingRevision: async () => "revision",
        });
        const start = { ...params, connection };
        expect(await commands.start(start, context)).toEqual({
          error: "connection-unavailable",
        });
        expect(await commands.start(start, context)).toEqual({ error });
        expect(send).toHaveBeenCalledOnce();
      },
    );

    it.each(["development-loopback", "peer-connection"])(
      "does not restart when the local route is lost on %s",
      async (connection) => {
        let routeAvailable = true;
        const send = vi.fn(async () => {
          routeAvailable = false;
          return err("connection-unavailable");
        });
        const commands = createExchangeCommands({
          ...defaults(),
          deliver: send,
          sendPeer: send,
          environment: () => (routeAvailable ? "DEVELOPMENT" : "PRODUCTION"),
          outgoingRevision: async () =>
            routeAvailable ? "revision" : undefined,
        });
        const start = { ...params, connection };
        expect(await commands.start(start, context)).toEqual({
          error: "connection-unavailable",
        });
        expect(await commands.start(start, context)).toEqual({
          error: "connection-unavailable",
        });
        expect(send).toHaveBeenCalledOnce();
      },
    );
    it("reports an expired peer delivery as unconfirmed and records a terminal validation failure", async () => {
      const connection = "peer-connection";
      const binding = { cloudId: context.installation.cloudId, connection };
      const store = memory();
      await store.compareAndSet(
        exchangeDocumentKey("source", binding, document),
        0,
        {
          document,
          workdown,
          updateSequenceNumber: 1,
          peerDelivery: {
            operationId: "11111111-1111-4111-8111-000000000018",
            startedAt: 0,
          },
        },
      );
      const sendPeer = vi.fn(async () => err("delivery-expired"));
      const schedule = vi.fn(async () => {});
      const commands = createExchangeCommands({
        ...defaults(),
        store,
        outgoingRevision: async () => "revision",
        now: () => 86_400_000,
        sendPeer,
        schedule,
      });

      expect(await commands.start({ ...params, connection }, context)).toEqual(
        err("delivery-unconfirmed"),
      );
      expect(
        await commands.sourceStatus({ connection, document }, context),
      ).toMatchObject({
        value: {
          delivery: {
            state: "failed",
            lastFailure: "validation",
            attempts: 1,
            lastSuccessfulSequence: null,
            nextAttemptAt: null,
          },
        },
      });
      expect(sendPeer).not.toHaveBeenCalled();
      expect(schedule).not.toHaveBeenCalled();
    });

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

    it("reuses a persisted newer peer acknowledgment after the delivery window closes", async () => {
      let now = 0;
      const connection = "peer-connection";
      const peerParams = { ...params, connection };
      const sendPeer = vi.fn(async () => ok(3));
      const commands = createExchangeCommands({
        ...defaults(),
        outgoingRevision: async () => "revision",
        now: () => now,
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
      now = 86_400_000;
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
        store: {
          readProgress: async () => undefined,
          read: async () => record,
          compareAndSet,
        },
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
        store: roleTyped({ ...store, compareAndSet }),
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
