import { expect, it, vi } from "vitest";
import {
  destination,
  endpoint,
  forge,
  invitePeer,
  jiraAdmin,
  peerState,
  rpc,
  sourceCloud,
} from "./peer-harness";

it("stores a wizard trace and reads it back through the Site Admin resolver", async () => {
  const { handler } = await import("../../src/logging/log-resolver");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-15T00:00:00.000Z"));
  jiraAdmin();
  forge.getUrl.mockResolvedValue(endpoint);
  const context = {
    accountId: "admin",
    cloudId: sourceCloud,
    installContext: `ari:cloud:jira::site/${sourceCloud}`,
  };
  const invoke = (functionKey: string, payload: unknown) =>
    handler(
      { call: { functionKey, payload }, context },
      {
        installContext: context.installContext,
        principal: { accountId: context.accountId },
      },
    );
  const { ok, result } = (await invoke("connections.invite", {
    destination,
  })) as { ok: boolean; result: { connectionId: string } };
  expect(ok).toBe(true);
  const rows = forge.operational.mock.calls.map(([key, value]) => ({
    key,
    value,
    expireTime: value.expiresAt,
  }));
  const query = {
    index: () => query,
    where: () => query,
    sort: () => query,
    limit: () => query,
    getMany: async () => ({ results: rows }),
  };
  forge.query.mockReturnValue(query);
  vi.setSystemTime(new Date("2026-12-15T00:00:01.000Z"));
  const params = { kind: "operational", correlationId: result.connectionId };
  expect(await invoke("logs.list", params)).toMatchObject({
    ok: true,
    page: {
      events: [
        {
          data: {
            event: "workdown.connection.setup",
            stage: "invite",
            outcome: "pending",
            correlationId: result.connectionId,
          },
        },
      ],
    },
  });
  jiraAdmin(false);
  expect(await invoke("logs.list", params)).toEqual({
    ok: false,
    error: "forbidden",
  });
});

it("does not undo a pending invitation when Operational storage fails", async () => {
  jiraAdmin();
  forge.getUrl.mockResolvedValue(endpoint);
  forge.operational.mockRejectedValue(Error("storage offline"));
  expect(
    JSON.parse((await rpc("connections.invite", { destination })).body).result,
  ).toMatchObject({ connectionId: expect.any(String) });
  expect(operational()).toHaveLength(1);
});

const operational = () =>
  forge.operational.mock.calls.map(([, value]) => value);

it("distinguishes a refused import and lost readiness acknowledgment from a completed Destination", async () => {
  const { invitation, accept } = await invitePeer({
    afterReceive(operation) {
      if (operation === "ready") throw Error("private network detail");
    },
  });
  const invalid = {
    ...invitation,
    destination: { ...destination, cloudId: invitation.source.cloudId },
  };
  expect(
    JSON.parse((await rpc("connections.import", { invitation: invalid })).body)
      .error,
  ).toBeDefined();
  expect((await accept()).error).toBeDefined();
  const events = operational().map(({ event }) => event.data);
  expect(events).toContainEqual(
    expect.objectContaining({
      stage: "import",
      outcome: "refused",
      reason: "destination-mismatch",
    }),
  );
  const refusal = events.find(
    ({ stage, outcome }) => stage === "import" && outcome === "refused",
  );
  expect(refusal.correlationId).toBe(refusal.invocationId);
  expect(refusal.correlationId).not.toBe(invitation.connectionId);
  expect(events).toContainEqual(
    expect.objectContaining({
      stage: "ready-peer",
      outcome: "ready",
      correlationId: invitation.connectionId,
    }),
  );
  expect(events).toContainEqual(
    expect.objectContaining({
      stage: "ready-outbound",
      outcome: "unconfirmed",
      reason: "peer-unconfirmed",
      detail: "request-failed",
    }),
  );
  expect(events).not.toContainEqual(
    expect.objectContaining({ stage: "ready-outbound", outcome: "ready" }),
  );
  expect(JSON.stringify(events)).not.toContain("private network detail");
});

