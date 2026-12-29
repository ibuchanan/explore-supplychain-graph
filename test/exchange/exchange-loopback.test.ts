import { ok } from "@forge-ahead/errors";
import { describe, expect, it, vi } from "vitest";
import {
  createExchangeCommands,
  createLoopbackReceiver,
} from "../../src/exchange/exchange-commands";
import { exchangeDocumentKey } from "../../src/exchange/retained-state";
import {
  context,
  defaults,
  document,
  memory,
  type OpaqueStore,
  params,
  read,
  roleTyped,
  testKey,
  workdown,
} from "./exchange-fixtures";

describe("Exchange loopback", () => {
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
          { read, readProgress: async () => undefined, compareAndSet },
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
      const compareAndSet = vi.fn<OpaqueStore["compareAndSet"]>(async (key) => {
        await destination.compareAndSet(testKey(key), 0, {
          ...candidate,
          updateSequenceNumber: 3,
        });
        return false;
      });
      const ingest = vi.fn(async () => ok(undefined));
      const receive = createLoopbackReceiver(
        roleTyped({ ...destination, compareAndSet }),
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
          readProgress: async () => undefined,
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
});
