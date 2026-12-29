import { createHash } from "node:crypto";
import { kvs, WhereConditions } from "@forge/kvs";
import { connectionPages } from "../peer-connection/connection-storage";
import type { ExchangeRegistration } from "./exchange-commands";
import { issueOf } from "./retained-state";

type Reference = Omit<ExchangeRegistration, "accountId">;
const registrationPrefix = (cloudId: string) =>
  `exchange-registration:${cloudId}:`;
const registrationKey = (reference: Reference) =>
  registrationPrefix(reference.cloudId) +
  createHash("sha256")
    .update(JSON.stringify([reference.connection, reference.document]))
    .digest("hex");
const validConnection =
  /^(?:development-loopback|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;

export async function rememberExchange(registration: ExchangeRegistration) {
  await kvs.set(registrationKey(registration), registration);
}

const matchesReference = (
  value: ExchangeRegistration | null,
  reference: Reference,
) =>
  value?.cloudId === reference.cloudId &&
  value.document === reference.document &&
  value.connection === reference.connection;

export async function findRegistration(
  cloudId: string,
  connection: string,
  document: string,
) {
  if (!issueOf(cloudId, document) || !validConnection.test(connection))
    return undefined;
  const reference = { cloudId, connection, document };
  const value = await kvs.get<ExchangeRegistration>(registrationKey(reference));
  if (value === undefined) return undefined;
  if (
    !matchesReference(value, reference) ||
    typeof value.accountId !== "string" ||
    !value.accountId.trim()
  )
    throw Object.assign(new Error("Invalid Exchange registration"), {
      kind: "validation",
    });
  return value;
}

// Real registrations were only written for established outgoing Connections.
// Their durable inventory supplies the other half of the legacy exact key.
async function sourceConnections() {
  const connections = new Set(["development-loopback"]);
  for await (const rows of connectionPages(20)) {
    for (const { value } of rows) {
      if (value?.direction === "outgoing") connections.add(value.connectionId);
    }
  }
  return connections;
}

export async function pageLoopbackDocuments(cloudId: string, cursor?: string) {
  const query = kvs
    .query()
    .where("key", WhereConditions.beginsWith(registrationPrefix(cloudId)))
    .limit(10);
  const page = await (cursor
    ? query.cursor(cursor)
    : query
  ).getMany<ExchangeRegistration>();
  return {
    documents: page.results.flatMap(({ key, value }) =>
      value?.cloudId === cloudId &&
      value.connection === "development-loopback" &&
      typeof value.document === "string" &&
      issueOf(cloudId, value.document) &&
      key === registrationKey(value)
        ? [value.document]
        : [],
    ),
    nextCursor: page.nextCursor,
  };
}

export async function registrationsForSubject(
  cloudId: string,
  document: string,
) {
  if (!issueOf(cloudId, document)) return [];
  const registrations: ExchangeRegistration[] = [];
  for (const connection of await sourceConnections()) {
    const registration = await findRegistration(cloudId, connection, document);
    if (registration) registrations.push(registration);
  }
  return registrations;
}
