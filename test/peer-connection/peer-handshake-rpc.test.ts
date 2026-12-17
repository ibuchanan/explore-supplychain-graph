import { afterEach, describe, expect, it, vi } from "vitest";
import {
  destination,
  forge,
  invitePeer,
  onRetry,
  peerState,
  rpc,
  sourceCloud,
  webhookConfiguration,
} from "./peer-harness";

afterEach(() => vi.restoreAllMocks());

type Operation = "accept" | "ready" | "revoke";
type Peer = Awaited<ReturnType<typeof invitePeer>>;

function requestsFor(operation: Operation) {
  return forge.peerFetch.mock.calls.filter(
    ([, init]) => JSON.parse(String(init.body)).operation === operation,
  );
}

function expectRetries(operation: Operation, count: number) {
  const attempts = requestsFor(operation);
  expect(attempts, `${operation} requests`).toHaveLength(count);
  const bodies = attempts.map(([, request]) => request.body);
  expect(new Set(bodies).size, `${operation} body changed on retry`).toBe(1);
  const headers = attempts.map(([, request]) => new Headers(request.headers));
  const ids = headers.map((header) => header.get("workdown-operation-id"));
  const nonces = headers.map((header) => header.get("workdown-nonce"));
  expect(ids).not.toContain(null);
  expect(nonces).not.toContain(null);
  expect(new Set(ids).size, `${operation} operation ID changed on retry`).toBe(
    1,
  );
  expect(new Set(nonces).size, `${operation} reused a nonce`).toBe(count);
}

it.each(["accept", "ready"] as const)(
  "hides a repeated %s nonce instead of returning the operation receipt",
  async (operation) => {
    const peer = await invitePendingPeer();
    await acceptAndConfirm(peer);
    const [request] = requestsFor(operation);
    if (!request) throw new Error(`Missing ${operation} request`);

    const response = await forge.peerFetch(...request);
    expect(response.status).toBe(404);
    expect(await response.text()).toBe("Not found");
    expect(response.headers.has("workdown-signature")).toBe(false);
    await expectSourceReady(peer);
  },
);

function dropAcknowledgmentOnce(target: Operation) {
  let dropped = false;
  return (operation: string, status: number) => {
    if (operation !== target || dropped) return;
    expect(
      status,
      `${target} succeeded before its acknowledgment was lost`,
    ).toBe(200);
    dropped = true;
    throw new Error(`Synthetic lost ${target} acknowledgment`);
  };
}

async function invitePendingPeer(...args: Parameters<typeof invitePeer>) {
  const peer = await invitePeer(...args);
  expect(peer.imported.result.state).toBe("pending");
  return peer;
}

async function acceptAndConfirm({ accept, invitation }: Peer) {
  const { result } = await accept();
  expect(result).toMatchObject({
    direction: "incoming",
    state: "active",
    readiness: "confirmed",
    credentialGeneration: 1,
  });
  expect(JSON.stringify(result)).not.toContain(invitation.bootstrapSecret);
  expect(JSON.stringify(result)).not.toContain("webtrigger.atlassian.app");
  expect(await accept()).toMatchObject({ error: { code: -32016 } });
}

async function connectionsAt(cloud: string) {
  peerState.localCloud = cloud;
  return JSON.parse((await rpc("connections.list", {})).body).result
    .connections;
}

async function expectSourceReady(peer: Peer) {
  expect(await connectionsAt(sourceCloud)).toEqual([
    expect.objectContaining({
      connectionId: peer.invitation.connectionId,
      direction: "outgoing",
      state: "active",
      readiness: "confirmed",
    }),
  ]);
}

async function revoke(peer: Peer, initiator = destination.cloudId) {
  peerState.localCloud = initiator;
  const { result } = JSON.parse(
    (
      await rpc("connections.revoke", {
        connectionId: peer.invitation.connectionId,
      })
    ).body,
  );
  return result;
}

