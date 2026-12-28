import { ok } from "@forge-ahead/errors";
import { afterEach, describe, expect, it, vi } from "vitest";
import { graphExternalId } from "../support/exchange-keys";
import {
  destination,
  destinationEndpoint,
  endpoint,
  failure,
  forge,
  invitePeer,
  jiraAdmin,
  onJiraChange,
  onPeer,
  onRetry,
  peerState,
  rpc,
  rpcResult,
  sourceCloud,
  transferDocument,
  transferWorkdown,
  transportPeer,
  webhookConfiguration,
} from "./peer-harness";

it("replays the original signed delivery receipt after a newer Workdown is retained", async () => {
  const peer = await invitePeer();
  await peer.accept();
  peerState.localCloud = sourceCloud;
  const { sendPeerDelivery } = await import("../../src/exchange/peer-delivery");
  const binding = {
    connection: peer.invitation.connectionId,
    cloudId: sourceCloud,
  };
  const send = (updateSequenceNumber: number, operationId: string) =>
    sendPeerDelivery(
      {
        document: transferDocument,
        workdown: transferWorkdown(),
        updateSequenceNumber,
        peerDelivery: { operationId, startedAt: Date.now() },
      },
      binding,
    );
  const firstOperation = "11111111-1111-4111-8111-000000000046";
  const original = await send(12, firstOperation);
  expect(original).toEqual(ok(12));
  expect(await send(14, "11111111-1111-4111-8111-000000000047")).toEqual(
    ok(14),
  );
  forge.enqueue.mockClear();
  expect(await send(12, firstOperation)).toEqual(original);
  expect(forge.enqueue).toHaveBeenCalledExactlyOnceWith({
    body: {
      connection: binding.connection,
      document: transferDocument,
      sequence: 14,
      stage: "ingestion",
    },
    concurrency: {
      key: JSON.stringify([binding.connection, transferDocument]),
      limit: 1,
    },
  });
  expect(await send(12, "11111111-1111-4111-8111-000000000048")).toEqual(
    ok(14),
  );
  expect(forge.enqueue).toHaveBeenCalledTimes(2);
  expect(forge.enqueue.mock.calls[1]).toEqual(forge.enqueue.mock.calls[0]);
});

const publicationNow = Date.parse("2026-12-03T15:22:32.000Z");
const peerPath = "/public/synthetic-destination";
const siteContext = () => ({
  installContext: `ari:cloud:jira::site/${peerState.localCloud}`,
});
const setClock = (at: number) => vi.spyOn(Date, "now").mockReturnValue(at);
const restoreClock = () => vi.spyOn(Date, "now").mockRestore();

// Destination-side fixture: an active incoming Connection from the Source,
// with in-memory storage and secrets, optionally with a webhook configured.
async function givenIncomingPeer(webhook: "unconfigured" | "configured") {
  setClock(publicationNow);
  jiraAdmin(false);
  peerState.localCloud = destination.cloudId;
  const connection = "77777777-7777-4777-8777-777777777777";
  const document = transferDocument;
  const workdown = transferWorkdown();
  peerState.destinationInstallation = "88888888-8888-4888-8888-888888888888";
  const storage = new Map<string, unknown>();
  storage.set(connection, {
    revision: "current",
    payload: {
      record: {
        connectionId: connection,
        direction: "incoming",
        state: "active",
        readiness: "confirmed",
        credentialGeneration: 1,
        invitationExpiresAt: "2026-12-24T00:00:00.000Z",
        peer: {
          cloudId: sourceCloud,
          environmentId: "33333333-3333-4333-8333-333333333333",
          installationId: "66666666-6666-4666-8666-666666666666",
        },
        peerEndpoint: endpoint,
      },
    },
  });
  forge.getUrl.mockResolvedValue(
    `https://88888888-8888-4888-8888-888888888888.webtrigger.atlassian.app${peerPath}`,
  );
  const secrets = new Map<string, unknown>();
  forge.getSecret.mockImplementation(
    async (key) =>
      secrets.get(key) ??
      (key.endsWith(":operational")
        ? Buffer.alloc(32, 1).toString("base64url")
        : undefined),
  );
  forge.setSecret.mockImplementation(async (key, value) => {
    secrets.set(key, value);
  });
  forge.deleteSecret.mockImplementation(async (key) => {
    secrets.delete(key);
  });
  forge.readEntity.mockImplementation(async (key) => storage.get(key));
  let loseAcknowledgment = false;
  forge.transact.mockImplementation(() => {
    const writes = new Map<string, unknown>();
    const tx = {
      check: () => tx,
      set: (key: string, value: unknown) => {
        writes.set(key, value);
        return tx;
      },
      execute: async () => {
        for (const [key, value] of writes) storage.set(key, value);
        if (loseAcknowledgment) {
          loseAcknowledgment = false;
          throw new Error("retention acknowledgment lost");
        }
      },
    };
    return tx;
  });
  // The critical configuration audit needs the real clock; restore the
  // scenario clock afterward.
  const configure = async (
    configuration: typeof webhookConfiguration | null,
    resumeAt: number,
  ) => {
    restoreClock();
    jiraAdmin();
    try {
      expect(await rpc("webhooks.set", { connection, configuration })).toEqual({
        connection,
        configured: configuration !== null,
      });
    } finally {
      jiraAdmin(false);
      setClock(resumeAt);
    }
  };
  if (webhook === "configured") {
    await configure(webhookConfiguration, publicationNow);
    transportPeer.raw(webhookConfiguration.url, {
      status: 429,
      headers: { "Retry-After": "60" },
    });
  }
  return {
    connection,
    document,
    workdown,
    configure,
    loseNextWriteAcknowledgment: () => {
      loseAcknowledgment = true;
    },
  };
}
type IncomingPeer = Awaited<ReturnType<typeof givenIncomingPeer>>;

