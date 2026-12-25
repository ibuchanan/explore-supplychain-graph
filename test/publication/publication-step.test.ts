import { describe, expect, it } from "vitest";
import { publicationProgress } from "../../src/exchange/retained-state";
import {
  nextPublicationStep,
  type PublicationStep,
} from "../../src/publication/publication-step";

type Request = Parameters<typeof nextPublicationStep>[1];
const progress = (published?: number, pending?: boolean) =>
  publicationProgress({
    updateSequenceNumber: 2,
    ...(published === undefined ? {} : { publishedSequence: published }),
    ...(pending === undefined ? {} : { notificationPending: pending }),
  });

describe("publicationProgress", () => {
  it.each([
    [undefined, undefined, { latest: 2, pending: false }],
    [undefined, false, { latest: 2, pending: false }],
    [1, undefined, { latest: 2, published: 1, pending: false }],
    [1, true, { latest: 2, published: 1, pending: true }],
    [2, false, { latest: 2, published: 2, pending: false }],
  ])("reads published %s, pending %s", (published, pending, expected) => {
    expect(progress(published, pending)).toEqual(expected);
  });

  it("rejects a pending notification without a published sequence", () => {
    expect(progress(undefined, true)).toBeUndefined();
  });
});

const none: PublicationStep = { kind: "none" };
const notifyPrevious = (sequence: number): PublicationStep => ({
  kind: "notify-previous",
  sequence,
});
const ingest = (sequence: number): PublicationStep => ({
  kind: "ingest",
  sequence,
});
const notify = (sequence: number): PublicationStep => ({
  kind: "notify",
  sequence,
});
const scheduleIngestion = (sequence: number): PublicationStep => ({
  kind: "schedule-ingestion",
  sequence,
});

describe("nextPublicationStep", () => {
  it.each<[number | undefined, boolean | undefined, Request, PublicationStep]>([
    // Advancing after a new version is retained.
    [undefined, undefined, {}, ingest(2)],
    [1, false, {}, ingest(2)],
    [1, true, {}, notifyPrevious(1)],
    [2, false, {}, none],
    [2, true, {}, notify(2)],
    // A retry of only ingestion never notifies an older version.
    [undefined, undefined, { only: "ingestion" }, ingest(2)],
    [1, true, { only: "ingestion" }, none],
    [2, false, { only: "ingestion" }, none],
    [2, true, { only: "ingestion" }, notify(2)],
    // A retry of only notification hands ingestion back to the queue.
    [undefined, undefined, { only: "notification" }, scheduleIngestion(2)],
    [1, false, { only: "notification" }, scheduleIngestion(2)],
    [1, true, { only: "notification" }, notifyPrevious(1)],
    [2, true, { only: "notification" }, notify(2)],
    // A run asks again after each step and only moves forward.
    [1, false, { after: "notify-previous" }, ingest(2)],
    [2, true, { after: "notify-previous" }, notify(2)],
    [
      1,
      false,
      { only: "notification", after: "notify-previous" },
      scheduleIngestion(2),
    ],
    [2, true, { after: "ingest" }, notify(2)],
    [1, true, { after: "ingest" }, notify(1)],
    [2, true, { after: "notify" }, none],
    [1, true, { after: "notify" }, none],
    [1, false, { only: "notification", after: "schedule-ingestion" }, none],
  ])(
    "published %s, pending %s, %j: %j",
    (published, pending, request, step) => {
      expect(
        nextPublicationStep(progress(published, pending), request),
      ).toEqual(step);
    },
  );

  it("takes no step for progress that breaks the pending invariant", () => {
    expect(nextPublicationStep(progress(undefined, true), {})).toEqual(none);
  });
});