async function expectBothRevoked() {
  for (const cloud of [sourceCloud, destination.cloudId]) {
    expect(await connectionsAt(cloud)).toEqual([
      expect.objectContaining({
        state: "revoked",
        revocationNotification: "acknowledged",
      }),
    ]);
  }
}

function queuedRevocation(index = 0) {
  const scheduled = forge.enqueue.mock.calls.filter(
    ([job]) => job.body.kind === "peer-revocation",
  )[index]?.[0];
  expect(scheduled, `revocation retry ${index + 1} was queued`).toBeDefined();
  return scheduled;
}

function retryRevocation(
  scheduled: ReturnType<typeof queuedRevocation>,
  eventId: string,
) {
  return onRetry(
    { ...scheduled, queueName: "workdown-retries", jobId: "test", eventId },
    { installContext: `ari:cloud:jira::site/${destination.cloudId}` },
  );
}

describe("peer handshake", () => {
  it("audits completion only at installations with confirmed readiness", async () => {
    const peer = await invitePendingPeer({
      afterReceive: dropAcknowledgmentOnce("ready"),
    });
    const completionEvents = () =>
      forge.audit.mock.calls
        .map(([, value]) => value.event)
        .filter((event) => event.type === "com.workdown.connection.completed");
    expect(completionEvents()).toEqual([]);
    expect(await peer.accept()).toMatchObject({ error: { code: -32019 } });
    expect(completionEvents().map((event) => event.data)).toEqual([
      {
        installationId: "66666666-6666-4666-8666-666666666666",
        environment: "33333333-3333-4333-8333-333333333333",
        connectionId: peer.invitation.connectionId,
        direction: "outgoing",
      },
    ]);
    expect((await peer.accept()).result).toMatchObject({
      readiness: "confirmed",
    });
    const [source, replayed, incoming] = completionEvents();
    expect(replayed).toEqual(source);
    expect(incoming?.data.direction).toBe("incoming");
    expect(completionEvents()).toHaveLength(3);
    expect(JSON.stringify(completionEvents())).not.toContain(
      peer.invitation.bootstrapSecret,
    );
  });
  it.each([false, true])(
    "retries an uncertain completion audit without duplicate stored records (committed: %s)",
    async (committed) => {
      const stored = new Map<string, { value: unknown; expireTime: string }>();
      let uncertain = true;
      forge.audit.mockImplementation(async (key, value) => {
        if (value.event.type !== "com.workdown.connection.completed") return;
        const localKey = `${peerState.localCloud}:${key}`;
        if (stored.has(localKey)) throw Error("Already stored");
        if (!uncertain || committed)
          stored.set(localKey, { value, expireTime: value.expiresAt });
        if (uncertain) throw Error("Acknowledgment unavailable");
      });
      forge.readAudit.mockImplementation(async (key) => {
        if (uncertain) throw Error("Read unavailable");
        return stored.get(`${peerState.localCloud}:${key}`);
      });
      const peer = await invitePendingPeer({
        afterReceive: dropAcknowledgmentOnce("ready"),
      });
      expect(await peer.accept()).toMatchObject({ error: { code: -32019 } });
      await expectSourceReady(peer);
      peerState.localCloud = destination.cloudId;
      uncertain = false;
      await acceptAndConfirm(peer);
      expect(stored.size).toBe(2);
    },
  );

  it("confirms both installations with one acceptance and one readiness request", async () => {
    const peer = await invitePendingPeer();
    await acceptAndConfirm(peer);
    expect(requestsFor("accept")).toHaveLength(1);
    expect(requestsFor("ready")).toHaveLength(1);
    await expectSourceReady(peer);
  });

  it.each([
    { operation: "accept", error: -32018, other: "ready" },
    { operation: "ready", error: -32019, other: "accept" },
  ] as const)(
    "recovers a lost $operation acknowledgment without replaying $other",
    async ({ operation, error, other }) => {
      const peer = await invitePendingPeer({
        afterReceive: dropAcknowledgmentOnce(operation),
      });
      expect(await peer.accept()).toMatchObject({ error: { code: error } });
      await acceptAndConfirm(peer);
      expectRetries(operation, 2);
      expect(requestsFor(other)).toHaveLength(1);
      await expectSourceReady(peer);
    },
  );
});

