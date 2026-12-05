import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import {
  destination,
  enableRealDelivery,
  endpoint,
  forge,
  invitePeer,
  jiraAdmin,
  onJiraChange,
  onPeer,
  onRetry,
  peerState,
  rpc,
  sourceCloud,
  transferDocument,
  transferWorkdown,
  webhookConfiguration,
} from "./peer-harness";

it("reads retained Workdown locally on an enabled incoming Peer Connection", async () => {
  vi.stubEnv(
    "WORKDOWN_REAL_PEER_INSTALLATIONS",
    "66666666-6666-4666-8666-666666666666",
  );
  jiraAdmin(false);
  peerState.localCloud = destination.cloudId;
  const connection = "77777777-7777-4777-8777-777777777777";
  const document = `ari:cloud:jira:${sourceCloud}:issue/10042`;
  const workdown = readFileSync(
    new URL(
      "../fixtures/workdown-export/epic-empty-description.workdown",
      import.meta.url,
    ),
    "utf8",
  ).replaceAll("00000000-0000-4000-8000-000000000001", sourceCloud);
  const key = createHash("sha256")
    .update(
      JSON.stringify([
        peerState.localCloud,
        connection,
        "destination",
        document,
      ]),
    )
    .digest("hex");
  forge.readEntity.mockImplementation(async (id: string) => {
    if (id === connection)
      return {
        revision: "current",
        payload: {
          record: {
            connectionId: connection,
            direction: "incoming",
            state: "active",
            readiness: "confirmed",
            credentialGeneration: 1,
            peer: {
              cloudId: sourceCloud,
              environmentId: "33333333-3333-4333-8333-333333333333",
              installationId: "66666666-6666-4666-8666-666666666666",
            },
            peerEndpoint: endpoint,
          },
        },
      };
    if (id === key) return { version: "12", payload: { document } };
    if (id.startsWith(`${key}:`))
      return {
        version: "12",
        payload: id.endsWith(":0")
          ? Buffer.from(workdown).toString("base64")
          : "",
      };
    return undefined;
  });
  const read = () => rpc("document.get", { connection, document });
  expect(JSON.parse((await read()).body)).toMatchObject({
    error: { code: -32010 },
  });
  enableRealDelivery();
  const { result } = JSON.parse((await read()).body);
  expect(result).toEqual({
    connection,
    document,
    loopback: false,
    updateSequenceNumber: 12,
    workdown,
  });
  expect(forge.peerFetch).not.toHaveBeenCalled();
});

