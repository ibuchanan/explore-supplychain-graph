import { expect } from "vitest";
import {
  destination,
  forge,
  invitePeer,
  onRetry,
  peerState,
  rpc,
} from "./peer-harness";

// Shared steps for tests that drive a Peer Connection through its lifecycle.

export type Operation = "accept" | "ready" | "revoke";
export type Peer = Awaited<ReturnType<typeof invitePeer>>;

export function requestsFor(operation: Operation) {
  return forge.peerFetch.mock.calls.filter(
    ([, init]) => JSON.parse(String(init.body)).operation === operation,
  );
}

export function expectRetries(operation: Operation, count: number) {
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

export async function invitePendingPeer(
  ...args: Parameters<typeof invitePeer>
) {
  const peer = await invitePeer(...args);
  expect(peer.imported.result.state).toBe("pending");
  return peer;
}

export async function acceptAndConfirm({ accept, invitation }: Peer) {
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

export async function connectionsAt(cloud: string) {
  peerState.localCloud = cloud;
  return JSON.parse((await rpc("connections.list", {})).body).result
    .connections;
}

export async function revoke(peer: Peer, initiator = destination.cloudId) {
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

export function queuedRevocation(index = 0) {
  const scheduled = forge.enqueue.mock.calls.filter(
    ([job]) => job.body.kind === "peer-revocation",
  )[index]?.[0];
  expect(scheduled, `revocation retry ${index + 1} was queued`).toBeDefined();
  return scheduled;
}

export function retryRevocation(
  scheduled: ReturnType<typeof queuedRevocation>,
  eventId: string,
) {
  return onRetry(
    { ...scheduled, queueName: "workdown-retries", jobId: "test", eventId },
    { installContext: `ari:cloud:jira::site/${destination.cloudId}` },
  );
}
