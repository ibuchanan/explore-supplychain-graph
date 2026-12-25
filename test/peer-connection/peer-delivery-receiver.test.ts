import { beforeEach, expect, it, vi } from "vitest";
import {
  readDeliveryReceipt,
  saveDeliveryReceipt,
} from "../../src/exchange/delivery-receipts";
import { exchangeDocumentKey } from "../../src/exchange/exchange-commands";
import { exchangeStore } from "../../src/exchange/exchange-storage";
import type { Lifecycle } from "../../src/peer-connection/connection-storage";
import {
  type Descriptor,
  digest,
  encodeHeaders,
  keys,
  requestFields,
  sign,
} from "../../src/peer-connection/peer-wire";
import {
  webhookConnection as connection,
  destination,
  endpoint,
  forge,
  hiddenPeer,
  onPeer,
  peerState,
  sourceCloud,
  transferDocument,
  transferWorkdown,
} from "./peer-harness";

vi.mock("../../src/exchange/exchange-storage", async (original) => ({
  ...(await original<typeof import("../../src/exchange/exchange-storage")>()),
  exchangeStore: { read: vi.fn(), compareAndSet: vi.fn() },
}));
vi.mock("../../src/exchange/delivery-receipts", async (original) => ({
  ...(await original<typeof import("../../src/exchange/delivery-receipts")>()),
  readDeliveryReceipt: vi.fn(),
  saveDeliveryReceipt: vi.fn(),
}));

const now = Date.parse("2026-12-03T15:22:32.000Z");
const secret = Buffer.alloc(32, 1).toString("base64url");
const source: Descriptor = {
  appId: "55555555-5555-4555-8555-555555555555",
  cloudId: sourceCloud,
  installationId: "66666666-6666-4666-8666-666666666666",
  environmentId: "33333333-3333-4333-8333-333333333333",
  peerEndpoint: endpoint,
};
const path = "/public/synthetic-destination";
const metadata = {
  connectionId: connection,
  operationId: "11111111-1111-4111-8111-000000000046",
  nonce: "aaaaaaaa-aaaa-4aaa-8aaa-000000000046",
  timestamp: new Date(now).toISOString(),
  generation: "1",
};
const candidate = {
  document: transferDocument,
  updateSequenceNumber: 12,
  workdown: transferWorkdown(),
};
const body = JSON.stringify({ operation: "deliver", ...candidate });
const receipt = { digest: digest(body), sequence: 14, expiresAt: now + 1 };
const storageKey = exchangeDocumentKey(
  "destination",
  { ...destination, connection },
  candidate.document,
);
const fence = { connection, revision: "current" };
const active: Lifecycle["payload"]["record"] = {
  connectionId: connection,
  direction: "incoming",
  state: "active",
  readiness: "confirmed",
  credentialGeneration: 1,
  invitationExpiresAt: new Date(now + 600_000).toISOString(),
  peer: source,
  peerEndpoint: endpoint,
};

function lifecycle(record = active, revision = fence.revision) {
  return { revision, payload: { record } };
}

function delivery(contents = body, signingSecret = secret) {
  const local = {
    ...destination,
    appId: source.appId,
    installationId: peerState.destinationInstallation,
    peerEndpoint: `https://${peerState.destinationInstallation}.webtrigger.atlassian.app${path}`,
  };
  const key = keys(
    secret,
    source,
    local,
    connection,
    metadata.generation,
    "delivery",
  );
  const fields = requestFields(source, local, metadata, contents, local);
  const signer = keys(
    signingSecret,
    source,
    local,
    connection,
    metadata.generation,
    "delivery",
  );
  const headers = encodeHeaders(metadata, sign(signer.request, fields));
  return {
    send: () =>
      onPeer(
        {
          method: "POST",
          path,
          queryParameters: {},
          headers: Object.fromEntries(
            Object.entries(headers).map(([name, value]) => [name, [value]]),
          ),
          body: contents,
        },
        { installContext: `ari:cloud:jira::site/${local.cloudId}` },
      ),
    async expectReply(status: number, replyBody: string) {
      expect(await this.send()).toEqual({
        statusCode: status,
        body: replyBody,
        headers: {
          "Content-Type": ["application/json"],
          "Workdown-Signature": [
            sign(key.response, [...fields, String(status), digest(replyBody)]),
          ],
        },
      });
    },
  };
}

const accepted = (sequence: number) =>
  JSON.stringify({
    outcome: "accepted",
    document: candidate.document,
    updateSequenceNumber: sequence,
  });
const unconfirmed = '{"outcome":"unconfirmed"}';
const rejected = '{"outcome":"rejected"}';
const read = vi.mocked(exchangeStore.read);
const commit = vi.mocked(exchangeStore.compareAndSet);
const readReceipt = vi.mocked(readDeliveryReceipt);
const saveReceipt = vi.mocked(saveDeliveryReceipt);

beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(now);
  peerState.localCloud = destination.cloudId;
  forge.getUrl.mockResolvedValue(
    `https://${peerState.destinationInstallation}.webtrigger.atlassian.app${path}`,
  );
  forge.readEntity.mockResolvedValue(lifecycle());
  forge.getSecret.mockResolvedValue(secret);
  commit.mockResolvedValue(true);
});

it.each([
  "revision",
  "readiness",
  "generation",
  "descriptor",
  "secret",
  "signature",
  "nonce",
])(
  "hides a delivery with unavailable %s before touching delivery storage",
  async (reason) => {
    if (reason === "revision")
      forge.readEntity.mockResolvedValue(lifecycle(active, ""));
    if (reason === "readiness")
      forge.readEntity.mockResolvedValue(
        lifecycle({ ...active, readiness: "unconfirmed" }),
      );
    if (reason === "generation")
      forge.readEntity.mockResolvedValue(
        lifecycle({ ...active, credentialGeneration: 2 }),
      );
    if (reason === "descriptor")
      forge.readEntity.mockResolvedValue(
        lifecycle({ ...active, peerEndpoint: "" }),
      );
    if (reason === "secret") forge.getSecret.mockResolvedValue(undefined);
    if (reason === "nonce")
      forge.set.mockRejectedValue(new Error("nonce already claimed"));
    const request = delivery(
      body,
      reason === "signature"
        ? Buffer.alloc(32, 2).toString("base64url")
        : secret,
    );
    expect(await request.send()).toEqual(hiddenPeer);
    // The nonce is claimed only once the request authenticates, so only the
    // "nonce" case (a failed claim) reaches that write.
    expect(forge.set).toHaveBeenCalledTimes(reason === "nonce" ? 1 : 0);
    expect(readReceipt).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
  },
);

it.each([
  ["malformed JSON", "{"],
  ["wrong operation", body.replace('"deliver"', '"ready"')],
  ["extra field", `${body.slice(0, -1)},"extra":true}`],
  ["duplicate field", `${body.slice(0, -1)},"updateSequenceNumber":12}`],
  [
    "non-string document",
    JSON.stringify({ operation: "deliver", ...candidate, document: 1 }),
  ],
  [
    "non-string Workdown",
    JSON.stringify({ operation: "deliver", ...candidate, workdown: null }),
  ],
  [
    "foreign document",
    JSON.stringify({
      operation: "deliver",
      ...candidate,
      document: `ari:cloud:jira:${destination.cloudId}:issue/10042`,
    }),
  ],
  [
    "missing sequence",
    JSON.stringify({
      operation: "deliver",
      document: candidate.document,
      workdown: candidate.workdown,
      extra: true,
    }),
  ],
  [
    "fractional sequence",
    JSON.stringify({
      operation: "deliver",
      ...candidate,
      updateSequenceNumber: 1.5,
    }),
  ],
  [
    "string sequence",
    JSON.stringify({
      operation: "deliver",
      ...candidate,
      updateSequenceNumber: "12",
    }),
  ],
  [
    "invalid sequence",
    JSON.stringify({
      operation: "deliver",
      ...candidate,
      updateSequenceNumber: 0,
    }),
  ],
])(
  "signs a refusal for %s after claiming the nonce",
  async (_label, contents) => {
    await delivery(contents).expectReply(409, rejected);
    expect(forge.set).toHaveBeenCalledOnce();
    expect(readReceipt).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
  },
);

it.each([
  ["matching", receipt, 200, accepted(14)],
  ["conflicting", { ...receipt, digest: "other" }, 409, rejected],
  ["expired at the boundary", { ...receipt, expiresAt: now }, 409, rejected],
] as const)(
  "handles a %s receipt without reading retention",
  async (_label, existing, status, reply) => {
    readReceipt.mockResolvedValue(existing);
    await delivery().expectReply(status, reply);
    expect(read).not.toHaveBeenCalled();
    expect(forge.enqueue).not.toHaveBeenCalled();
  },
);

it.each([false, true])(
  "returns unconfirmed on revision change (receipt present: %s)",
  async (existing) => {
    if (existing) readReceipt.mockResolvedValue(receipt);
    forge.readEntity.mockResolvedValueOnce(lifecycle());
    if (existing) forge.readEntity.mockResolvedValueOnce(lifecycle());
    forge.readEntity.mockResolvedValue(lifecycle(active, "replaced"));
    await delivery().expectReply(503, unconfirmed);
    expect(read).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
  },
);