const deliverSigned = ({ connection, document, workdown }: IncomingPeer) =>
  onPeer(
    {
      method: "POST",
      path: peerPath,
      queryParameters: {},
      headers: {
        "Content-Type": ["application/json"],
        "Workdown-Version": ["1"],
        "Workdown-Connection-Id": [connection],
        "Workdown-Generation": ["1"],
        "Workdown-Operation-Id": ["11111111-1111-4111-8111-000000000046"],
        "Workdown-Nonce": ["aaaaaaaa-aaaa-4aaa-8aaa-000000000046"],
        "Workdown-Timestamp": ["2026-12-03T15:22:32.000Z"],
        "Workdown-Signature": ["sw85rQxelPehlaqei6tZCMAXHJ3rFraGyAWnoWGlk8w"],
      },
      body: JSON.stringify({
        operation: "deliver",
        document,
        updateSequenceNumber: 12,
        workdown,
      }),
    },
    siteContext(),
  );

const runRetry = (
  { connection, document }: IncomingPeer,
  stage: "ingestion" | "notification",
  eventId: string,
) =>
  onRetry(
    {
      queueName: "workdown-retries",
      jobId: "synthetic-job",
      eventId,
      body: { connection, document, sequence: 12, stage },
    },
    siteContext(),
  );

// Runs the queued ingestion with the Graph accepting the document.
async function ingestAccepted(peer: IncomingPeer) {
  forge.get.mockImplementation(async (key) =>
    key === `workdown-graph:${peerState.localCloud}:development-loopback`
      ? "synthetic-twg-connector"
      : undefined,
  );
  forge.setObjects.mockResolvedValue({
    success: true,
    results: {
      accepted: [
        {
          entityType: "atlassian:document",
          entityId: { id: graphExternalId(peer.connection, peer.document) },
        },
      ],
    },
  });
  await runRetry(peer, "ingestion", "synthetic-event");
}

const publicationStatus = async ({ connection, document }: IncomingPeer) =>
  rpc("publication.status", { connection, document });
const notice = async (peer: IncomingPeer) =>
  (await publicationStatus(peer)).notification;

const assertWebhookPost = (
  { connection, document }: IncomingPeer,
  call: number,
  config: typeof webhookConfiguration,
) => {
  const request = transportPeer.requests[call];
  if (!request) throw new Error(`Missing webhook request at index ${call}`);
  expect(request).toMatchObject({ url: config.url, method: "POST" });
  expect(request.headers.get("X-Automation-Webhook-Token")).toBe(
    config.webhookSecret,
  );
  expect(request.headers.get("Content-Type")).toBe("application/json");
  expect(JSON.parse(request.body)).toEqual({
    connection,
    document,
    updateSequenceNumber: 12,
  });
};