it("does not correlate a peer refusal to a Connection until the peer is authenticated", async () => {
  const { invitation, accept } = await invitePeer({
    requestBody(body) {
      return JSON.stringify({
        ...JSON.parse(body),
        operationalSecret: "A".repeat(43),
      });
    },
  });
  expect((await accept()).error).toBeDefined();
  const events = operational().map(({ event }) => event.data);
  expect(events).toContainEqual(
    expect.objectContaining({
      stage: "accept-peer",
      outcome: "refused",
      reason: "authorization",
    }),
  );
  // The sender cannot tell why the other site said 404, but can report that it did.
  expect(events).toContainEqual(
    expect.objectContaining({
      stage: "accept-outbound",
      outcome: "unconfirmed",
      reason: "peer-unconfirmed",
      detail: "unsigned-reply",
      peerStatus: 404,
    }),
  );
  const peer = events.find(({ stage }) => stage === "accept-peer");
  expect(peer.correlationId).toBe(peer.invocationId);
  expect(peer.correlationId).not.toBe(invitation.connectionId);
  expect(JSON.stringify(events)).not.toContain("A".repeat(43));
});

it("reports failed invitation storage without using an uncommitted Connection ID", async () => {
  jiraAdmin();
  forge.getUrl.mockResolvedValue(endpoint);
  forge.setSecret.mockRejectedValue(Error("private storage detail"));
  expect(
    JSON.parse((await rpc("connections.invite", { destination })).body).error,
  ).toBeDefined();
  const [record] = operational();
  expect(record.event.data).toMatchObject({
    stage: "invite",
    outcome: "failed",
    reason: "storage",
    correlationId: record.event.data.invocationId,
  });
  expect(JSON.stringify(record)).not.toContain("private storage detail");
});
it("distinguishes a pending import and intermediate acceptance from confirmed readiness on both peers", async () => {
  const { invitation, imported, accept } = await invitePeer();
  expect(imported.result.state).toBe("pending");
  expect((await accept()).result.readiness).toBe("confirmed");
  const events = operational().map(({ event }) => event.data);
  expect(events.map(({ stage, outcome }) => [stage, outcome])).toEqual([
    ["invite", "pending"],
    ["import", "pending"],
    ["accept-peer", "accepted"],
    ["ready-peer", "ready"],
    ["accept-outbound", "started"],
    ["accept-outbound", "accepted"],
    ["ready-outbound", "started"],
    ["ready-outbound", "ready"],
  ]);
  expect(
    events.every(
      ({ correlationId }) => correlationId === invitation.connectionId,
    ),
  ).toBe(true);
  expect(events[2].installationId).toBe(events[0].installationId);
  expect(events[3].installationId).toBe(events[0].installationId);
  expect(events[7].installationId).toBe(events[1].installationId);
  expect(events[7].invocationId).toBe(events[4].invocationId);
  expect(events[3].invocationId).not.toBe(events[7].invocationId);
  expect(JSON.stringify(events)).not.toContain(invitation.bootstrapSecret);
});