describe("failed peer acceptance", () => {
  it.each([
    {
      reason: "the signed body is altered",
      setup: () => ({ requestBody: (body: string) => `${body} ` }),
    },
    {
      reason: "the source audit write fails",
      setup: () => {
        forge.audit.mockImplementation(async (_key, value) => {
          if (
            peerState.localCloud === sourceCloud &&
            value.event.type === "com.forge-ahead.rpc.attempt" &&
            value.event.data.method === "connections.accept"
          )
            throw new Error("Unavailable");
        });
        return {};
      },
    },
  ])(
    "stops after three acceptance requests when $reason",
    async ({ setup }) => {
      const peer = await invitePendingPeer(setup());
      for (let attempt = 0; attempt < 4; attempt++) {
        expect(await peer.accept()).toMatchObject({ error: { code: -32018 } });
      }
      expect(requestsFor("accept")).toHaveLength(3);
      expect(requestsFor("ready")).toHaveLength(0);
      expect(await connectionsAt(destination.cloudId)).toEqual([
        expect.objectContaining({
          state: "pending",
          acceptanceProgress: "unconfirmed",
        }),
      ]);
      expect(await connectionsAt(sourceCloud)).toEqual([
        expect.objectContaining({ state: "pending", direction: "outgoing" }),
      ]);
    },
  );
});