describe("a signed peer publication on the Destination", () => {
  afterEach(restoreClock);

  it("acknowledges a committed peer delivery even when retention loses its acknowledgment", async () => {
    const peer = await givenIncomingPeer("unconfigured");
    peer.loseNextWriteAcknowledgment();

    const response = await deliverSigned(peer);
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body ?? "null")).toEqual({
      outcome: "accepted",
      document: peer.document,
      updateSequenceNumber: 12,
    });
    expect(forge.enqueue).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        body: {
          connection: peer.connection,
          document: peer.document,
          sequence: 12,
          stage: "ingestion",
        },
      }),
    );
    expect(await deliverSigned(peer)).toEqual(response);
    expect(forge.enqueue).toHaveBeenCalledTimes(2);
    expect(forge.enqueue.mock.calls[1]).toEqual(forge.enqueue.mock.calls[0]);
    await ingestAccepted(peer);
    await runRetry(peer, "ingestion", "duplicate-event");
    expect(forge.setObjects).toHaveBeenCalledOnce();
    expect(await publicationStatus(peer)).toMatchObject({
      publishedSequence: 12,
      ingestion: { state: "succeeded", attempts: 1 },
    });
    forge.enqueue.mockClear();
    expect(await deliverSigned(peer)).toEqual(response);
    expect(forge.enqueue).not.toHaveBeenCalled();
  });

  it("re-drives pending ingestion when the first queue submission fails and the delivery is replayed", async () => {
    const peer = await givenIncomingPeer("unconfigured");
    forge.enqueue.mockRejectedValueOnce(new Error("queue unavailable"));

    const response = await deliverSigned(peer);
    expect(response.statusCode).toBe(200);
    expect(await deliverSigned(peer)).toEqual(response);
    expect(await publicationStatus(peer)).toMatchObject({
      retainedSequence: 12,
      publishedSequence: null,
      ingestion: { state: "pending", sequence: 12 },
    });
    expect(forge.enqueue).toHaveBeenCalledTimes(2);
    expect(forge.enqueue).toHaveBeenLastCalledWith({
      body: {
        connection: peer.connection,
        document: peer.document,
        sequence: 12,
        stage: "ingestion",
      },
      concurrency: {
        key: JSON.stringify([peer.connection, peer.document]),
        limit: 1,
      },
    });
    await ingestAccepted(peer);
    expect(await publicationStatus(peer)).toMatchObject({
      publishedSequence: 12,
    });
  });

  it("does not requeue ingestion stopped by a Graph refusal", async () => {
    const peer = await givenIncomingPeer("unconfigured");
    const response = await deliverSigned(peer);
    forge.get.mockResolvedValue("synthetic-twg-connector");
    forge.setObjects.mockResolvedValueOnce({
      success: false,
      originalError: { status: 403 },
    });
    await runRetry(peer, "ingestion", "refused-event");
    expect(await publicationStatus(peer)).toMatchObject({
      publishedSequence: null,
      ingestion: { state: "failed", lastFailure: "authorization" },
    });
    forge.enqueue.mockClear();
    expect(await deliverSigned(peer)).toEqual(response);
    expect(forge.enqueue).not.toHaveBeenCalled();
  });

  it("accepts the delivery, queues ingestion, and returns a signed receipt", async () => {
    const peer = await givenIncomingPeer("unconfigured");
    const response = await deliverSigned(peer);
    expect(response.statusCode).toBe(200);
    expect(forge.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        body: {
          connection: peer.connection,
          document: peer.document,
          sequence: 12,
          stage: "ingestion",
        },
      }),
    );
    expect(response.headers?.["Workdown-Signature"]).toEqual([
      "683-q-gA7Pq02LZkygWmAsIw3OaG97HqrScr2g0MKJo",
    ]);
    expect(JSON.parse(response.body ?? "null")).toEqual({
      outcome: "accepted",
      document: peer.document,
      updateSequenceNumber: 12,
    });
  });

  it("serves and audits retained Workdown locally for a non-admin before ingestion", async () => {
    const peer = await givenIncomingPeer("unconfigured");
    await deliverSigned(peer);
    const { connection, document, workdown } = peer;
    transportPeer.disconnect(endpoint);
    expect(await rpc("document.get", { connection, document })).toEqual({
      connection,
      document,
      workdown,
      updateSequenceNumber: 12,
      loopback: false,
    });
    expect(forge.audit).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        event: expect.objectContaining({
          type: "com.workdown.resource.resolved",
          data: expect.objectContaining({
            method: "document.get",
            target: {
              kind: "retained-document",
              location: "peer-source",
              connectionId: connection,
              documentId: document,
            },
          }),
        }),
      }),
      expect.anything(),
    );
    expect(JSON.stringify(forge.audit.mock.calls)).not.toContain(
      "Publish partner availability",
    );
    expect(transportPeer.requests).toHaveLength(0);
  });

  it("publishes the delivered document to the Graph and records the sequence", async () => {
    const peer = await givenIncomingPeer("unconfigured");
    await deliverSigned(peer);
    await ingestAccepted(peer);
    expect(forge.setObjects).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionId: "synthetic-twg-connector",
        objects: [
          expect.objectContaining({
            id: graphExternalId(peer.connection, peer.document),
            updateSequenceNumber: 12,
          }),
        ],
      }),
    );
    expect(await publicationStatus(peer)).toMatchObject({
      loopback: false,
      publishedSequence: 12,
    });
  });

  it("reports notification disabled and sends no webhook when none is configured", async () => {
    const peer = await givenIncomingPeer("unconfigured");
    await deliverSigned(peer);
    await ingestAccepted(peer);
    expect(await notice(peer)).toMatchObject({ state: "disabled" });
    expect(transportPeer.requests).toHaveLength(0);
  });

  it("posts the configured webhook and schedules a retry after a rate limit", async () => {
    const peer = await givenIncomingPeer("configured");
    await deliverSigned(peer);
    await ingestAccepted(peer);
    assertWebhookPost(peer, 0, webhookConfiguration);
    expect(await notice(peer)).toMatchObject({
      state: "retrying",
      lastFailure: "rate-limited",
    });
    expect(forge.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        body: {
          connection: peer.connection,
          document: peer.document,
          sequence: 12,
          stage: "notification",
          handoffId: expect.any(String),
        },
        delayInSeconds: 60,
      }),
    );
  });

  describe("when the webhook is reconfigured while a notification retries", () => {
    async function rateLimited() {
      const peer = await givenIncomingPeer("configured");
      await deliverSigned(peer);
      await ingestAccepted(peer);
      return peer;
    }
    const retryAt = Date.parse("2026-12-03T15:23:32.000Z");
    const retryNotification = async (peer: IncomingPeer, target?: string) => {
      if (target) transportPeer.raw(target, { status: 204 });
      await runRetry(peer, "notification", "synthetic-retry");
    };

    it("sends the retry to the replacement webhook and succeeds", async () => {
      const peer = await rateLimited();
      const replacement = {
        url: webhookConfiguration.url.replace(/2$/, "3"),
        webhookSecret: "synthetic-replacement",
      };
      await peer.configure(replacement, retryAt);
      await retryNotification(peer, replacement.url);
      expect(forge.setObjects).toHaveBeenCalledOnce();
      expect(transportPeer.requests).toHaveLength(2);
      assertWebhookPost(peer, 1, replacement);
      expect(await notice(peer)).toMatchObject({
        state: "succeeded",
        lastSuccessfulSequence: 12,
      });
    });

    it("sends nothing and reports disabled once the webhook is removed", async () => {
      const peer = await rateLimited();
      await peer.configure(null, retryAt);
      await retryNotification(peer);
      expect(forge.setObjects).toHaveBeenCalledOnce();
      expect(transportPeer.requests).toHaveLength(1);
      expect(await notice(peer)).toMatchObject({ state: "disabled" });
    });
  });
});