it.each([12, 14])(
  "records a receipt without rewriting retention at sequence %i",
  async (sequence) => {
    read.mockResolvedValue({
      ...candidate,
      updateSequenceNumber: sequence,
      revision: "retained",
    });
    await delivery().expectReply(200, accepted(sequence));
    expect(saveReceipt).toHaveBeenCalledExactlyOnceWith(
      fence,
      metadata.operationId,
      {
        digest: digest(body),
        sequence,
        expiresAt: now + 87_000_000,
      },
      storageKey,
      "retained",
      candidate.document,
    );
    expect(commit).not.toHaveBeenCalled();
    expect(forge.enqueue).not.toHaveBeenCalled();
  },
);

it.each([
  [
    "invalid retention",
    { ...candidate, updateSequenceNumber: 0 },
    503,
    unconfirmed,
  ],
  ["missing retained revision", candidate, 503, unconfirmed],
  [
    "same sequence with different Workdown",
    {
      ...candidate,
      workdown: candidate.workdown.replaceAll(
        "Publish partner availability",
        "Publish partner updates",
      ),
    },
    409,
    rejected,
  ],
] as const)("does not write on %s", async (_label, current, status, reply) => {
  read.mockResolvedValue(current);
  await delivery().expectReply(status, reply);
  expect(saveReceipt).not.toHaveBeenCalled();
  expect(commit).not.toHaveBeenCalled();
});

it.each(["new", "newer", "retried", "enqueue failure"])(
  "accepts %s retention after a durable write",
  async (scenario) => {
    if (scenario === "newer")
      read.mockResolvedValue({
        ...candidate,
        updateSequenceNumber: 11,
        revision: "retained",
      });
    if (scenario === "retried") commit.mockResolvedValueOnce(false);
    if (scenario === "enqueue failure")
      forge.enqueue.mockRejectedValue(new Error("queue unavailable"));
    await delivery().expectReply(200, accepted(12));
    expect(commit).toHaveBeenCalledTimes(scenario === "retried" ? 2 : 1);
    expect(forge.enqueue).toHaveBeenCalledExactlyOnceWith({
      body: {
        connection,
        document: candidate.document,
        sequence: 12,
        stage: "ingestion",
      },
      concurrency: {
        key: JSON.stringify([connection, candidate.document]),
        limit: 1,
      },
    });
    expect(commit).toHaveBeenCalledBefore(forge.enqueue);
  },
);

it.each(["retention", "receipt"])(
  "observes a durable receipt after an uncertain %s write",
  async (stage) => {
    if (stage === "retention")
      commit.mockRejectedValueOnce(new Error("commit uncertain"));
    else {
      read.mockResolvedValue({ ...candidate, revision: "retained" });
      saveReceipt.mockRejectedValueOnce(new Error("receipt uncertain"));
    }
    readReceipt
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ ...receipt, sequence: 12 });
    await delivery().expectReply(200, accepted(12));
    // Observing the receipt means the uncertain write is not repeated.
    expect(stage === "retention" ? commit : saveReceipt).toHaveBeenCalledOnce();
    expect(forge.enqueue).not.toHaveBeenCalled();
  },
);

// Mirrors the three-attempt retention loop in src/exchange/peer-delivery.ts.
const retentionAttempts = 3;

it.each([
  ["contention", () => commit.mockResolvedValue(false)],
  [
    "write failure",
    () => commit.mockRejectedValue(new Error("write unavailable")),
  ],
])(
  "returns unconfirmed after %s exhausts the retention attempts",
  async (_reason, arrange) => {
    arrange();
    await delivery().expectReply(503, unconfirmed);
    expect(commit).toHaveBeenCalledTimes(retentionAttempts);
    expect(forge.enqueue).not.toHaveBeenCalled();
  },
);

it.each([
  [
    "receipt read failure",
    () => readReceipt.mockRejectedValue(new Error("receipt read unavailable")),
  ],
  [
    "retention read failure",
    () => read.mockRejectedValue(new Error("retention read unavailable")),
  ],
])("returns unconfirmed on %s without writing", async (_reason, arrange) => {
  arrange();
  await delivery().expectReply(503, unconfirmed);
  expect(commit).not.toHaveBeenCalled();
  expect(forge.enqueue).not.toHaveBeenCalled();
});

it("acknowledges an older delivery even when the retained Workdown differs", async () => {
  // Only the same sequence with different bytes is refused; stale input
  // acknowledges the newer retained sequence.
  read.mockResolvedValue({
    ...candidate,
    updateSequenceNumber: 14,
    workdown: candidate.workdown.replaceAll(
      "Publish partner availability",
      "Publish partner updates",
    ),
    revision: "retained",
  });
  await delivery().expectReply(200, accepted(14));
  expect(saveReceipt).toHaveBeenCalledOnce();
  expect(commit).not.toHaveBeenCalled();
});
