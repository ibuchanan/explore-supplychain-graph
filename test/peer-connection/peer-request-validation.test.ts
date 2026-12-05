import { expect, it, vi } from "vitest";
import { digest } from "../../src/peer-connection/peer-wire";
import {
  enableRealDelivery,
  forge,
  hiddenPeer,
  onPeer,
  peerRequestFixture,
  signedPeerRejection,
  sourceCloud,
  unavailablePeer,
} from "./peer-harness";

it.each([
  ["missing headers", { headers: {} }],
  ["non-POST method", { method: "GET" }],
  ["user path", { userPath: "/extra" }],
  ["query parameters", { queryParameters: { extra: ["1"] } }],
  ["oversized UTF-8 body", { body: "é".repeat(2049) }],
  ["empty body", { body: "" }],
  ["wrong endpoint", { path: "/other" }],
] satisfies [string, Partial<Parameters<typeof onPeer>[0]>][])(
  "hides the peer endpoint for %s before reading state",
  async (_label, patch) => {
    const { request, context } = peerRequestFixture("ready");
    expect(await onPeer({ ...request(), ...patch }, context)).toEqual(
      hiddenPeer,
    );
    expect(forge.readEntity).not.toHaveBeenCalled();
  },
);

it("hides invalid binding, missing lifecycle, and a mismatched lifecycle ID", async () => {
  const { request, context, record, lifecycle } = peerRequestFixture("ready");
  expect(await onPeer(request(), {})).toEqual(hiddenPeer);
  expect(forge.getUrl).not.toHaveBeenCalled();
  forge.readEntity.mockResolvedValueOnce(undefined);
  expect(await onPeer(request(), context)).toEqual(hiddenPeer);
  record.connectionId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  forge.readEntity.mockResolvedValue(lifecycle);
  expect(await onPeer(request(), context)).toEqual(hiddenPeer);
  expect(forge.getSecret).not.toHaveBeenCalled();
});

it("keeps the handshake byte limit even when delivery is enabled", async () => {
  const { request, context, body } = peerRequestFixture("ready");
  enableRealDelivery();
  const atLimit = request(body.padEnd(4096));
  Reflect.deleteProperty(atLimit, "queryParameters");
  expect((await onPeer(atLimit, context)).statusCode).toBe(200);
  forge.getSecret.mockClear();
  expect(await onPeer(request(body.padEnd(4097)), context)).toEqual(hiddenPeer);
  expect(forge.getSecret).not.toHaveBeenCalled();
});

it.each([
  "{",
  "null",
  "{}",
  '{"operation":"ready","extra":true}',
  '{"operation":"ready","operation":"ready"}',
  '{"operation":"revoke","extra":true}',
])("hides invalid operational body %s before secret lookup", async (body) => {
  const { request, context } = peerRequestFixture("ready");
  expect(await onPeer(request(body), context)).toEqual(hiddenPeer);
  expect(forge.getSecret).not.toHaveBeenCalled();
});

it.each([
  ["malformed JSON", () => "{"],
  ["wrong operation", (body: string) => body.replace('"accept"', '"ready"')],
  [
    "duplicate nested member",
    (body: string) =>
      body.replace('"destination":{', '"destination":{"cloudId":"ignored",'),
  ],
] as const)("hides bootstrap payload with %s", async (_label, change) => {
  const { request, context, body } = peerRequestFixture("accept");
  expect(await onPeer(request(change(body)), context)).toEqual(hiddenPeer);
  expect(forge.getSecret).not.toHaveBeenCalled();
});

it("hides bootstrap requests outside the invitation binding or time window", async () => {
  const { request, context, record, now } = peerRequestFixture("accept");
  const peer = record.peer;
  record.peer = { ...peer, cloudId: sourceCloud };
  expect(await onPeer(request(), context)).toEqual(hiddenPeer);
  record.peer = { ...peer, environmentId: sourceCloud };
  expect(await onPeer(request(), context)).toEqual(hiddenPeer);
  record.peer = peer;
  record.invitationExpiresAt = new Date(now).toISOString();
  expect(await onPeer(request(), context)).toEqual(hiddenPeer);
  expect(forge.getSecret).not.toHaveBeenCalled();
});

