import { describe, expect, it, vi } from "vitest";
import type { Lifecycle } from "../../src/peer-connection/connection-storage";
import {
  decodeHeaders,
  digest,
  keys,
  requestFields,
  sign,
} from "../../src/peer-connection/peer-wire";
import {
  destination,
  destinationEndpoint,
  endpoint,
  forge,
  scriptPeerReply,
  sourceCloud,
  transportPeer,
} from "./peer-harness";

const now = Date.parse("2026-01-01T00:00:00.000Z");
const connectionId = "77777777-7777-4777-8777-777777777777";
const installationId = "99999999-9999-4999-8999-999999999999";
const local = {
  ...destination,
  appId: "55555555-5555-4555-8555-555555555555",
  installationId,
  peerEndpoint: destinationEndpoint,
};
const remote = {
  appId: local.appId,
  cloudId: sourceCloud,
  environmentId: "33333333-3333-4333-8333-333333333333",
  installationId: "66666666-6666-4666-8666-666666666666",
  peerEndpoint: endpoint,
};
const secret = Buffer.alloc(32, 1).toString("base64url");
const progress = {
  operationId: "88888888-8888-4888-8888-888888888888",
  startedAt: now,
  sends: 1,
  digest: digest('{"operation":"ready"}'),
};
const adminContext = {
  installation: {
    cloudId: destination.cloudId,
    apiBase: "https://api.atlassian.com",
  },
  principal: { accountId: "accepting-admin", authorization: "Basic fake" },
  callPath: "resolver",
} as const;
const bootstrapKey = `peer-connection:v1:${connectionId}:bootstrap`;

function fixture(phase: "accept" | "ready" = "accept") {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  const lifecycle: Lifecycle = {
    revision: "initial",
    payload: {
      record: {
        connectionId,
        direction: "incoming",
        state: phase === "accept" ? "pending" : "active",
        invitationExpiresAt: new Date(now + 1000).toISOString(),
        peerEndpoint: endpoint,
        peer: remote,
      },
    },
  };
  const writes = vi.fn<(id: string, value: Lifecycle) => void>();
  const commit = vi.fn();
  forge.transact.mockReturnValue({
    set: (id: string, value: Lifecycle) => {
      writes(id, value);
      return { execute: commit };
    },
  });
  forge.getSecret.mockResolvedValue(secret);
  // Record unexpected sends even in cases that do not script a reply.
  transportPeer.disconnect(endpoint);
  return {
    lifecycle,
    writes,
    commit,
    // Load after the harness installs the Forge mocks.
    run: async (target = local) =>
      (await import("../../src/peer-connection/handshake-outbound")).acceptPeer(
        lifecycle,
        target,
        adminContext,
      ),
  };
}

function reply(status: number, content: string, headers: HeadersInit = {}) {
  scriptPeerReply(endpoint, (request) => {
    const decoded = decodeHeaders(request.headers, Date.now());
    if (!decoded || request.body === undefined)
      throw new Error("Expected a peer request");
    const { metadata } = decoded;
    const key = keys(secret, remote, local, connectionId, metadata.generation);
    const fields = requestFields(remote, local, metadata, request.body, remote);
    const responseHeaders = new Headers(headers);
    if (!responseHeaders.has("content-type"))
      responseHeaders.set("content-type", "application/json");
    if (!responseHeaders.has("workdown-signature"))
      responseHeaders.set(
        "workdown-signature",
        sign(key.response, [...fields, String(status), digest(content)]),
      );
    return { status, headers: responseHeaders, body: content };
  });
}

const rejected = '{"outcome":"rejected"}';
const readied = '{"outcome":"ready"}';

