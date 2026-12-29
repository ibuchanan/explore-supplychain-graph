import { beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  values: new Map<string, unknown>(),
  repeated: false,
}));
vi.mock("@forge/kvs", () => ({
  WhereConditions: { beginsWith: (prefix: string) => prefix },
  kvs: {
    set: async (key: string, value: unknown) => {
      state.values.set(key, structuredClone(value));
    },
    get: async (key: string) => state.values.get(key),
    query: () => {
      let prefix = "";
      let cursor = "";
      const query = {
        where: (_field: string, value: string) => {
          prefix = value;
          return query;
        },
        limit: () => query,
        cursor: (value: string) => {
          cursor = value;
          return query;
        },
        getMany: async () => {
          const rows = [...state.values].filter(([key]) =>
            key.startsWith(prefix),
          );
          const index = cursor ? Number(cursor) : 0;
          return {
            results: rows
              .slice(index, index + 1)
              .map(([key, value]) => ({ key, value })),
            ...(state.repeated
              ? { nextCursor: "1" }
              : index + 1 < rows.length
                ? { nextCursor: String(index + 1) }
                : {}),
          };
        },
      };
      return query;
    },
  },
}));

import {
  findRegistration,
  registrationsForSubject,
  rememberExchange,
} from "../../src/exchange/exchange-registry";
import { connectionPages } from "../../src/peer-connection/connection-storage";
import { registrationDigest } from "../support/exchange-keys";

const cloudId = "00000000-0000-4000-8000-000000000001";
const registration = {
  cloudId,
  connection: "development-loopback",
  document: `ari:cloud:jira:${cloudId}:issue/10042`,
  accountId: "sharing-admin",
};
beforeEach(() => {
  state.values.clear();
  state.repeated = false;
});
const peerConnection = "00000000-0000-4000-8000-000000000003";
const otherConnection = "00000000-0000-4000-8000-000000000004";
const connectionRow = (connectionId: string, direction = "outgoing") =>
  state.values.set(`peer-connection:v1:${connectionId}`, {
    connectionId,
    direction,
  });

it("iterates Connection pages in order and rejects a repeated cursor", async () => {
  connectionRow(otherConnection);
  connectionRow(peerConnection);
  connectionRow("incoming-connection", "incoming");
  const readIds = async () => {
    const ids: string[] = [];
    for await (const rows of connectionPages(20)) {
      for (const { value } of rows) ids.push(value.connectionId);
      if (ids.length > 3) throw new Error("Pagination did not stop");
    }
    return ids;
  };

  expect(await readIds()).toEqual([
    otherConnection,
    peerConnection,
    "incoming-connection",
  ]);
  state.repeated = true;
  await expect(readIds()).rejects.toMatchObject({ kind: "validation" });
});

it("finds legacy registrations for one Subject across Connection pages without reading unrelated registrations", async () => {
  connectionRow(otherConnection); // no registration for this Subject
  connectionRow(peerConnection);
  connectionRow("00000000-0000-4000-8000-000000000005", "incoming");
  const peer = {
    ...registration,
    connection: peerConnection,
    accountId: "peer-admin",
  };
  // Pre-rollout keys have no Subject index or migration marker.
  const legacyKey = (connection: string, document: string) =>
    `exchange-registration:${cloudId}:${registrationDigest(connection, document)}`;
  const unrelated = registration.document.replace("10042", "10043");
  state.values.set(legacyKey(registration.connection, unrelated), {
    ...registration,
    document: unrelated,
    accountId: "",
  });
  state.values.set(
    legacyKey(registration.connection, registration.document),
    registration,
  );
  state.values.set(legacyKey(peerConnection, registration.document), peer);
  expect(await registrationsForSubject(cloudId, registration.document)).toEqual(
    [registration, peer],
  );
  expect(
    await registrationsForSubject("other-site", registration.document),
  ).toEqual([]);
});
it("reads the current principal for the exact Connection and Subject without a query", async () => {
  await rememberExchange(registration);
  const peer = {
    ...registration,
    connection: "00000000-0000-4000-8000-000000000003",
  };
  await rememberExchange(peer);
  await rememberExchange({ ...peer, accountId: "replacement-admin" });
  state.repeated = true;
  expect(
    await findRegistration(cloudId, peer.connection, peer.document),
  ).toEqual({
    ...peer,
    accountId: "replacement-admin",
  });
  expect(
    await findRegistration(cloudId, registration.connection, peer.document),
  ).toEqual(registration);
  expect(
    await findRegistration(
      cloudId,
      peer.connection,
      peer.document.replace("10042", "10043"),
    ),
  ).toBeUndefined();
  expect(
    await findRegistration("other-site", peer.connection, peer.document),
  ).toBeUndefined();
});
it("rejects corrupt principal records and repeated pagination cursors", async () => {
  await rememberExchange(registration);
  const key = [...state.values.keys()][0] as string;
  state.values.set(key, { ...registration, accountId: "" });
  await expect(
    findRegistration(cloudId, registration.connection, registration.document),
  ).rejects.toThrow("Invalid Exchange registration");
  await rememberExchange(registration);
  state.repeated = true;
  await expect(
    registrationsForSubject(cloudId, registration.document),
  ).rejects.toThrow("Repeated registry cursor");
});