it("recovers a lost delivery acknowledgment and retains a later Jira update", async () => {
  let dropped = false;
  const { invitation, imported, accept, acceptResult } = await invitePeer({
    afterReceive(operation, status) {
      if (operation === "deliver" && !dropped) {
        expect(status).toBe(200);
        dropped = true;
        throw new Error("Synthetic lost acknowledgement");
      }
    },
  });
  expect(imported.state).toBe("pending");
  const acceptance = await accept();
  expect(acceptance).toMatchObject({
    direction: "incoming",
    state: "active",
    readiness: "confirmed",
    credentialGeneration: 1,
  });
  expect(JSON.stringify(acceptance)).not.toContain(invitation.bootstrapSecret);
  expect(JSON.stringify(acceptance)).not.toContain("webtrigger.atlassian.app");
  expect(await failure(acceptResult())).toMatchObject({
    kind: "rpc",
    code: -32016,
  });
  const connection = invitation.connectionId;
  peerState.localCloud = sourceCloud;
  let summary = "Shared subject";
  vi.stubGlobal("fetch", async (url: string) => {
    const path = new URL(url).pathname;
    if (path.endsWith("/myself"))
      return Response.json({
        accountId: "admin",
        active: true,
        accountType: "atlassian",
      });
    if (path.endsWith("/mypermissions"))
      return Response.json({
        permissions: { ADMINISTER_PROJECTS: { havePermission: true } },
      });
    if (path.endsWith("/field/search"))
      return Response.json({
        startAt: 0,
        total: 0,
        isLast: true,
        values: [],
      });
    if (path.endsWith("/serverInfo"))
      return Response.json({ baseUrl: "https://source.example.com" });
    if (path.endsWith("/search/jql"))
      return Response.json({ isLast: true, issues: [] });
    if (path.includes("/issue/"))
      return Response.json({
        id: "10042",
        key: "DEMO-42",
        fields: {
          summary,
          issuetype: { name: "Epic", hierarchyLevel: 1 },
          updated: "2026-11-15T10:30:00.000Z",
          description: null,
          security: null,
          project: { id: "10000", simplified: false },
          status: null,
          resolution: null,
          priority: null,
          labels: [],
          created: null,
          duedate: null,
        },
      });
    throw Error("Unexpected Jira request");
  });
  expect(
    await failure(
      rpcResult("exchange.start", {
        connection,
        profile: "jira-epic",
        issue: "DEMO-42",
      }),
    ),
  ).toMatchObject({ kind: "rpc", code: -32011 });
  expect(dropped).toBe(true);
  expect(
    await rpc("exchange.status", {
      connection,
      document: transferDocument,
    }),
  ).toMatchObject({ loopback: false, delivery: { state: "retrying" } });
  for (const method of ["exchange.start", "exchange.status"]) {
    expect(forge.audit).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        event: expect.objectContaining({
          type: "com.workdown.resource.resolved",
          data: expect.objectContaining({
            method,
            target: {
              kind: "exchange",
              location: "peer-destination",
              connectionId: connection,
              subjectId: transferDocument,
            },
          }),
        }),
      }),
      expect.anything(),
    );
  }
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10_000);
  try {
    const scheduled = forge.enqueue.mock.calls.find(
      ([event]) => event.body.stage === "delivery",
    )?.[0];
    expect(scheduled).toBeDefined();
    await onRetry(
      {
        queueName: "workdown-retries",
        jobId: "synthetic-job",
        eventId: "synthetic-delivery",
        body: scheduled.body,
      },
      { installContext: `ari:cloud:jira::site/${peerState.localCloud}` },
    );
    expect(
      await rpc("exchange.status", {
        connection,
        document: transferDocument,
      }),
    ).toMatchObject({
      loopback: false,
      delivery: {
        state: "succeeded",
        lastSuccessfulSequence: 1,
        attempts: 2,
      },
    });
  } finally {
    vi.mocked(Date.now).mockRestore();
  }
  const sends = transportPeer.requests.filter(
    ({ body }) => JSON.parse(body).operation === "deliver",
  );
  expect(sends).toMatchObject([
    { url: destinationEndpoint, method: "POST" },
    { url: destinationEndpoint, method: "POST" },
  ]);
  const [first, retry] = sends;
  if (!first || !retry) throw new Error("Missing delivery attempts");
  expect(retry.body).toBe(first.body);
  expect(retry.headers.get("workdown-operation-id")).toBe(
    first.headers.get("workdown-operation-id"),
  );
  expect(retry.headers.get("workdown-nonce")).not.toBe(
    first.headers.get("workdown-nonce"),
  );
  expect(
    forge.enqueue.mock.calls.filter(
      ([event]) => event.body.stage === "ingestion",
    ),
  ).toHaveLength(2);
  peerState.localCloud = destination.cloudId;
  const read = { connection, document: transferDocument };
  expect(await rpc("document.get", read)).toMatchObject({
    loopback: false,
    updateSequenceNumber: 1,
  });
  summary = "Updated shared subject";
  peerState.localCloud = sourceCloud;
  await onJiraChange(
    { eventType: "avi:jira:updated:issue", issue: { id: "10042" } },
    { installContext: `ari:cloud:jira::site/${peerState.localCloud}` },
  );
  peerState.localCloud = destination.cloudId;
  expect(await rpc("document.get", read)).toMatchObject({
    updateSequenceNumber: 2,
    workdown: expect.stringContaining(summary),
  });
});

