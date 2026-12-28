import { expect, it } from "vitest";
import { publicationProgress } from "../../src/exchange/retained-state";
import {
  acknowledgeGraphReplay,
  acknowledgeIngestion,
  acknowledgeNotification,
  disableNotification,
  retainNewerVersion,
} from "../../src/publication/publication-transitions";

const nextVersion = {
  document: "demo-epic",
  workdown: "new",
  updateSequenceNumber: 3,
};
const published = {
  document: "demo-epic",
  updateSequenceNumber: 2,
  publishedSequence: 2,
  notificationPending: true,
  graphProjection: { connector: "graph", sequence: 2, receivedBugViewer: true },
  ingestion: {
    state: "succeeded",
    sequence: 2,
    lastSuccessfulSequence: 2,
    attempts: 2,
    lastFailure: null,
    nextAttemptAt: null,
  },
  notification: {
    state: "retrying",
    sequence: 2,
    lastSuccessfulSequence: 1,
    attempts: 1,
    lastFailure: "timeout",
    nextAttemptAt: "2026-12-28T12:05:00.000Z",
  },
} as const;

it("acknowledges ingestion and only replaces the projection when Graph supplied one", () => {
  const current = {
    ...published,
    updateSequenceNumber: 3,
    notificationPending: false,
  };
  const expected = {
    ...current,
    publishedSequence: 3,
    notificationPending: true,
    ingestion: {
      state: "succeeded",
      sequence: 3,
      lastSuccessfulSequence: 3,
      attempts: 2,
      lastFailure: null,
      nextAttemptAt: null,
    } as const,
  };
  const withoutGraph = acknowledgeIngestion(current, expected.ingestion);
  const withGraph = acknowledgeIngestion(current, expected.ingestion, {
    connector: "new-graph",
  });
  expect(withoutGraph).toStrictEqual(expected);
  expect(withGraph).toStrictEqual({
    ...expected,
    graphProjection: { connector: "new-graph", sequence: 3 },
  });
  for (const next of [withoutGraph, withGraph]) {
    expect(publicationProgress(next)).toEqual({
      latest: 3,
      published: 3,
      pending: true,
    });
  }
});

it("acknowledges notification without changing the published version", () => {
  const notification = {
    state: "succeeded",
    sequence: 2,
    lastSuccessfulSequence: 2,
    attempts: 2,
    lastFailure: null,
    nextAttemptAt: null,
  } as const;
  const next = acknowledgeNotification(published, notification);
  expect(next).toStrictEqual({
    ...published,
    notification,
    notificationPending: false,
  });
  expect(publicationProgress(next)).toEqual({
    latest: 2,
    published: 2,
    pending: false,
  });
});

it("disables notification while keeping its last successful sequence", () => {
  const next = disableNotification(published, published.notification);
  expect(next).toStrictEqual({
    ...published,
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
  expect(publicationProgress(next)).toEqual({
    latest: 2,
    published: 2,
    pending: false,
  });
});

it("acknowledges Graph replay without changing notification progress", () => {
  const next = acknowledgeGraphReplay(published, { connector: "replacement" });
  expect(next).toStrictEqual({
    ...published,
    graphProjection: { connector: "replacement", sequence: 2 },
  });
  expect(publicationProgress(next)).toEqual({
    latest: 2,
    published: 2,
    pending: true,
  });
});

it("retains Publication fields while a newer version starts pending ingestion", () => {
  const next = retainNewerVersion(
    { ...published, workdown: "old", revision: "old-revision" },
    nextVersion,
  );
  expect(next).toStrictEqual({
    ...nextVersion,
    publishedSequence: 2,
    notificationPending: true,
    graphProjection: published.graphProjection,
    notification: published.notification,
    ingestion: {
      state: "pending",
      sequence: 3,
      lastSuccessfulSequence: 2,
      attempts: 0,
      lastFailure: null,
      nextAttemptAt: null,
    },
  });
  expect(publicationProgress(next)).toEqual({
    latest: 3,
    published: 2,
    pending: true,
  });
});
