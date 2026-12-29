// Pins the order of Destination Publication steps for each combination of
// stored progress and requested stage. Expected traces follow
// docs/reference/publication-and-automation.md: a pending older
// notification blocks newer Publication acknowledgment, and notification
// retries do not repeat ingestion.
import { err, ok } from "@forge-ahead/errors";
import { describe, expect, it } from "vitest";
import type { DestinationDocument } from "../../src/exchange/retained-state";
import type { IngestionFailure } from "../../src/exchange/retry";
import {
  advanceDestination,
  type PublicationDependencies,
  retryDestination,
} from "../../src/publication/destination";
import {
  document,
  memory,
  testKey,
  workdown,
} from "../exchange/exchange-fixtures";

type Stage = "ingestion" | "notification";
type Seed = { published?: number; pending?: boolean; requested?: Stage };

const latest = 2;
const now = Date.parse("2026-11-20T14:00:00.000Z");
const binding = {
  cloudId: "00000000-0000-4000-8000-000000000001",
  connection: "development-loopback",
};
const key = testKey("destination");
const dueRetry = (sequence: number) => ({
  state: "retrying" as const,
  sequence,
  lastSuccessfulSequence: null,
  attempts: 1,
  lastFailure: "timeout" as const,
  nextAttemptAt: "2026-11-20T13:59:00.000Z",
});

async function run(
  { published, pending, requested }: Seed,
  failing: string[] = [],
) {
  const store = memory();
  const seeded: DestinationDocument = {
    document,
    workdown,
    updateSequenceNumber: latest,
    ...(published === undefined ? {} : { publishedSequence: published }),
    ...(pending === undefined ? {} : { notificationPending: pending }),
    ...(requested === undefined
      ? {}
      : {
          [requested]: dueRetry(
            requested === "ingestion" ? latest : (published ?? latest),
          ),
        }),
  };
  await store.compareAndSet(key, 0, seeded);
  const trace: string[] = [];
  const outcome = (step: string) => {
    trace.push(step);
    return failing.includes(step);
  };
  const failure: IngestionFailure = { kind: "timeout" };
  const deps: PublicationDependencies = {
    now: () => now,
    random: () => 0.5,
    ingest: async (record) =>
      outcome(`ingest ${record.updateSequenceNumber}`)
        ? err(failure)
        : ok(undefined),
    notify: async (params) =>
      outcome(`notify ${params.updateSequenceNumber}`)
        ? err(failure)
        : ok("delivered" as const),
    schedule: async (body) => {
      trace.push(`schedule ${body.stage} ${body.sequence}`);
    },
  };
  // The memory store holds an exact copy of the seeded record.
  if (requested === undefined)
    await advanceDestination(store, deps, seeded, binding, key);
  else
    await retryDestination(store, deps, seeded, binding, key, {
      stage: requested,
      sequence: requested === "ingestion" ? latest : (published ?? latest),
      retryCount: 0,
      access: { authorized: true },
    });
  return { trace, stored: await store.readProgress(key) };
}

describe("Destination Publication step order", () => {
  it.each<[Seed, string[]]>([
    [{}, ["ingest 2", "notify 2"]],
    [{ published: 1, pending: false }, ["ingest 2", "notify 2"]],
    [{ published: 1, pending: true }, ["notify 1", "ingest 2", "notify 2"]],
    [{ published: 2, pending: false }, []],
    [{ published: 2, pending: true }, ["notify 2"]],
    [{ requested: "ingestion" }, ["ingest 2", "notify 2"]],
    [
      { published: 1, pending: false, requested: "ingestion" },
      ["ingest 2", "notify 2"],
    ],
    [{ published: 1, pending: true, requested: "ingestion" }, []],
    [{ published: 2, pending: false, requested: "ingestion" }, []],
    [{ published: 2, pending: true, requested: "ingestion" }, ["notify 2"]],
    [{ requested: "notification" }, ["schedule ingestion 2"]],
    [
      { published: 1, pending: false, requested: "notification" },
      ["schedule ingestion 2"],
    ],
    [
      { published: 1, pending: true, requested: "notification" },
      ["notify 1", "schedule ingestion 2"],
    ],
    [{ published: 2, pending: false, requested: "notification" }, []],
    [{ published: 2, pending: true, requested: "notification" }, ["notify 2"]],
  ])("%j takes %j", async (seed, expected) => {
    expect((await run(seed)).trace).toEqual(expected);
  });

  it("does not ingest a newer version while an older notification fails", async () => {
    const { trace, stored } = await run({ published: 1, pending: true }, [
      "notify 1",
    ]);
    expect(trace).toEqual(["notify 1", "schedule notification 1"]);
    expect(stored).toMatchObject({
      publishedSequence: 1,
      notificationPending: true,
    });
  });

  it("does not notify a version whose ingestion failed", async () => {
    const { trace, stored } = await run({ published: 1, pending: false }, [
      "ingest 2",
    ]);
    expect(trace).toEqual(["ingest 2", "schedule ingestion 2"]);
    expect(stored).toMatchObject({
      publishedSequence: 1,
      notificationPending: false,
    });
  });

  it("takes no Publication step for progress pending without a published sequence", async () => {
    const { trace, stored } = await run({ pending: true });
    expect(trace).toEqual([]);
    expect(stored).toMatchObject({ notificationPending: true });
    expect(stored).not.toHaveProperty("publishedSequence");
  });
});
