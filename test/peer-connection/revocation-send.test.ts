import { afterEach, describe, expect, it, vi } from "vitest";
import { destination, forge } from "./peer-harness";
import {
  acceptAndConfirm,
  connectionsAt,
  invitePendingPeer,
  queuedRevocation,
  requestsFor,
  retryRevocation,
  revoke,
} from "./peer-lifecycle-steps";

afterEach(() => vi.restoreAllMocks());

// Characterizes how the revoking side settles its notification to the peer:
// acknowledged, failed, or still pending with a retry queued.
async function revokedWithPeerOutage() {
  const peer = await invitePendingPeer();
  await acceptAndConfirm(peer);
  forge.peerFetch.mockRejectedValue(new Error("Synthetic outage"));
  expect(await revoke(peer)).toMatchObject({
    state: "revoked",
    revocationNotification: "pending",
  });
  return peer;
}

const notification = async () =>
  (await connectionsAt(destination.cloudId))[0].revocationNotification;

const windowMs = 600_000;

// Freezes the clock at revocation so a test can say exactly how long after it
// the peer's acknowledgment reaches the revoking side.
function revocationClock() {
  const revokedAt = Date.now();
  vi.useFakeTimers({ toFake: ["Date"], now: revokedAt });
  return {
    at: (sinceRevocation: number) =>
      vi.setSystemTime(revokedAt + sinceRevocation),
  };
}

// The peer commits the revocation and replies; the reply is read only after
// the clock has moved on.
function acknowledgeAt(
  clock: ReturnType<typeof revocationClock>,
  sinceRevocation: number,
  loopback = forge.peerFetch.getMockImplementation(),
) {
  forge.peerFetch.mockImplementation(async (...request) => {
    const response = await loopback?.(...request);
    clock.at(sinceRevocation);
    return response;
  });
}

// One millisecond either side of the window, and the boundary itself, which
// already counts as closed.
const arrivals = [
  [windowMs - 1, "acknowledged"],
  [windowMs, "failed"],
  [windowMs + 1, "failed"],
] as const;

describe("revocation notification", () => {
  it("fails at once when its retry cannot be queued", async () => {
    const peer = await invitePendingPeer();
    await acceptAndConfirm(peer);
    forge.enqueue.mockRejectedValue(new Error("Synthetic queue outage"));
    forge.peerFetch.mockRejectedValue(new Error("Synthetic outage"));
    expect(await revoke(peer)).toMatchObject({
      state: "revoked",
      revocationNotification: "failed",
    });
    expect(requestsFor("revoke")).toHaveLength(1);
  });

  it("stays pending with a retry queued when the peer's reply is unsigned", async () => {
    const peer = await invitePendingPeer();
    await acceptAndConfirm(peer);
    forge.peerFetch.mockResolvedValue(
      new Response("Unavailable", { status: 503 }),
    );
    expect(await revoke(peer)).toMatchObject({
      state: "revoked",
      revocationNotification: "pending",
    });
    expect(queuedRevocation().body).toMatchObject({ sends: 1 });
  });

  it("fails a retry once the revocation credential is gone", async () => {
    const peer = await revokedWithPeerOutage();
    const { connectionId } = peer.invitation;
    peer
      .localStore()
      .delete(`secret:peer-connection:v1:${connectionId}:revocation`);
    await retryRevocation(queuedRevocation(), "no-secret");
    expect(await notification()).toBe("failed");
    expect(requestsFor("revoke")).toHaveLength(1);
  });

  it("fails a retry when the local peer endpoint is unavailable", async () => {
    await revokedWithPeerOutage();
    forge.getUrl.mockResolvedValue("https://example.com/not-forge");
    await retryRevocation(queuedRevocation(), "no-binding");
    expect(await notification()).toBe("failed");
    expect(requestsFor("revoke")).toHaveLength(1);
  });

  it("fails a retry that arrives after the notification window", async () => {
    await revokedWithPeerOutage();
    const scheduled = queuedRevocation();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 600_001);
    await retryRevocation(scheduled, "late-window");
    clock.mockRestore();
    expect(await notification()).toBe("failed");
    expect(requestsFor("revoke")).toHaveLength(1);
  });

  it("fails without sending when the window closes while queuing the retry", async () => {
    const peer = await invitePendingPeer();
    await acceptAndConfirm(peer);
    const closeWindow = () =>
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 600_001);
    forge.enqueue.mockImplementation(async () => {
      closeWindow();
      return { jobId: "synthetic-job" };
    });
    forge.peerFetch.mockRejectedValue(new Error("Synthetic outage"));
    await revoke(peer);
    vi.restoreAllMocks();
    expect(await notification()).toBe("failed");
    expect(requestsFor("revoke")).toHaveLength(0);
  });

  it.each(arrivals)(
    "reports a sent revocation acknowledged %ims after revoking as %s",
    async (sinceRevocation, expected) => {
      const peer = await invitePendingPeer();
      await acceptAndConfirm(peer);
      const clock = revocationClock();
      acknowledgeAt(clock, sinceRevocation);
      expect(await revoke(peer)).toMatchObject({
        revocationNotification: expected,
      });
      expect(await notification()).toBe(expected);
    },
  );

  it.each(arrivals)(
    "reports a retried revocation acknowledged %ims after revoking as %s",
    async (sinceRevocation, expected) => {
      const peer = await invitePendingPeer();
      await acceptAndConfirm(peer);
      const loopback = forge.peerFetch.getMockImplementation();
      forge.peerFetch.mockRejectedValue(new Error("Synthetic outage"));
      const clock = revocationClock();
      await revoke(peer);
      clock.at(5_000);
      acknowledgeAt(clock, sinceRevocation, loopback);
      await retryRevocation(queuedRevocation(), "retry");
      expect(await notification()).toBe(expected);
      expect(requestsFor("revoke")).toHaveLength(2);
    },
  );

  it("settles a too-late retried acknowledgment as failed without resending", async () => {
    const peer = await invitePendingPeer();
    await acceptAndConfirm(peer);
    const loopback = forge.peerFetch.getMockImplementation();
    forge.peerFetch.mockRejectedValue(new Error("Synthetic outage"));
    const clock = revocationClock();
    await revoke(peer);
    acknowledgeAt(clock, windowMs, loopback);
    await retryRevocation(queuedRevocation(), "retry");
    await retryRevocation(queuedRevocation(1), "after-window");
    expect(await notification()).toBe("failed");
    expect(requestsFor("revoke")).toHaveLength(2);
  });

  it("does not resend after the peer acknowledged", async () => {
    const peer = await invitePendingPeer();
    await acceptAndConfirm(peer);
    expect(await revoke(peer)).toMatchObject({
      revocationNotification: "acknowledged",
    });
    await retryRevocation(queuedRevocation(), "late");
    expect(requestsFor("revoke")).toHaveLength(1);
    expect(await notification()).toBe("acknowledged");
  });
});