it.each([
  ["incoming direction", { direction: "incoming" }],
  ["revoked state", { state: "revoked" }],
  ["missing endpoint", { peerEndpoint: undefined }],
  ["unexpected credential generation", { credentialGeneration: 2 }],
] as const)("hides readiness with %s", async (_label, patch) => {
  const { request, context, record } = peerRequestFixture("ready");
  Object.assign(record, patch);
  expect(await onPeer(request(), context)).toEqual(hiddenPeer);
  expect(forge.set).not.toHaveBeenCalled();
});

it("hides unavailable signing material and a failed nonce claim without auditing", async () => {
  const { request, context } = peerRequestFixture("ready");
  forge.getSecret.mockResolvedValueOnce(undefined);
  expect(await onPeer(request(), context)).toEqual(hiddenPeer);
  forge.set.mockRejectedValueOnce(new Error("Nonce already claimed"));
  expect(await onPeer(request(), context)).toEqual(hiddenPeer);
  expect(forge.audit).not.toHaveBeenCalled();
});

it("rejects authenticated readiness while pending or after confirmation without a receipt", async () => {
  const { request, context, record } = peerRequestFixture("ready");
  record.state = "pending";
  expect(await onPeer(request(), context)).toMatchObject(signedPeerRejection);
  record.state = "active";
  record.readiness = "confirmed";
  expect(await onPeer(request(), context)).toMatchObject(signedPeerRejection);
  expect(forge.set).toHaveBeenCalledTimes(2);
  expect(forge.audit).not.toHaveBeenCalled();
});

it("rejects a conflicting readiness receipt, expires it at the boundary, and rechecks active state", async () => {
  const { request, context, receipt, now, lifecycle } =
    peerRequestFixture("ready");
  lifecycle.payload.readied = { ...receipt, digest: digest("different") };
  expect(await onPeer(request(), context)).toMatchObject(signedPeerRejection);
  lifecycle.payload.readied = { ...receipt, committedAt: now - 600_000 };
  expect(await onPeer(request(), context)).toEqual(unavailablePeer);
  lifecycle.payload.readied = receipt;
  forge.readEntity
    .mockResolvedValueOnce(lifecycle)
    .mockResolvedValueOnce(undefined);
  expect(await onPeer(request(), context)).toMatchObject(signedPeerRejection);
  expect(forge.audit).not.toHaveBeenCalled();
});

it("rechecks bootstrap expiry after claiming the nonce and before persisting acceptance", async () => {
  const { request, context, now } = peerRequestFixture("accept");
  forge.set.mockImplementationOnce(async () => {
    vi.setSystemTime(now + 1000);
  });
  expect(await onPeer(request(), context)).toMatchObject(signedPeerRejection);
  expect(forge.audit).not.toHaveBeenCalled();

  const expiredBeforeSecretWrite = peerRequestFixture("accept");
  forge.setSecret.mockImplementationOnce(async () => {
    vi.setSystemTime(expiredBeforeSecretWrite.now + 1000);
  });
  expect(
    await onPeer(
      expiredBeforeSecretWrite.request(),
      expiredBeforeSecretWrite.context,
    ),
  ).toEqual(unavailablePeer);
  expect(expiredBeforeSecretWrite.commit).not.toHaveBeenCalled();
});

it("rejects fresh bootstrap on an active record without a receipt", async () => {
  const { request, context, record } = peerRequestFixture("accept");
  record.state = "active";
  expect(await onPeer(request(), context)).toMatchObject(signedPeerRejection);
  expect(forge.audit).not.toHaveBeenCalled();
});

it.each(["operational", "receipt keys"])(
  "does not commit acceptance on conflicting %s",
  async (conflict) => {
    const { request, context, commit } = peerRequestFixture("accept");
    const writeConflict = new Error("Credential already stored");
    if (conflict === "operational") {
      forge.setSecret.mockRejectedValueOnce(writeConflict);
      forge.getSecret
        .mockResolvedValueOnce(Buffer.alloc(32, 1).toString("base64url"))
        .mockResolvedValueOnce("different");
    } else {
      forge.setSecret
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(writeConflict);
      forge.getSecret
        .mockResolvedValueOnce(Buffer.alloc(32, 1).toString("base64url"))
        .mockResolvedValueOnce({ request: "different", response: "different" });
    }
    const response = await onPeer(request(), context);
    if (conflict === "operational")
      expect(response).toMatchObject(signedPeerRejection);
    else expect(response).toEqual(unavailablePeer);
    expect(commit).not.toHaveBeenCalled();
    expect(forge.deleteSecret).not.toHaveBeenCalled();
    expect(forge.audit).toHaveBeenCalledTimes(1);
  },
);
