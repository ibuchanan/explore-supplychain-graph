import type { Stored } from "./exchange-entity";
import type { RetainedDocument } from "./retained-state";

const publicationVersion = (sequence?: number, pending?: boolean) =>
  JSON.stringify([sequence ?? null, pending ?? null]);
export const storedPublication = (sequence?: number, pending?: boolean) =>
  sequence === undefined && pending === undefined
    ? undefined
    : publicationVersion(sequence, pending);

const optionalMetadata = [
  "publishedSequence",
  "graphProjection",
  "notificationPending",
  "delivery",
  "ingestion",
  "notification",
  "peerDelivery",
] as const;

export function decodeChunks(
  chunks: (Stored | undefined)[],
  version: string,
): Buffer[] {
  return chunks.map((chunk) => {
    if (
      !chunk ||
      chunk.version !== version ||
      typeof chunk.payload !== "string"
    )
      throw new Error("Inconsistent retained document");
    return Buffer.from(chunk.payload, "base64");
  });
}

export function retainedMetadata(
  row: Stored,
): Omit<RetainedDocument, "workdown"> {
  const updateSequenceNumber = Number(row.version);
  const { payload } = row;
  if (
    !Number.isSafeInteger(updateSequenceNumber) ||
    updateSequenceNumber < 1 ||
    !payload ||
    typeof payload !== "object" ||
    !("document" in payload) ||
    typeof payload.document !== "string"
  )
    throw new Error("Invalid retained metadata");
  const fields = payload as Record<string, unknown>;
  const { publishedSequence, notificationPending } = fields;
  const validSequence =
    publishedSequence === undefined ||
    (typeof publishedSequence === "number" &&
      Number.isSafeInteger(publishedSequence) &&
      publishedSequence >= 1 &&
      publishedSequence <= updateSequenceNumber);
  const validPending =
    notificationPending === undefined ||
    typeof notificationPending === "boolean";
  if (
    !validSequence ||
    !validPending ||
    (notificationPending === true && publishedSequence === undefined)
  )
    throw new Error("Invalid publication metadata");
  const expectedPublication = storedPublication(
    publishedSequence,
    notificationPending,
  );
  if (row.publication !== expectedPublication)
    throw new Error("Invalid publication metadata");
  return {
    document: payload.document,
    updateSequenceNumber,
    ...(row.revision ? { revision: row.revision } : {}),
    ...Object.fromEntries(
      optionalMetadata
        .filter((name) => name in payload)
        .map((name) => [name, fields[name]]),
    ),
  };
}

export function encodeChunks(workdown: string | undefined) {
  if (workdown === undefined)
    throw new Error("Version change requires Workdown");
  const bytes = Buffer.from(workdown, "utf8");
  if (bytes.length > 262144) throw new Error("Document exceeds storage bound");
  return [0, 1, 2, 3].map((i) =>
    bytes.subarray(i * 65536, (i + 1) * 65536).toString("base64"),
  );
}