describe("outbound peer acceptance and readiness", () => {
  it.each([
    { cloudId: remote.cloudId },
    { installationId: remote.installationId },
  ])("rejects a local/remote binding collision (%j)", async (binding) => {
    const { run, writes } = fixture();
    expect(await run({ ...local, ...binding })).toEqual({
      error: "connection-binding-unavailable",
    });
    expect(writes).not.toHaveBeenCalled();
    expect(forge.getSecret).not.toHaveBeenCalled();
  });

  it.each([
    ["accept", "acceptance-unconfirmed"],
    ["ready", "readiness-unconfirmed"],
  ] as const)(
    "does not resend %s after its window closes",
    async (phase, error) => {
      const { lifecycle, run, writes } = fixture(phase);
      lifecycle.payload.record.invitationExpiresAt = new Date(
        now + 86_400_000,
      ).toISOString();
      if (phase === "accept")
        lifecycle.payload.record.acceptanceProgress = "unconfirmed";
      else lifecycle.payload.record.readiness = "unconfirmed";
      lifecycle.payload[phase] = progress;
      vi.setSystemTime(now + 600_000);

      expect(await run()).toEqual({ error });
      expect(writes).not.toHaveBeenCalled();
      expect(transportPeer.requests).toHaveLength(0);
    },
  );

  it("rejects a missing peer endpoint", async () => {
    const { lifecycle, run } = fixture();
    delete lifecycle.payload.record.peerEndpoint;
    expect(await run()).toEqual({ error: "connection-binding-unavailable" });
    expect(forge.getSecret).not.toHaveBeenCalled();
  });

  it.each([
    { attempt: undefined, refused: false, error: "invitation-rejected" },
    { attempt: progress, refused: false, error: "acceptance-unconfirmed" },
    { attempt: progress, refused: true, error: "invitation-rejected" },
  ])(
    "handles an expired invitation (refused=$refused, error=$error)",
    async ({ attempt, refused, error }) => {
      const { lifecycle, run, writes } = fixture();
      if (attempt) lifecycle.payload.accept = attempt;
      lifecycle.payload.refused = refused;
      vi.setSystemTime(now + 1000);
      expect(await run()).toEqual({ error });
      expect(writes).not.toHaveBeenCalled();
      expect(forge.getSecret).not.toHaveBeenCalled();
    },
  );

  it("keeps a refused active connection from attempting readiness", async () => {
    const { lifecycle, run, writes } = fixture("ready");
    lifecycle.payload.refused = true;
    lifecycle.payload.ready = progress;
    expect(await run()).toEqual({ error: "invitation-rejected" });
    expect(writes).not.toHaveBeenCalled();
    expect(forge.getSecret).not.toHaveBeenCalled();
  });

  it.each([
    {
      phase: "accept",
      attempt: undefined,
      error: "connection-binding-unavailable",
    },
    { phase: "accept", attempt: progress, error: "acceptance-unconfirmed" },
    {
      phase: "ready",
      attempt: undefined,
      error: "connection-binding-unavailable",
    },
    { phase: "ready", attempt: progress, error: "readiness-unconfirmed" },
  ] as const)(
    "reports a missing credential for $phase as $error",
    async ({ phase, attempt, error }) => {
      const { lifecycle, run, writes } = fixture(phase);
      if (attempt) lifecycle.payload[phase] = attempt;
      forge.getSecret.mockResolvedValue(undefined);
      expect(await run()).toEqual({ error });
      expect(writes).not.toHaveBeenCalled();
      expect(transportPeer.requests).toHaveLength(0);
    },
  );

  it("reports an invalid stored operational credential before recording acceptance", async () => {
    const { run, writes } = fixture();
    forge.setSecret.mockRejectedValue(new Error("Already stored"));
    forge.getSecret
      .mockResolvedValueOnce(secret)
      .mockResolvedValueOnce("invalid");
    expect(await run()).toEqual({ error: "storage-unavailable" });
    expect(writes).not.toHaveBeenCalled();
    expect(transportPeer.requests).toHaveLength(0);
  });

  it("does not write or resend a readiness attempt if its body digest changed", async () => {
    const { lifecycle, run, writes } = fixture("ready");
    lifecycle.payload.ready = { ...progress, digest: "different" };
    expect(await run()).toEqual({ error: "readiness-unconfirmed" });
    expect(writes).not.toHaveBeenCalled();
    expect(transportPeer.requests).toHaveLength(0);
  });

  it.each([
    { elapsed: 0, sends: 3 },
    { elapsed: 600_000, sends: 1 },
  ])(
    "stops readiness at the retry limit (elapsed=$elapsed, sends=$sends)",
    async ({ elapsed, sends }) => {
      const { lifecycle, run, writes } = fixture("ready");
      lifecycle.payload.ready = { ...progress, sends };
      vi.setSystemTime(now + elapsed);
      expect(await run()).toEqual({ error: "readiness-unconfirmed" });
      expect(writes).not.toHaveBeenCalled();
      expect(forge.getSecret).not.toHaveBeenCalled();
    },
  );

  it.each([
    { phase: "accept", elapsed: 1000, error: "acceptance-unconfirmed" },
    { phase: "ready", elapsed: 600_000, error: "readiness-unconfirmed" },
  ] as const)(
    "records $phase but does not send if the deadline passes during the write",
    async ({ phase, elapsed, error }) => {
      const { run, writes, commit } = fixture(phase);
      commit.mockImplementationOnce(() => vi.setSystemTime(now + elapsed));
      expect(await run()).toEqual({ error });
      expect(writes).toHaveBeenCalledWith(
        connectionId,
        expect.objectContaining({
          payload: expect.objectContaining({
            [phase]: expect.objectContaining({ sends: 1 }),
          }),
        }),
      );
      expect(transportPeer.requests).toHaveLength(0);
      expect(forge.deleteSecret).not.toHaveBeenCalled();
    },
  );

  it("records a signed acceptance refusal and removes the bootstrap secret", async () => {
    const { run, writes } = fixture();
    reply(409, rejected);
    expect(await run()).toEqual({ error: "invitation-rejected" });
    expect(writes).toHaveBeenCalledTimes(2);
    const final = writes.mock.calls[1]?.[1].payload;
    expect(final?.refused).toBe(true);
    expect(final?.record.state).toBe("pending");
    expect(final?.record).not.toHaveProperty("acceptanceProgress");
    expect(forge.deleteSecret).toHaveBeenCalledExactlyOnceWith(bootstrapKey);
    expect(transportPeer.requests).toHaveLength(1);
  });

  it.each([
    { status: 409, content: rejected, headers: {} },
    { status: 200, content: rejected, headers: {} },
    {
      status: 200,
      content: readied,
      headers: { "content-encoding": "identity" },
    },
    {
      status: 200,
      content: readied,
      headers: { "content-type": "text/plain" },
    },
    {
      status: 200,
      content: readied,
      headers: { "workdown-signature": "invalid" },
    },
  ])(
    "keeps readiness unconfirmed for response $status $content $headers",
    async ({ status, content, headers }) => {
      const { run, writes } = fixture("ready");
      reply(status, content, new Headers(Object.entries(headers)));
      expect(await run()).toEqual({ error: "readiness-unconfirmed" });
      expect(writes).toHaveBeenCalledTimes(1);
      expect(forge.deleteSecret).not.toHaveBeenCalled();
    },
  );

  it("confirms readiness on the last allowed send even after the invitation expires", async () => {
    const { lifecycle, run, writes } = fixture("ready");
    lifecycle.payload.record.readiness = "unconfirmed";
    lifecycle.payload.ready = { ...progress, sends: 2 };
    vi.setSystemTime(now + 1000);
    reply(200, readied);
    expect(await run()).toMatchObject({
      record: {
        state: "active",
        readiness: "confirmed",
        credentialGeneration: 1,
      },
    });
    expect(writes).toHaveBeenCalledTimes(2);
    expect(forge.getSecret).toHaveBeenCalledExactlyOnceWith(
      `peer-connection:v1:${connectionId}:operational`,
    );
    expect(forge.deleteSecret).not.toHaveBeenCalled();
  });

  it("lets the pre-send write error escape without sending", async () => {
    const { run, commit } = fixture();
    const error = new Error("Synthetic storage failure");
    commit.mockRejectedValueOnce(error);
    await expect(run()).rejects.toBe(error);
    expect(transportPeer.requests).toHaveLength(0);
  });

  it("reports uncertainty if the success transition cannot be recorded", async () => {
    const { run, commit } = fixture("ready");
    reply(200, readied);
    commit
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("Synthetic storage failure"));
    expect(await run()).toEqual({ error: "readiness-unconfirmed" });
    expect(transportPeer.requests).toHaveLength(1);
    expect(forge.deleteSecret).not.toHaveBeenCalled();
  });
});