const originalConnector = "original-connector";
const pendingWithdrawal = {
  storage: { state: "pending" },
  twg: { state: "pending" },
};

async function withdrawalFixture() {
  const { invitation, accept, localStore } = await invitePeer();
  await accept();
  const connection = invitation.connectionId;
  const read = { connection, document: transferDocument };
  peerState.localCloud = sourceCloud;
  const { sendPeerDelivery } = await import("../../src/exchange/peer-delivery");
  expect(
    await sendPeerDelivery(
      {
        document: transferDocument,
        workdown: transferWorkdown(),
        updateSequenceNumber: 1,
        peerDelivery: {
          operationId: crypto.randomUUID(),
          startedAt: Date.now(),
        },
      },
      { connection, cloudId: sourceCloud },
    ),
  ).toEqual(ok(1));
  peerState.localCloud = destination.cloudId;
  const externalId = graphExternalId(connection, transferDocument);
  const accepted = {
    success: true,
    results: {
      accepted: [
        { entityType: "atlassian:document", entityId: { id: externalId } },
      ],
    },
  };
  const body = { kind: "withdrawal", connectionId: connection };
  const consume = (
    body: Parameters<typeof onRetry>[0]["body"],
    eventId: string,
    jobId = eventId,
  ) =>
    onRetry(
      { body, queueName: "workdown-retries", jobId, eventId },
      { installContext: `ari:cloud:jira::site/${peerState.localCloud}` },
    );
  const cleanup = () => consume(body, "withdrawal", "synthetic-job");
  const revoke = async () =>
    rpc("connections.revoke", { connectionId: connection });
  return {
    accepted,
    body,
    cleanup,
    consume,
    revoke,
    inspect: async () => (await revoke()).withdrawal,
    deletion: (connectionId = originalConnector) => ({
      connectionId,
      objectType: "atlassian:document",
      externalIds: [externalId],
    }),
    async ingest() {
      const connectorKey = `workdown-graph:${peerState.localCloud}:development-loopback`;
      localStore().set(connectorKey, originalConnector);
      forge.deleteObjects.mockResolvedValue({ success: true });
      const [job] =
        forge.enqueue.mock.calls.find(
          ([job]) => job.body.stage === "ingestion",
        ) ?? [];
      if (!job) throw new Error("Missing retained delivery ingestion job");
      await consume(job.body, "ingest");
      expect(forge.setObjects).toHaveBeenCalled();
      localStore().set(connectorKey, "replacement-connector");
    },
    async revokeDestination(withdrawal = pendingWithdrawal) {
      jiraAdmin();
      expect(await revoke()).toMatchObject({ state: "revoked", withdrawal });
      expect(forge.enqueue).toHaveBeenCalledWith(
        expect.objectContaining({ body }),
      );
      expect(await failure(rpcResult("document.get", read))).toMatchObject({
        kind: "rpc",
        code: -32010,
      });
    },
    addPublishedConnector(connector: string) {
      const entry = [...localStore()].find(([key]) =>
        key.startsWith("withdrawal-item:"),
      );
      if (!entry) throw new Error("Missing withdrawal inventory item");
      const stored = entry[1] as { payload: { graph: Record<string, number> } };
      stored.payload.graph[connector] = 0;
    },
  };
}

