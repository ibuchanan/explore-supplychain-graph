import { err, ok } from "@forge-ahead/errors";
import { beforeEach, expect, it, vi } from "vitest";
import {
  createExchangeCommands,
  createLoopbackReceiver,
} from "../../src/exchange/exchange-commands";
import { exchangeStore } from "../../src/exchange/exchange-storage";
import {
  context,
  defaults,
  document,
  params,
  read,
  workdown,
} from "./exchange-fixtures";
import { resetMockStorage, state } from "./exchange-kvs-fake";

vi.mock("@forge/kvs", async (original) =>
  (await import("./exchange-kvs-fake")).fakeKvs(
    await original<typeof import("@forge/kvs")>(),
  ),
);

beforeEach(resetMockStorage);

it("delivers a Source candidate whose retention acknowledgment is lost without retaining another sequence", async () => {
  state.afterCommit = true;
  const deliver = vi.fn(async () => {
    state.expectedWrites = 1;
    state.afterCommit = false;
    return ok(1);
  });
  const commands = createExchangeCommands({
    ...defaults(),
    store: exchangeStore,
    deliver,
  });
  const receipt = ok({ document, updateSequenceNumber: 1 });

  await expect(commands.start(params, context)).resolves.toMatchObject(receipt);
  await expect(commands.start(params, context)).resolves.toMatchObject(receipt);
  await expect(commands.sourceStatus(read, context)).resolves.toMatchObject({
    value: {
      preparedSequence: 1,
      delivery: { state: "succeeded", attempts: 1 },
    },
  });
  expect(deliver).toHaveBeenCalledOnce();
});

it("retains the Source delivery outcome when saving it loses the acknowledgment", async () => {
  const schedule = vi.fn(async () => {});
  const deliver = vi.fn(async () => {
    state.expectedWrites = 1;
    state.afterCommit = true;
    return err("delivery-unconfirmed");
  });
  const commands = createExchangeCommands({
    ...defaults(),
    store: exchangeStore,
    deliver,
    schedule,
  });

  await expect(commands.start(params, context)).resolves.toEqual(
    err("delivery-unconfirmed"),
  );
  await expect(commands.sourceStatus(read, context)).resolves.toMatchObject({
    value: {
      preparedSequence: 1,
      delivery: { state: "retrying", sequence: 1, attempts: 1 },
    },
  });
  await expect(commands.start(params, context)).resolves.toEqual(
    err("delivery-unconfirmed"),
  );
  expect(deliver).toHaveBeenCalledOnce();
  expect(schedule).toHaveBeenCalledExactlyOnceWith(
    { connection: params.connection, document, sequence: 1, stage: "delivery" },
    expect.any(Number),
  );
});

it("retains and publishes a loopback delivery whose retention acknowledgment is lost", async () => {
  const ingest = vi.fn(async () => ok(undefined));
  const reportPublication = vi.fn();
  const receive = createLoopbackReceiver(exchangeStore, () => "DEVELOPMENT", {
    ingest,
    reportPublication,
  });
  const candidate = { document, workdown, updateSequenceNumber: 1 };
  const binding = {
    cloudId: context.installation.cloudId,
    connection: params.connection,
  };
  state.afterCommit = true;
  state.beforeExecute = () => {
    // Fault only the first (retention) transaction. Progress writes omit chunks.
    if (state.records.size === 0) return;
    state.afterCommit = false;
    state.expectedWrites = 1;
  };

  await expect(receive(candidate, binding)).resolves.toEqual(ok(1));
  expect(ingest).toHaveBeenCalledOnce();
  await expect(receive(candidate, binding)).resolves.toEqual(ok(1));
  expect(ingest).toHaveBeenCalledOnce();
  expect(reportPublication).not.toHaveBeenCalledWith(
    "acknowledgment-storage",
    "conflict",
  );
});

it("finishes Publication once when the ingestion and notification progress acknowledgments are lost", async () => {
  const commands = createExchangeCommands({
    ...defaults(),
    store: exchangeStore,
  });
  const ingest = vi.fn(async () => {
    state.expectedWrites = 1;
    state.afterCommit = true;
    return ok(undefined);
  });
  const notify = vi.fn(async () => ok("delivered" as const));
  const receive = createLoopbackReceiver(exchangeStore, () => "DEVELOPMENT", {
    ingest,
    notify,
  });
  const candidate = { document, workdown, updateSequenceNumber: 1 };
  const binding = {
    cloudId: context.installation.cloudId,
    connection: params.connection,
  };

  await expect(receive(candidate, binding)).resolves.toEqual(ok(1));
  expect(notify).toHaveBeenCalledOnce();
  await expect(commands.status(read, context)).resolves.toMatchObject({
    value: {
      retainedSequence: 1,
      publishedSequence: 1,
      notification: { state: "succeeded" },
    },
  });
  await expect(receive(candidate, binding)).resolves.toEqual(ok(1));
  expect(ingest).toHaveBeenCalledOnce();
  expect(notify).toHaveBeenCalledOnce();
});
