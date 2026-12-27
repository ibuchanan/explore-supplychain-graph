import { describe, expect, it } from "vitest";
import { readRetainedPhase } from "../../src/exchange/retained-phase";
import { document } from "./exchange-fixtures";

const retained = { document, updateSequenceNumber: 2 };
const peerDelivery = { operationId: "operation", startedAt: 1_000 };
const expiry = 86_401_000;

const stage = <T extends string>(state: T) => ({
  state,
  sequence: 2,
  lastSuccessfulSequence: null,
  attempts: 1,
  lastFailure: null,
  nextAttemptAt: null,
});

describe("retained Exchange phase", () => {
  it("keeps a completed or stopped delivery settled after the deadline", () => {
    const delivery = { ...stage("succeeded"), lastSuccessfulSequence: 2 };
    expect(
      readRetainedPhase(
        {
          ...retained,
          delivery,
          peerDelivery: { ...peerDelivery, acceptedSequence: 3 },
        },
        "peer-source",
        expiry,
      ).kind,
    ).toBe("delivered");
    expect(
      readRetainedPhase(
        {
          ...retained,
          peerDelivery,
          delivery: { ...stage("failed"), lastFailure: "authorization" },
        },
        "peer-source",
        expiry,
      ).kind,
    ).toBe("delivery-stopped");
  });

  it("names a scheduled retry before expiry and expiry even before the retry is due", () => {
    const delivery = {
      ...stage("retrying"),
      lastFailure: "timeout" as const,
      nextAttemptAt: new Date(expiry + 5_000).toISOString(),
    };
    expect(
      readRetainedPhase(
        { ...retained, peerDelivery, delivery },
        "peer-source",
        expiry - 1,
      ).kind,
    ).toBe("delivery-retrying");
    expect(
      readRetainedPhase(
        { ...retained, peerDelivery, delivery },
        "peer-source",
        expiry,
      ).kind,
    ).toBe("delivery-expired");
  });
  it.each([
    ["ingesting", retained],
    ["ingesting", { ...retained, publishedSequence: 1 }],
    [
      "notification-pending",
      { ...retained, publishedSequence: 1, notificationPending: true },
    ],
    [
      "notification-pending",
      { ...retained, publishedSequence: 2, notificationPending: true },
    ],
    ["published", { ...retained, publishedSequence: 2 }],
  ] as const)(
    "reports %s from Destination Publication progress",
    (kind, record) => {
      expect(
        readRetainedPhase(record, "loopback-destination", expiry).kind,
      ).toBe(kind);
    },
  );

  it.each([
    [
      "invalid-retained-progress",
      { ...retained, document: "" },
      "loopback-source",
    ],
    [
      "invalid-retained-progress",
      { ...retained, updateSequenceNumber: 0 },
      "loopback-destination",
    ],
    [
      "invalid-retained-progress",
      { ...retained, ingestion: { ...stage("pending"), sequence: 3 } },
      "loopback-destination",
    ],
    [
      "invalid-publication-progress",
      { ...retained, notificationPending: true },
      "loopback-destination",
    ],
    [
      "invalid-publication-progress",
      { ...retained, publishedSequence: 3 },
      "loopback-destination",
    ],
    [
      "destination-progress-on-source",
      { ...retained, publishedSequence: 2 },
      "peer-source",
    ],
    [
      "source-progress-on-destination",
      { ...retained, delivery: stage("pending") },
      "peer-destination",
    ],
    [
      "peer-delivery-on-loopback",
      { ...retained, peerDelivery },
      "loopback-source",
    ],
    [
      "invalid-peer-delivery",
      { ...retained, peerDelivery: { ...peerDelivery, acceptedSequence: 1 } },
      "peer-source",
    ],
    [
      "invalid-graph-projection",
      {
        ...retained,
        publishedSequence: 1,
        graphProjection: { connector: "connector", sequence: 2 },
      },
      "peer-destination",
    ],
  ] as const)(
    "reports %s instead of a valid phase",
    (reason, record, location) => {
      expect(readRetainedPhase(record, location, expiry)).toEqual({
        kind: "inconsistent",
        reason,
      });
    },
  );

  it("allows running Destination stages only for a peer claim", () => {
    const record = { ...retained, ingestion: stage("running") };
    expect(readRetainedPhase(record, "peer-destination", expiry).kind).toBe(
      "ingesting",
    );
    expect(readRetainedPhase(record, "loopback-destination", expiry)).toEqual({
      kind: "inconsistent",
      reason: "loopback-destination-running",
    });
    expect(
      readRetainedPhase(
        { ...retained, delivery: stage("running") },
        "peer-source",
        expiry,
      ),
    ).toEqual({ kind: "inconsistent", reason: "source-delivery-running" });
  });

  it("names peer delivery expiry at the deadline, but never expires loopback", () => {
    expect(
      readRetainedPhase(
        { ...retained, peerDelivery },
        "peer-source",
        expiry - 1,
      ).kind,
    ).toBe("awaiting-delivery");
    expect(
      readRetainedPhase({ ...retained, peerDelivery }, "peer-source", expiry)
        .kind,
    ).toBe("delivery-expired");
    expect(readRetainedPhase(retained, "loopback-source", expiry).kind).toBe(
      "awaiting-delivery",
    );
  });
});