async function atWithdrawalRetry(
  nextAttemptAt: string,
  cleanup: () => Promise<unknown>,
) {
  vi.spyOn(Date, "now").mockReturnValue(Date.parse(nextAttemptAt));
  try {
    await cleanup();
  } finally {
    vi.mocked(Date.now).mockRestore();
  }
}

it("withdraws a single retained delivery without graph publication", async () => {
  const peer = await withdrawalFixture();
  await peer.revokeDestination();
  await peer.cleanup();
  expect(await peer.inspect()).toMatchObject({
    storage: { state: "succeeded" },
    twg: { state: "not-required" },
  });
  expect(forge.deleteObjects).not.toHaveBeenCalled();
});

it("withdraws a published document using its original connector", async () => {
  const peer = await withdrawalFixture();
  forge.setObjects.mockResolvedValue(peer.accepted);
  await peer.ingest();
  await peer.revokeDestination();
  await peer.cleanup();
  expect(forge.deleteObjects).toHaveBeenCalledWith(peer.deletion());
  expect(await peer.inspect()).toMatchObject({
    storage: { state: "succeeded" },
    twg: { state: "succeeded" },
  });
});

it("waits for Retry-After before retrying a rate-limited withdrawal", async () => {
  const peer = await withdrawalFixture();
  forge.setObjects.mockResolvedValue(peer.accepted);
  forge.deleteObjects.mockResolvedValueOnce({
    success: false,
    originalError: { status: 429, headers: { "Retry-After": "60" } },
  });
  await peer.ingest();
  await peer.revokeDestination();
  await peer.cleanup();
  expect(forge.deleteObjects).toHaveBeenCalledWith(peer.deletion());
  const { storage, twg } = await peer.inspect();
  expect(storage.state).toBe("succeeded");
  expect(twg).toMatchObject({ state: "retrying", lastFailure: "rate-limited" });
  expect(forge.enqueue).toHaveBeenLastCalledWith(
    expect.objectContaining({ body: peer.body, delayInSeconds: 60 }),
  );
  await peer.cleanup();
  expect(forge.deleteObjects).toHaveBeenCalledTimes(1);
  await atWithdrawalRetry(twg.nextAttemptAt, peer.cleanup);
  expect(forge.deleteObjects).toHaveBeenCalledTimes(2);
  expect(await peer.inspect()).toMatchObject({
    storage: { state: "succeeded" },
    twg: { state: "succeeded" },
  });
});

