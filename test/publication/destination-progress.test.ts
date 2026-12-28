import { ok } from "@forge-ahead/errors";
import { expect, it } from "vitest";
import type { DestinationDocument } from "../../src/exchange/retained-state";
import { advanceDestination } from "../../src/publication/destination";
import { document, memory, workdown } from "../exchange/exchange-fixtures";

it("stores the same Publication progress as it ingests and disables notification", async () => {
  const store = memory();
  const key = "destination";
  const content = { document, workdown, updateSequenceNumber: 2 };
  await store.compareAndSet(key, 0, {
    ...content,
    publishedSequence: 1,
    notificationPending: false,
    notification: {
      state: "succeeded",
      sequence: 1,
      lastSuccessfulSequence: 1,
      attempts: 2,
      lastFailure: null,
      nextAttemptAt: null,
    },
  });
  const { workdown: _workdown, ...identity } = content;
  const acknowledged = {
    ...identity,
    publishedSequence: 2,
    graphProjection: {
      connector: "current",
      sequence: 2,
      receivedBugViewer: true,
    },
    notificationPending: true,
    ingestion: {
      state: "succeeded",
      sequence: 2,
      lastSuccessfulSequence: 2,
      attempts: 1,
      lastFailure: null,
      nextAttemptAt: null,
    },
  };
  const before = await store.read(key);
  if (!before) throw new Error("Missing retained version");
  const notified: Awaited<ReturnType<typeof store.readProgress>>[] = [];
  await advanceDestination(
    store,
    {
      ingest: async () => ok({ connector: "current", receivedBugViewer: true }),
      notify: async () => {
        notified.push(await store.readProgress(key));
        return ok("disabled" as const);
      },
    },
    before as DestinationDocument,
    { cloudId: "destination", connection: "development-loopback" },
    key,
  );
  expect(notified).toStrictEqual([
    { ...acknowledged, notification: before.notification },
  ]);
  expect(await store.read(key)).toStrictEqual({
    ...acknowledged,
    workdown,
    notificationPending: false,
    notification: {
      state: "disabled",
      sequence: null,
      lastSuccessfulSequence: 1,
      attempts: 0,
      lastFailure: null,
      nextAttemptAt: null,
    },
  });
});