async function signedPeerPublication(webhook: string) {
  vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-03T15:22:32.000Z"));
  try {
    jiraAdmin(false);
    peerState.localCloud = destination.cloudId;
    const connection = "77777777-7777-4777-8777-777777777777";
    const document = transferDocument;
    const workdown = transferWorkdown();
    const path = "/public/synthetic-destination";
    peerState.destinationInstallation = "88888888-8888-4888-8888-888888888888";
    enableRealDelivery();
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
          peer: {
            cloudId: sourceCloud,
            environmentId: "33333333-3333-4333-8333-333333333333",
            installationId: "66666666-6666-4666-8666-666666666666",
          },
          peerEndpoint:
            "https://66666666-6666-4666-8666-666666666666.webtrigger.atlassian.app/public/synthetic-source",
        },
      },
    });
    forge.getUrl.mockResolvedValue(
      `https://88888888-8888-4888-8888-888888888888.webtrigger.atlassian.app${path}`,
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
        },
      };
      return tx;
    });
    const configure = async (
      configuration: typeof webhookConfiguration | null,
    ) => {
      jiraAdmin();
      try {
        expect(
          JSON.parse(
            (await rpc("webhooks.set", { connection, configuration })).body,
          ).result,
        ).toEqual({ connection, configured: configuration !== null });
      } finally {
        jiraAdmin(false);
      }
    };
    if (webhook !== "unconfigured") {
      vi.mocked(Date.now).mockRestore();
      await configure(webhookConfiguration);
      vi.spyOn(Date, "now").mockReturnValue(
        Date.parse("2026-12-03T15:22:32.000Z"),
      );
    }
    forge.peerFetch.mockResolvedValueOnce(
      new Response(null, { status: 429, headers: { "Retry-After": "60" } }),
    );
    const response = await onPeer(
      {
        method: "POST",
        path,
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
      { installContext: `ari:cloud:jira::site/${peerState.localCloud}` },
    );
    expect(response.statusCode).toBe(200);
    expect(forge.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        body: { connection, document, sequence: 12, stage: "ingestion" },
      }),
    );
    expect(response.headers?.["Workdown-Signature"]).toEqual([
      "683-q-gA7Pq02LZkygWmAsIw3OaG97HqrScr2g0MKJo",
    ]);
    expect(JSON.parse(response.body ?? "null")).toEqual({
      outcome: "accepted",
      document,
      updateSequenceNumber: 12,
    });
    expect(
      JSON.parse((await rpc("document.get", { connection, document })).body)
        .result,
    ).toMatchObject({ workdown, updateSequenceNumber: 12, loopback: false });
    const externalId = `workdown:v1:${createHash("sha256")
      .update(JSON.stringify([connection, document]))
      .digest("hex")}`;
    forge.get.mockImplementation(async (key) =>
      key === `workdown-graph:${peerState.localCloud}:development-loopback`
        ? "synthetic-twg-connector"
        : undefined,
    );
    forge.setObjects.mockResolvedValue({
      success: true,
      results: {
        accepted: [
          { entityType: "atlassian:document", entityId: { id: externalId } },
        ],
      },
    });
    await onRetry(
      {
        queueName: "workdown-retries",
        jobId: "synthetic-job",
        eventId: "synthetic-event",
        body: { connection, document, sequence: 12, stage: "ingestion" },
      },
      { installContext: `ari:cloud:jira::site/${peerState.localCloud}` },
    );
    expect(forge.setObjects).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionId: "synthetic-twg-connector",
        objects: [
          expect.objectContaining({
            id: externalId,
            updateSequenceNumber: 12,
          }),
        ],
      }),
    );
    expect(
      JSON.parse(
        (await rpc("publication.status", { connection, document })).body,
      ).result,
    ).toMatchObject({ loopback: false, publishedSequence: 12 });
    const notice = async () =>
      JSON.parse(
        (await rpc("publication.status", { connection, document })).body,
      ).result.notification;
    if (webhook === "unconfigured") {
      expect(await notice()).toMatchObject({ state: "disabled" });
      expect(forge.peerFetch).not.toHaveBeenCalled();
      return;
    }
    const payload = { connection, document, updateSequenceNumber: 12 };
    const assertPost = (call: number, config: typeof webhookConfiguration) => {
      const [url, init] = forge.peerFetch.mock.calls[call] ?? [];
      expect(url).toBe(config.url);
      expect(init).toMatchObject({ method: "POST", redirect: "manual" });
      expect(new Headers(init.headers).get("X-Automation-Webhook-Token")).toBe(
        config.webhookSecret,
      );
      expect(new Headers(init.headers).get("Content-Type")).toBe(
        "application/json",
      );
      expect(JSON.parse(init.body)).toEqual(payload);
    };
    assertPost(0, webhookConfiguration);
    expect(await notice()).toMatchObject({
      state: "retrying",
      lastFailure: "rate-limited",
    });
    expect(forge.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        body: { connection, document, sequence: 12, stage: "notification" },
        delayInSeconds: 60,
      }),
    );
    const replacement = {
      url: webhookConfiguration.url.replace(/2$/, "3"),
      webhookSecret: "synthetic-replacement",
    };
    // Real time for the critical config audit, then move the retry clock forward.
    vi.mocked(Date.now).mockRestore();
    await configure(webhook === "remove" ? null : replacement);
    vi.spyOn(Date, "now").mockReturnValue(
      Date.parse("2026-12-03T15:23:32.000Z"),
    );
    forge.peerFetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await onRetry(
      {
        queueName: "workdown-retries",
        jobId: "synthetic-job",
        eventId: "synthetic-retry",
        body: { connection, document, sequence: 12, stage: "notification" },
      },
      { installContext: `ari:cloud:jira::site/${peerState.localCloud}` },
    );
    expect(forge.setObjects).toHaveBeenCalledOnce();
    if (webhook === "remove") {
      expect(forge.peerFetch).toHaveBeenCalledOnce();
      expect(await notice()).toMatchObject({ state: "disabled" });
    } else {
      expect(forge.peerFetch).toHaveBeenCalledTimes(2);
      assertPost(1, replacement);
      expect(await notice()).toMatchObject({
        state: "succeeded",
        lastSuccessfulSequence: 12,
      });
    }
  } finally {
    vi.mocked(Date.now).mockRestore();
  }
}

it.each(["unconfigured", "replace", "remove"])(
  "publishes a signed peer update with webhook scenario: %s",
  signedPeerPublication,
);