it("continues to the next withdrawal target after an authorization failure", async () => {
  const peer = await withdrawalFixture();
  forge.setObjects.mockResolvedValue(peer.accepted);
  await peer.ingest();
  peer.addPublishedConnector("later-connector");
  forge.deleteObjects.mockResolvedValueOnce({
    success: false,
    originalError: { status: 403 },
  });
  await peer.revokeDestination();
  await peer.cleanup();
  expect(forge.deleteObjects).toHaveBeenNthCalledWith(
    1,
    peer.deletion("later-connector"),
  );
  expect((await peer.inspect()).twg).toMatchObject({ state: "pending" });
  await peer.cleanup();
  expect(forge.deleteObjects).toHaveBeenNthCalledWith(2, peer.deletion());
  expect(await peer.inspect()).toMatchObject({
    storage: { state: "succeeded" },
    twg: { state: "failed", lastFailure: "authorization" },
  });
});

it("exhausts the withdrawal retry budget after an uncertain publication", async () => {
  const peer = await withdrawalFixture();
  forge.setObjects.mockResolvedValue({ success: false });
  await peer.ingest();
  await peer.revokeDestination();
  await peer.cleanup();
  expect(forge.deleteObjects).toHaveBeenCalledWith(peer.deletion());
  for (let attempt = 1; attempt < 4; attempt++) {
    const { twg } = await peer.inspect();
    expect(twg).toMatchObject({ state: "retrying", lastFailure: "unknown" });
    await atWithdrawalRetry(twg.nextAttemptAt, peer.cleanup);
  }
  expect(forge.deleteObjects).toHaveBeenCalledTimes(4);
  expect(await peer.inspect()).toMatchObject({
    storage: { state: "succeeded" },
    twg: { state: "exhausted", lastFailure: "unknown" },
  });
});

it("retries withdrawal when ingestion races with revocation", async () => {
  const peer = await withdrawalFixture();
  forge.setObjects.mockImplementationOnce(async () => {
    jiraAdmin();
    peerState.localCloud = sourceCloud;
    const result = await peer.revoke();
    expect(result).toMatchObject({
      state: "revoked",
      revocationNotification: "acknowledged",
    });
    expect(result).not.toHaveProperty("withdrawal");
    peerState.localCloud = destination.cloudId;
    await peer.consume(peer.body, "race");
    return peer.accepted;
  });
  await peer.ingest();
  await peer.revokeDestination({
    storage: { state: "succeeded" },
    twg: { state: "retrying" },
  });
  const { twg } = await peer.inspect();
  await atWithdrawalRetry(twg.nextAttemptAt, peer.cleanup);
  expect(forge.deleteObjects).toHaveBeenCalledTimes(2);
  expect(forge.deleteObjects).toHaveBeenCalledWith(peer.deletion());
  expect(await peer.inspect()).toMatchObject({
    storage: { state: "succeeded" },
    twg: { state: "succeeded" },
  });
});
