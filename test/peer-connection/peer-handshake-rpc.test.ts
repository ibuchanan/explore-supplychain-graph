import { expect, it, vi } from "vitest";
import {
  destination,
  forge,
  invitePeer,
  onRetry,
  peerState,
  rpc,
  sourceCloud,
} from "./peer-harness";

it.each([
  "none",
  "accept",
  "ready",
  "tampered",
  "audit-unavailable",
  "revoke-source",
  "revoke-destination",
  "revoke-unreachable",
  "revoke-expired",
  "revoke-lost-receipt",
  "revoke-unconfirmed-acceptance",
  "revoke-blocks-readiness",
])("handles peer handshake/revocation scenario: %s", async (lost) => {
  let dropped = false;
  if (lost === "audit-unavailable") {
    forge.audit.mockImplementation(async (_key, value) => {
      if (
        peerState.localCloud === sourceCloud &&
        value.event.type === "com.forge-ahead.rpc.attempt" &&
        value.event.data.method === "connections.accept"
      )
        throw new Error("Unavailable");
    });
  }
  const { invitation, imported, accept } = await invitePeer({
    requestBody: (body) => (lost === "tampered" ? `${body} ` : body),
    beforeSend(operation) {
      if (
        lost === "revoke-blocks-readiness" &&
        operation === "ready" &&
        !dropped
      ) {
        dropped = true;
        throw new Error("Synthetic readiness request lost before arrival");
      }
    },
    afterReceive(operation, status) {
      if (
        !dropped &&
        (operation === lost ||
          (lost === "revoke-unconfirmed-acceptance" &&
            operation === "accept") ||
          (lost === "revoke-lost-receipt" && operation === "revoke"))
      ) {
        expect(status).toBe(200);
        dropped = true;
        throw new Error("Synthetic lost acknowledgement");
      }
    },
  });
  expect(imported.result.state).toBe("pending");
  if (lost === "tampered" || lost === "audit-unavailable") {
    for (let attempt = 0; attempt < 4; attempt++) {
      expect(await accept()).toMatchObject({ error: { code: -32018 } });
    }
    expect(forge.peerFetch).toHaveBeenCalledTimes(3);
    expect(
      JSON.parse((await rpc("connections.list", {})).body).result.connections,
    ).toEqual([
      expect.objectContaining({
        state: "pending",
        acceptanceProgress: "unconfirmed",
      }),
    ]);
    peerState.localCloud = sourceCloud;
    expect(
      JSON.parse((await rpc("connections.list", {})).body).result.connections,
    ).toEqual([
      expect.objectContaining({ state: "pending", direction: "outgoing" }),
    ]);
    return;
  }
  if (lost === "accept" || lost === "ready") {
    expect(await accept()).toMatchObject({
      error: { code: lost === "accept" ? -32018 : -32019 },
    });
    expect(dropped).toBe(true);
  }
  const acceptance = await accept();
  if (
    lost === "revoke-unconfirmed-acceptance" ||
    lost === "revoke-blocks-readiness"
  ) {
    expect(acceptance).toMatchObject({
      error: {
        code: lost === "revoke-unconfirmed-acceptance" ? -32018 : -32019,
      },
    });
  } else {
    expect(acceptance.result).toMatchObject({
      direction: "incoming",
      state: "active",
      readiness: "confirmed",
      credentialGeneration: 1,
    });
    expect(JSON.stringify(acceptance.result)).not.toContain(
      invitation.bootstrapSecret,
    );
    expect(JSON.stringify(acceptance.result)).not.toContain(
      "webtrigger.atlassian.app",
    );
    expect(await accept()).toMatchObject({ error: { code: -32016 } });
  }
  if (lost.startsWith("revoke-")) {
    const initiator =
      lost === "revoke-source" || lost === "revoke-blocks-readiness"
        ? sourceCloud
        : destination.cloudId;
    peerState.localCloud = initiator;
    if (lost === "revoke-unreachable" || lost === "revoke-expired") {
      forge.peerFetch.mockClear();
      forge.peerFetch.mockRejectedValue(new Error("Synthetic outage"));
    }
    const { result: revoked } = JSON.parse(
      (
        await rpc("connections.revoke", {
          connectionId: invitation.connectionId,
        })
      ).body,
    );
    expect(revoked).toMatchObject({ state: "revoked" });
    if (lost === "revoke-expired") {
      expect(revoked.revocationNotification).toBe("pending");
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 600_001);
      try {
        expect(
          JSON.parse((await rpc("connections.list", {})).body).result
            .connections,
        ).toEqual([
          expect.objectContaining({
            state: "revoked",
            revocationNotification: "failed",
          }),
        ]);
        expect(forge.peerFetch).toHaveBeenCalledOnce();
      } finally {
        vi.mocked(Date.now).mockRestore();
      }
      return;
    }
    if (lost === "revoke-unreachable") {
      expect(revoked.revocationNotification).toBe("pending");
      for (let i = 0; i < 3; i++) {
        const scheduled = forge.enqueue.mock.calls.filter(
          ([job]) => job.body.kind === "peer-revocation",
        )[i]?.[0];
        expect(scheduled?.delayInSeconds).toBeGreaterThanOrEqual(
          [5, 15, 45][i] ?? 0,
        );
        const event = {
          ...scheduled,
          queueName: "workdown-retries",
          jobId: "test",
          eventId: String(i),
        };
        const context = { installContext: `ari:cloud:jira::site/${initiator}` };
        await onRetry(event, context);
        await onRetry(event, context);
      }
      expect(forge.peerFetch).toHaveBeenCalledTimes(4);
      const requests = forge.peerFetch.mock.calls.map(
        ([, request]) => new Headers(request.headers),
      );
      expect(
        new Set(requests.map((h) => h.get("workdown-operation-id"))).size,
      ).toBe(1);
      expect(new Set(requests.map((h) => h.get("workdown-nonce"))).size).toBe(
        4,
      );
      expect(
        JSON.parse(
          (
            await rpc("connections.revoke", {
              connectionId: invitation.connectionId,
            })
          ).body,
        ).result,
      ).toMatchObject({ state: "revoked", revocationNotification: "failed" });
      expect(forge.peerFetch).toHaveBeenCalledTimes(4);
      peerState.localCloud = sourceCloud;
      expect(
        JSON.parse((await rpc("connections.list", {})).body).result.connections,
      ).toEqual([expect.objectContaining({ state: "active" })]);
      return;
    }
    if (lost === "revoke-lost-receipt") {
      expect(revoked.revocationNotification).toBe("pending");
      const [scheduled] =
        forge.enqueue.mock.calls.find(
          ([job]) => job.body.kind === "peer-revocation",
        ) ?? [];
      expect(scheduled).toBeDefined();
      await onRetry(
        {
          ...scheduled,
          queueName: "workdown-retries",
          jobId: "test",
          eventId: "retry",
        },
        {
          installContext: `ari:cloud:jira::site/${initiator}`,
        },
      );
    }
    if (lost === "revoke-blocks-readiness") {
      const delayed = forge.peerFetch.mock.calls.find(
        ([, init]) => JSON.parse(String(init.body)).operation === "ready",
      );
      if (!delayed) throw Error("Missing signed readiness request");
      peerState.localCloud = destination.cloudId;
      expect((await forge.peerFetch(...delayed)).status).toBe(404);
    }
    for (const cloud of [sourceCloud, destination.cloudId]) {
      peerState.localCloud = cloud;
      expect(
        JSON.parse((await rpc("connections.list", {})).body).result.connections,
      ).toEqual([
        expect.objectContaining({
          state: "revoked",
          revocationNotification: "acknowledged",
        }),
      ]);
    }
    return;
  }
  expect(forge.peerFetch).toHaveBeenCalledTimes(lost === "none" ? 2 : 3);
  if (lost !== "none") {
    const attempts = forge.peerFetch.mock.calls
      .map(([, request]) => request as RequestInit)
      .filter(({ body }) => JSON.parse(String(body)).operation === lost);
    expect(attempts[0]?.body).toBe(attempts[1]?.body);
    const first = new Headers(attempts[0]?.headers);
    const retry = new Headers(attempts[1]?.headers);
    expect(first.get("workdown-operation-id")).toBe(
      retry.get("workdown-operation-id"),
    );
    expect(first.get("workdown-nonce")).not.toBe(retry.get("workdown-nonce"));
  }
  peerState.localCloud = sourceCloud;
  const { result: source } = JSON.parse(
    (await rpc("connections.list", {})).body,
  );
  expect(source.connections).toEqual([
    expect.objectContaining({
      connectionId: invitation.connectionId,
      direction: "outgoing",
      state: "active",
      readiness: "confirmed",
    }),
  ]);
});
