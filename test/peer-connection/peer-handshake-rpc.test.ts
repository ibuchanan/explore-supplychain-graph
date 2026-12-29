import { afterEach, describe, expect, it, vi } from "vitest";
import {
  destination,
  endpoint,
  failure,
  forge,
  peerState,
  rpc,
  rpcResult,
  sourceCloud,
  transportPeer,
  webhookConfiguration,
} from "./peer-harness";
import {
  acceptAndConfirm,
  connectionsAt,
  expectRetries,
  invitePendingPeer,
  type Operation,
  type Peer,
  queuedRevocation,
  requestsFor,
  retryRevocation,
  revoke,
} from "./peer-lifecycle-steps";

afterEach(() => vi.restoreAllMocks());

it.each(["accept", "ready"] as const)(
  "hides a repeated %s nonce instead of returning the operation receipt",
  async (operation) => {
    const peer = await invitePendingPeer();
    await acceptAndConfirm(peer);
    const [request] = requestsFor(operation);
    if (!request) throw new Error(`Missing ${operation} request`);

    const response = await transportPeer.fetch(request.url, request);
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
    expect(await failure(peer.acceptResult())).toMatchObject({
      kind: "rpc",
      code: -32019,
    });
    expect(completionEvents().map((event) => event.data)).toEqual([
      {
        installationId: "66666666-6666-4666-8666-666666666666",
        environment: "33333333-3333-4333-8333-333333333333",
        connectionId: peer.invitation.connectionId,
        direction: "outgoing",
        callPath: "peer",
        authenticationMechanism: "peer-connection",
        changeSummary: "readiness-confirmed",
        actor: {
          kind: "peer-connection",
          id: peer.invitation.connectionId,
          role: "peer",
        },
        networkOrigin: "unavailable",
      },
    ]);
    expect(await peer.accept()).toMatchObject({
      readiness: "confirmed",
    });
    const [source, replayed, incoming] = completionEvents();
    expect(replayed).toEqual(source);
    expect(incoming?.data).toMatchObject({
      direction: "incoming",
      callPath: "web",
    });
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
      expect(await failure(peer.acceptResult())).toMatchObject({
        kind: "rpc",
        code: -32019,
      });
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
      expect(await failure(peer.acceptResult())).toMatchObject({
        kind: "rpc",
        code: error,
      });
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
        expect(await failure(peer.acceptResult())).toMatchObject({
          kind: "rpc",
          code: -32018,
        });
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
        await rpc("webhooks.set", {
          connection,
          configuration: webhookConfiguration,
        }),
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
      await failure(rpcResult("webhooks.get", { connection })),
    ).toMatchObject({
      kind: "rpc",
      code: -32010,
    });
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
    transportPeer.disconnect(endpoint);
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
    transportPeer.disconnect(endpoint);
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
    expect(await failure(peer.acceptResult())).toMatchObject({
      kind: "rpc",
      code: -32018,
    });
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
    expect(await failure(peer.acceptResult())).toMatchObject({
      kind: "rpc",
      code: -32019,
    });
    expect(await revoke(peer, sourceCloud)).toMatchObject({ state: "revoked" });
    const delayed = requestsFor("ready")[0];
    if (!delayed) throw new Error("Missing signed readiness request");
    peerState.localCloud = destination.cloudId;
    expect((await transportPeer.fetch(delayed.url, delayed)).status).toBe(404);
    await expectBothRevoked();
  });
});
