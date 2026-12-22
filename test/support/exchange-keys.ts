import { createHash } from "node:crypto";

// Tests derive storage keys here, not from src/, on purpose: an independent
// copy of the key scheme fails when production changes it by accident.

export const sha256 = (text: string) =>
  createHash("sha256").update(text).digest("hex");

/** Base key of a retained Exchange document in the `exchange-document` entity. */
export const exchangeDocumentKey = (
  cloudId: string,
  connection: string,
  side: "source" | "destination",
  document: string,
) => sha256(JSON.stringify([cloudId, connection, side, document]));

/** Digest naming one Exchange registration within a site. */
export const registrationDigest = (connection: string, document: string) =>
  sha256(JSON.stringify([connection, document]));

/** Teamwork Graph external ID of a published Workdown document. */
export const graphExternalId = (connection: string, document: string) =>
  `workdown:v1:${registrationDigest(connection, document)}`;
