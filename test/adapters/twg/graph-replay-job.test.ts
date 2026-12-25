import { describe, expect, it } from "vitest";
import {
  parseReplayJob,
  planReplay,
  replayPhases,
} from "../../../src/adapters/twg/graph-replay-job";

const cloudId = "00000000-0000-4000-8000-000000000001";
const connector = "synthetic-graph-connector";
const target = { cloudId, connector };

describe("parseReplayJob", () => {
  it("reads a queued job with no phase as the start of loopback replay", () => {
    expect(
      parseReplayJob({ kind: "graph-replay", cloudId, connector }),
    ).toEqual({ ...target, phase: "loopback" });
  });

  const connection = "00000000-0000-4000-8000-0000000000aa";
  const document = `ari:cloud:jira:${cloudId}:issue/10042`;
  it.each([
    [
      { phase: "loopback", cursor: "c1", connection, document },
      { phase: "loopback", cursor: "c1" },
    ],
    [
      { phase: "peers", cursor: "c2", document },
      { phase: "peers", cursor: "c2" },
    ],
    [{ phase: "peers" }, { phase: "peers" }],
    [
      { phase: "inventory", connection, cursor: "c3", document },
      { phase: "inventory", connection, cursor: "c3" },
    ],
    [
      { phase: "document", connection, document, cursor: "c4" },
      { phase: "document", connection, document },
    ],
  ])("keeps only the fields phase %o needs", (fields, expected) => {
    expect(
      parseReplayJob({ kind: "graph-replay", ...target, ...fields }),
    ).toEqual({ ...target, ...expected });
  });

  it.each([
    ["no cloud", { connector }],
    ["a non-string cloud", { cloudId: 1, connector }],
    ["no connector", { cloudId }],
    ["an empty connector", { cloudId, connector: "" }],
    ["a non-string cursor", { ...target, cursor: 3 }],
    [
      "a non-string cursor on a document",
      { ...target, phase: "document", connection, document, cursor: 3 },
    ],
    ["an unknown phase", { ...target, phase: "withdrawal" }],
    ["an inventory without a connection", { ...target, phase: "inventory" }],
    [
      "a document without a connection",
      { ...target, phase: "document", document },
    ],
    [
      "a document without a document",
      { ...target, phase: "document", connection },
    ],
  ])("drops a body with %s", (_case, body) => {
    expect(parseReplayJob(body)).toBeUndefined();
  });
});

describe("replayPhases", () => {
  it("declares what each phase fans out to and what follows it", () => {
    expect(replayPhases).toEqual({
      loopback: { fansOutTo: "document", followedBy: "peers" },
      peers: { fansOutTo: "inventory" },
      inventory: { fansOutTo: "document" },
      document: {},
    });
  });
});

describe("planReplay", () => {
  const connection = "00000000-0000-4000-8000-0000000000aa";
  const loopback = "development-loopback";
  const doc = (n: number) => `ari:cloud:jira:${cloudId}:issue/${n}`;
  it.each([
    [
      "loopback documents, then the next loopback page",
      { ...target, phase: "loopback" },
      { items: [doc(1), doc(2)], nextCursor: "l2" },
      [
        {
          ...target,
          phase: "document",
          connection: loopback,
          document: doc(1),
        },
        {
          ...target,
          phase: "document",
          connection: loopback,
          document: doc(2),
        },
        { ...target, phase: "loopback", cursor: "l2" },
      ],
    ],
    [
      "peers after the last loopback page",
      { ...target, phase: "loopback", cursor: "l2" },
      { items: [doc(3)] },
      [
        {
          ...target,
          phase: "document",
          connection: loopback,
          document: doc(3),
        },
        { ...target, phase: "peers" },
      ],
    ],
    [
      "peers instead of a repeated loopback cursor",
      { ...target, phase: "loopback", cursor: "l2" },
      { items: [], nextCursor: "l2" },
      [{ ...target, phase: "peers" }],
    ],
    [
      "each peer's inventory, then the next peers page",
      { ...target, phase: "peers" },
      { items: [connection], nextCursor: "p2" },
      [
        { ...target, phase: "inventory", connection },
        { ...target, phase: "peers", cursor: "p2" },
      ],
    ],
    [
      "nothing after the last peers page",
      { ...target, phase: "peers", cursor: "p2" },
      { items: [] },
      [],
    ],
    [
      "an inventory document, then the next inventory entry",
      { ...target, phase: "inventory", connection },
      { items: [doc(4)], nextCursor: "i2" },
      [
        { ...target, phase: "document", connection, document: doc(4) },
        { ...target, phase: "inventory", connection, cursor: "i2" },
      ],
    ],
    [
      "nothing more for a repeated inventory cursor",
      { ...target, phase: "inventory", connection, cursor: "i2" },
      { items: [doc(5)], nextCursor: "i2" },
      [{ ...target, phase: "document", connection, document: doc(5) }],
    ],
  ] as const)("enqueues %s", (_case, job, page, expected) => {
    expect(planReplay(job, page)).toEqual(expected);
  });
});