const privateMarker = "private-diagnostic-value";
const otherInstallationId = "99999999-9999-4999-8999-999999999999";
it.each([
  { detail: "runtime-site-mismatch" },
  { detail: "peer-endpoint-lookup-failed" },
  {
    detail: "peer-endpoint-invalid",
    issue: "hostname-installation-mismatch",
    value: `https://${otherInstallationId}.webtrigger.atlassian.app/public/${privateMarker}`,
  },
  {
    detail: "peer-endpoint-invalid",
    issue: "unexpected-hostname-format",
    value: `https://example.invalid/${privateMarker}`,
  },
  {
    detail: "peer-endpoint-invalid",
    issue: "invalid-path",
    value: `${endpoint}?key=${privateMarker}`,
  },
  {
    detail: "peer-endpoint-invalid",
    issue: "invalid-endpoint-value",
    value: null,
  },
])(
  "stores safe invitation binding detail: $detail $issue",
  async ({ detail, issue, value }) => {
    jiraAdmin();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      if (detail === "runtime-site-mismatch")
        peerState.installationCloudOverride = destination.cloudId;
      else if (detail === "peer-endpoint-lookup-failed")
        forge.getUrl.mockRejectedValue(new Error(privateMarker));
      else forge.getUrl.mockResolvedValue(value);

      expect(
        JSON.parse((await rpc("connections.invite", { destination })).body),
      ).toMatchObject({ error: { code: -32015 } });
      const records = operational();
      expect(records).toHaveLength(1);
      expect(records[0].event.data).toMatchObject({
        event: "workdown.connection.setup",
        stage: "invite",
        outcome: "failed",
        reason: "binding",
        detail,
        invocationId: expect.any(String),
      });
      expect(records[0].correlationId).toBe(records[0].event.data.invocationId);
      expect(records[0].event.data.peerEndpointIssue).toBe(issue);
      const warnings = warn.mock.calls.flat().join("\n");
      expect(warnings).toContain(detail);
      if (issue) expect(warnings).toContain(`"peerEndpointIssue":"${issue}"`);
      expect(JSON.stringify([records, warn.mock.calls])).not.toContain(
        privateMarker,
      );
      const operatorLogs = JSON.stringify([
        records,
        warn.mock.calls.filter(([line]) =>
          String(line).includes('"msg":"workdown.connection.setup"'),
        ),
      ]);
      expect(operatorLogs).not.toContain(otherInstallationId);
      expect(operatorLogs).not.toContain("example.invalid");
      expect(operatorLogs).not.toContain("webtrigger.atlassian.app");
      expect(forge.setSecret).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  },
);

it.each([
  { environment: "DEVELOPMENT", enabled: true },
  { environment: "STAGING", enabled: false },
  { environment: "PRODUCTION", enabled: false },
] as const)(
  "scopes the developer endpoint diagnostic: $environment",
  async ({ environment, enabled }) => {
    peerState.environmentType = environment;
    const runtimeInstallationId = new URL(endpoint).hostname.split(".")[0];
    const returnedHostname = `${otherInstallationId}.webtrigger.atlassian.app`;
    forge.getUrl.mockResolvedValue(
      `https://${returnedHostname}/public/private-token?private-query#private-fragment`,
    );
    jiraAdmin();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { handler } = await import("../../src/logging/log-resolver");
      expect(
        await handler(
          {
            call: {
              functionKey: "connections.invite",
              payload: { destination },
            },
            context: { accountId: "admin", cloudId: sourceCloud },
          },
          {
            installContext: `ari:cloud:jira::site/${sourceCloud}`,
            principal: { accountId: "admin" },
          },
        ),
      ).toEqual({ ok: false, code: -32015 });
      const records = operational();
      expect(records).toHaveLength(1);
      const warnings = warn.mock.calls.map(([line]) =>
        JSON.parse(String(line)),
      );
      const diagnostics = warnings.filter(
        ({ event }) => event === "workdown.connection.peer-endpoint-diagnostic",
      );
      expect(diagnostics).toEqual(
        enabled
          ? [
              {
                event: "workdown.connection.peer-endpoint-diagnostic",
                requestId: records[0].event.data.invocationId,
                issue: "hostname-installation-mismatch",
                runtimeInstallationId,
                returnedHostname,
              },
            ]
          : [],
      );
      expect(JSON.stringify(records)).not.toContain(returnedHostname);
      expect(JSON.stringify(warnings)).not.toMatch(
        /private-(token|query|fragment)/,
      );
    } finally {
      warn.mockRestore();
    }
  },
);

it("stores confirmed invitation creation under its Connection ID without invitation material", async () => {
  jiraAdmin();
  forge.getUrl.mockResolvedValue(endpoint);
  const { result } = JSON.parse(
    (await rpc("connections.invite", { destination })).body,
  );
  const records = operational();
  expect(records).toEqual([
    expect.objectContaining({
      correlationId: result.connectionId,
      event: expect.objectContaining({
        data: expect.objectContaining({
          event: "workdown.connection.setup",
          stage: "invite",
          outcome: "pending",
          correlationId: result.connectionId,
          invocationId: expect.any(String),
        }),
      }),
    }),
  ]);
  expect(JSON.stringify(records)).not.toContain(result.bootstrapSecret);
  expect(JSON.stringify(records)).not.toContain(endpoint);
});