describe("peer revocation", () => {
  it.each([
    { from: "source", initiator: sourceCloud },
    { from: "destination", initiator: destination.cloudId },
  ])(
    "revokes both installations and retires the Destination credential when initiated from the $from",
    async ({ initiator }) => {
      const peer = await invitePendingPeer();
      await acceptAndConfirm(peer);
      const connection = peer.invitation.connectionId;
      peerState.localCloud = destination.cloudId;
      expect(
        JSON.parse(
          (
            await rpc("webhooks.set", {
              connection,
              configuration: webhookConfiguration,
            })
          ).body,
        ).result,
      ).toEqual({ connection, configured: true });

      expect(await revoke(peer, initiator)).toMatchObject({ state: "revoked" });
      await expectBothRevoked();
      expect(
        peer.localStore().has(`secret:automation-webhook:v1:${connection}`),
      ).toBe(false);
    },
  );

  it("retries failed Destination credential retirement without touching another Connection", async () => {
    const peer = await invitePendingPeer();
    await acceptAndConfirm(peer);
    const connection = peer.invitation.connectionId;
    const key = `automation-webhook:v1:${connection}`;
    const otherKey =
      "automation-webhook:v1:77777777-7777-4777-8777-777777777777";
    peerState.localCloud = destination.cloudId;
    await rpc("webhooks.set", {
      connection,
      configuration: webhookConfiguration,
    });
    peer.localStore().set(`secret:${otherKey}`, webhookConfiguration);
    const deleteSecret = forge.deleteSecret.getMockImplementation();
    forge.deleteSecret.mockImplementation(async (name) => {
      if (name === key) throw new Error("Synthetic secret-store failure");
      await deleteSecret?.(name);
    });

    const warn = vi.spyOn(console, "warn");
    expect(await revoke(peer, sourceCloud)).toMatchObject({ state: "revoked" });
    await expectBothRevoked();
    expect(peer.localStore().has(`secret:${key}`)).toBe(true);
    const { notifyAutomation } = await import(
      "../../src/publication/automation-webhook"
    );
    expect(
      await notifyAutomation({
        jsonrpc: "2.0",
        method: "publication.published",
        params: {
          connection,
          loopback: false,
          document: "synthetic-document",
          updateSequenceNumber: 1,
        },
      }),
    ).toEqual({ value: "disabled" });
    expect(
      JSON.parse((await rpc("webhooks.get", { connection })).body).error,
    ).toMatchObject({ code: -32010 });
    expect(warn.mock.calls.map(([line]) => JSON.parse(line))).toContainEqual(
      expect.objectContaining({
        msg: "workdown.automation.retirement",
        connectionId: connection,
        outcome: "failed",
      }),
    );

    if (!deleteSecret) throw new Error("Missing secret-store fake");
    forge.deleteSecret.mockImplementation(deleteSecret);
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await revoke(peer)).toMatchObject({ state: "revoked" });
      expect(peer.localStore().has(`secret:${key}`)).toBe(false);
      expect(peer.localStore().get(`secret:${otherKey}`)).toEqual(
        webhookConfiguration,
      );
    }
  });

  it("marks an unacknowledged revocation failed after its retry window expires", async () => {
    const peer = await invitePendingPeer();
    await acceptAndConfirm(peer);
    forge.peerFetch.mockRejectedValue(new Error("Synthetic outage"));
    expect(await revoke(peer)).toMatchObject({
      state: "revoked",
      revocationNotification: "pending",
    });
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 600_001);
    try {
      expect(await connectionsAt(destination.cloudId)).toEqual([
        expect.objectContaining({
          state: "revoked",
          revocationNotification: "failed",
        }),
      ]);
      expect(requestsFor("revoke")).toHaveLength(1);
    } finally {
      clock.mockRestore();
    }
  });

  it("exhausts the revocation retry budget without retrying duplicate queue deliveries", async () => {
    const peer = await invitePendingPeer();
    await acceptAndConfirm(peer);
    forge.peerFetch.mockRejectedValue(new Error("Synthetic outage"));
    expect(await revoke(peer)).toMatchObject({
      state: "revoked",
      revocationNotification: "pending",
    });
    for (const [index, delay] of [5, 15, 45].entries()) {
      const scheduled = queuedRevocation(index);
      expect(scheduled.delayInSeconds).toBeGreaterThanOrEqual(delay);
      await retryRevocation(scheduled, String(index));
      await retryRevocation(scheduled, String(index));
      expect(
        requestsFor("revoke"),
        `revocation requests after retry ${index + 1}`,
      ).toHaveLength(index + 2);
    }
    expectRetries("revoke", 4);
    expect(await revoke(peer)).toMatchObject({
      state: "revoked",
      revocationNotification: "failed",
    });
    expect(requestsFor("revoke")).toHaveLength(4);
    expect(await connectionsAt(sourceCloud)).toEqual([
      expect.objectContaining({ state: "active" }),
    ]);
  });

  it("retries revocation when its acknowledgment is lost", async () => {
    const peer = await invitePendingPeer({
      afterReceive: dropAcknowledgmentOnce("revoke"),
    });
    await acceptAndConfirm(peer);
    expect(await revoke(peer)).toMatchObject({
      state: "revoked",
      revocationNotification: "pending",
    });
    await retryRevocation(queuedRevocation(), "retry");
    expectRetries("revoke", 2);
    await expectBothRevoked();
  });

  it("revokes both installations even when acceptance was not confirmed", async () => {
    const peer = await invitePendingPeer({
      afterReceive: dropAcknowledgmentOnce("accept"),
    });
    expect(await peer.accept()).toMatchObject({ error: { code: -32018 } });
    expect(await revoke(peer)).toMatchObject({ state: "revoked" });
    await expectBothRevoked();
  });

  it("rejects a delayed readiness request after the source revokes", async () => {
    const peer = await invitePendingPeer({
      beforeSend(operation) {
        if (operation === "ready" && requestsFor("ready").length === 1)
          throw new Error("Synthetic readiness request lost before arrival");
      },
    });
    expect(await peer.accept()).toMatchObject({ error: { code: -32019 } });
    expect(await revoke(peer, sourceCloud)).toMatchObject({ state: "revoked" });
    const delayed = requestsFor("ready")[0];
    if (!delayed) throw new Error("Missing signed readiness request");
    peerState.localCloud = destination.cloudId;
    expect((await forge.peerFetch(...delayed)).status).toBe(404);
    await expectBothRevoked();
  });
});
