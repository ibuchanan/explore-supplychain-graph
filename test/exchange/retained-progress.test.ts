import { describe, expect, it } from "vitest";
import {
  validDestinationProgress,
  validSourceProgress,
} from "../../src/exchange/retained-state";
import { document } from "./exchange-fixtures";

const retained = { document, updateSequenceNumber: 2 };
const peerDelivery = { operationId: "operation", startedAt: 1_000 };

const stage = <T extends string>(state: T) => ({
  state,
  sequence: 2,
  lastSuccessfulSequence: null,
  attempts: 1,
  lastFailure: null,
  nextAttemptAt: null,
});

describe("retained Source progress", () => {
  it("accepts settled, retrying and expired-window peer deliveries", () => {
    const succeeded = { ...stage("succeeded"), lastSuccessfulSequence: 2 };
    for (const record of [
      retained,
      { ...retained, peerDelivery },
      {
        ...retained,
        delivery: succeeded,
        peerDelivery: { ...peerDelivery, acceptedSequence: 3 },
      },
      {
        ...retained,
        peerDelivery,
        delivery: { ...stage("failed"), lastFailure: "authorization" as const },
      },
    ])
      expect(validSourceProgress(record, false)).toBe(true);
    expect(validSourceProgress(retained, true)).toBe(true);
  });

  it.each([
    ["invalid retained progress", { ...retained, document: "" }, true],
    ["Destination fields", { ...retained, publishedSequence: 2 }, false],
    [
      "a persisted delivery claim",
      { ...retained, delivery: stage("running") },
      false,
    ],
    ["a peer delivery on loopback", { ...retained, peerDelivery }, true],
    [
      "an accepted sequence before success",
      { ...retained, peerDelivery: { ...peerDelivery, acceptedSequence: 2 } },
      false,
    ],
    [
      "an accepted sequence behind the prepared one",
      {
        ...retained,
        delivery: { ...stage("succeeded"), lastSuccessfulSequence: 2 },
        peerDelivery: { ...peerDelivery, acceptedSequence: 1 },
      },
      false,
    ],
  ] as const)("rejects %s", (_, record, loopback) => {
    expect(validSourceProgress(record, loopback)).toBe(false);
  });
});

describe("retained Destination progress", () => {
  it.each([
    retained,
    { ...retained, publishedSequence: 1 },
    { ...retained, publishedSequence: 1, notificationPending: true },
    { ...retained, publishedSequence: 2 },
  ])("accepts Publication progress %#", (record) => {
    expect(validDestinationProgress(record, true)).toBe(true);
  });

  it.each([
    ["invalid retained progress", { ...retained, updateSequenceNumber: 0 }],
    [
      "a stage ahead of the retained sequence",
      { ...retained, ingestion: { ...stage("pending"), sequence: 3 } },
    ],
    [
      "a pending notification without Publication",
      { ...retained, notificationPending: true },
    ],
    ["a Publication ahead of retention", { ...retained, publishedSequence: 3 }],
    ["Source fields", { ...retained, delivery: stage("pending") }],
    [
      "a Graph projection ahead of Publication",
      {
        ...retained,
        publishedSequence: 1,
        graphProjection: { connector: "connector", sequence: 2 },
      },
    ],
  ] as const)("rejects %s", (_, record) => {
    expect(validDestinationProgress(record, false)).toBe(false);
  });

  it("allows running Destination stages only for a peer claim", () => {
    const record = { ...retained, ingestion: stage("running") };
    expect(validDestinationProgress(record, false)).toBe(true);
    expect(validDestinationProgress(record, true)).toBe(false);
  });
});