it.each([
  "deliver",
  "withdraw-published",
  "withdraw-rate-limited",
  "withdraw-uncertain",
  "withdraw-next-target",
  "withdraw-racing",
])(
  "handles peer publication/delivery/withdrawal scenario: %s",
  async (lost) => {
    let dropped = false;
    const { invitation, imported, accept, localStore, queryByPrefix } =
      await invitePeer({
        afterReceive(operation, status) {
          if (operation === "deliver" && !dropped) {
            expect(status).toBe(200);
            dropped = true;
            throw new Error("Synthetic lost acknowledgement");
          }
        },
      });
    expect(imported.result.state).toBe("pending");
    const acceptance = await accept();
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
    queryByPrefix("exchange-registration:");
    enableRealDelivery();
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
      JSON.parse(
        (
          await rpc("exchange.start", {
            connection,
            profile: "jira-epic",
            issue: "DEMO-42",
          })
        ).body,
      ),
    ).toMatchObject({ error: { code: -32011 } });
    expect(dropped).toBe(true);
    expect(
      JSON.parse(
        (
          await rpc("exchange.status", {
            connection,
            document: transferDocument,
          })
        ).body,
      ).result,
    ).toMatchObject({ loopback: false, delivery: { state: "retrying" } });
    const sends = () =>
      forge.peerFetch.mock.calls
        .map(([, request]) => request as RequestInit)
        .filter(
          (request) => JSON.parse(String(request.body)).operation === "deliver",
        );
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
        JSON.parse(
          (
            await rpc("exchange.status", {
              connection,
              document: transferDocument,
            })
          ).body,
        ).result,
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
    const [first, retry] = sends();
    expect(sends()).toHaveLength(2);
    expect(retry?.body).toBe(first?.body);
    expect(new Headers(retry?.headers).get("workdown-operation-id")).toBe(
      new Headers(first?.headers).get("workdown-operation-id"),
    );
    expect(new Headers(retry?.headers).get("workdown-nonce")).not.toBe(
      new Headers(first?.headers).get("workdown-nonce"),
    );
    expect(
      forge.enqueue.mock.calls.filter(
        ([event]) => event.body.stage === "ingestion",
      ),
    ).toHaveLength(1);
    peerState.localCloud = destination.cloudId;
    const read = { connection, document: transferDocument };
    expect(
      JSON.parse((await rpc("document.get", read)).body).result,
    ).toMatchObject({ loopback: false, updateSequenceNumber: 1 });
    summary = "Updated shared subject";
    peerState.localCloud = sourceCloud;
    await onJiraChange(
      { eventType: "avi:jira:updated:issue", issue: { id: "10042" } },
      { installContext: `ari:cloud:jira::site/${peerState.localCloud}` },
    );
    peerState.localCloud = destination.cloudId;
    expect(
      JSON.parse((await rpc("document.get", read)).body).result,
    ).toMatchObject({
      updateSequenceNumber: 2,
      workdown: expect.stringContaining(summary),
    });
    const withdrawing = lost.startsWith("withdraw-");
    const externalId = `workdown:v1:${createHash("sha256")
      .update(JSON.stringify([connection, transferDocument]))
      .digest("hex")}`;
    if (withdrawing) {
      localStore().set(
        `workdown-graph:${peerState.localCloud}:development-loopback`,
        "original-connector",
      );
      const accepted = {
        success: true,
        results: {
          accepted: [
            { entityType: "atlassian:document", entityId: { id: externalId } },
          ],
        },
      };
      if (lost === "withdraw-racing") {
        forge.setObjects.mockImplementationOnce(async () => {
          jiraAdmin();
          peerState.localCloud = sourceCloud;
          const { result } = JSON.parse(
            (await rpc("connections.revoke", { connectionId: connection }))
              .body,
          );
          expect(result).toMatchObject({
            state: "revoked",
            revocationNotification: "acknowledged",
          });
          expect(result).not.toHaveProperty("withdrawal");
          peerState.localCloud = destination.cloudId;
          await onRetry(
            {
              body: { kind: "withdrawal", connectionId: connection },
              queueName: "workdown-retries",
              jobId: "race",
              eventId: "race",
            },
            { installContext: `ari:cloud:jira::site/${peerState.localCloud}` },
          );
          return accepted;
        });
      } else
        forge.setObjects.mockResolvedValue(
          lost === "withdraw-uncertain" ? { success: false } : accepted,
        );
      forge.deleteObjects.mockResolvedValue({ success: true });
      if (lost === "withdraw-rate-limited")
        forge.deleteObjects.mockResolvedValueOnce({
          success: false,
          originalError: { status: 429, headers: { "Retry-After": "60" } },
        });
      const ingestion = forge.enqueue.mock.calls
        .map(([job]) => job.body)
        .filter((body) => body.stage === "ingestion")
        .at(-1);
      await onRetry(
        {
          body: ingestion,
          queueName: "workdown-retries",
          jobId: "ingest",
          eventId: "ingest",
        },
        { installContext: `ari:cloud:jira::site/${peerState.localCloud}` },
      );
      expect(forge.setObjects).toHaveBeenCalled();
      if (lost === "withdraw-next-target") {
        // Model another previously published connector for this same Workdown.
        const entry = [...localStore()].find(([key]) =>
          key.startsWith("withdrawal-item:"),
        );
        if (!entry) throw new Error("Missing withdrawal inventory item");
        const stored = entry[1] as {
          payload: { graph: Record<string, number> };
        };
        stored.payload.graph["later-connector"] = 0;
        forge.deleteObjects.mockResolvedValueOnce({
          success: false,
          originalError: { status: 403 },
        });
      }
      localStore().set(
        `workdown-graph:${peerState.localCloud}:development-loopback`,
        "replacement-connector",
      );
    }
    jiraAdmin();
    expect(
      JSON.parse(
        (await rpc("connections.revoke", { connectionId: connection })).body,
      ).result,
    ).toMatchObject({
      state: "revoked",
      withdrawal:
        lost === "withdraw-racing"
          ? { storage: { state: "succeeded" }, twg: { state: "retrying" } }
          : { storage: { state: "pending" }, twg: { state: "pending" } },
    });
    expect(forge.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        body: { kind: "withdrawal", connectionId: connection },
      }),
    );
    expect(
      JSON.parse((await rpc("document.get", read)).body).error,
    ).toMatchObject({ code: -32010 });
    const cleanup = () =>
      onRetry(
        {
          body: { kind: "withdrawal", connectionId: connection },
          queueName: "workdown-retries",
          jobId: "synthetic-job",
          eventId: "withdrawal",
        },
        { installContext: `ari:cloud:jira::site/${peerState.localCloud}` },
      );
    const inspect = async () =>
      JSON.parse(
        (await rpc("connections.revoke", { connectionId: connection })).body,
      ).result.withdrawal;
    if (lost === "withdraw-racing") {
      const { twg } = await inspect();
      vi.spyOn(Date, "now").mockReturnValue(Date.parse(twg.nextAttemptAt));
      try {
        await cleanup();
      } finally {
        vi.mocked(Date.now).mockRestore();
      }
      expect(forge.deleteObjects).toHaveBeenCalledTimes(2);
    } else await cleanup();
    if (withdrawing && lost !== "withdraw-next-target")
      expect(forge.deleteObjects).toHaveBeenCalledWith({
        connectionId: "original-connector",
        objectType: "atlassian:document",
        externalIds: [externalId],
      });
    if (lost === "withdraw-rate-limited") {
      const { storage, twg } = await inspect();
      expect(storage.state).toBe("succeeded");
      expect(twg).toMatchObject({
        state: "retrying",
        lastFailure: "rate-limited",
      });
      expect(forge.enqueue).toHaveBeenLastCalledWith(
        expect.objectContaining({
          body: { kind: "withdrawal", connectionId: connection },
          delayInSeconds: 60,
        }),
      );
      await cleanup();
      expect(forge.deleteObjects).toHaveBeenCalledTimes(1);
      vi.spyOn(Date, "now").mockReturnValue(Date.parse(twg.nextAttemptAt));
      try {
        await cleanup();
      } finally {
        vi.mocked(Date.now).mockRestore();
      }
      expect(forge.deleteObjects).toHaveBeenCalledTimes(2);
    }
    if (lost === "withdraw-next-target") {
      expect(forge.deleteObjects).toHaveBeenNthCalledWith(1, {
        connectionId: "later-connector",
        objectType: "atlassian:document",
        externalIds: [externalId],
      });
      expect((await inspect()).twg).toMatchObject({ state: "pending" });
      await cleanup();
      expect(forge.deleteObjects).toHaveBeenNthCalledWith(2, {
        connectionId: "original-connector",
        objectType: "atlassian:document",
        externalIds: [externalId],
      });
      expect(await inspect()).toMatchObject({
        storage: { state: "succeeded" },
        twg: { state: "failed", lastFailure: "authorization" },
      });
      return;
    }
    if (lost === "withdraw-uncertain") {
      for (let attempt = 1; attempt < 4; attempt++) {
        const { twg } = await inspect();
        expect(twg).toMatchObject({
          state: "retrying",
          lastFailure: "unknown",
        });
        vi.spyOn(Date, "now").mockReturnValue(Date.parse(twg.nextAttemptAt));
        try {
          await cleanup();
        } finally {
          vi.mocked(Date.now).mockRestore();
        }
      }
      expect(forge.deleteObjects).toHaveBeenCalledTimes(4);
    }
    expect(await inspect()).toMatchObject({
      storage: { state: "succeeded" },
      twg:
        lost === "withdraw-uncertain"
          ? { state: "exhausted", lastFailure: "unknown" }
          : { state: withdrawing ? "succeeded" : "not-required" },
    });
  },
);
