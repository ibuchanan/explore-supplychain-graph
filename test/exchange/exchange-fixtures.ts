import { readFileSync } from "node:fs";
import { ok } from "@forge-ahead/errors";
import type {
  ExchangeKey,
  ExchangeRole,
  ExchangeStore,
  RetainedDocument,
  RetainedProgress,
} from "../../src/exchange/retained-state";

export const workdown = readFileSync(
  new URL(
    "../fixtures/workdown-export/epic-empty-description.workdown",
    import.meta.url,
  ),
  "utf8",
);
const cloudId = "00000000-0000-4000-8000-000000000001";
export const document =
  "ari:cloud:jira:00000000-0000-4000-8000-000000000001:issue/10042";

/**
 * The role-blind view of a store. Storage mechanics do not depend on the key's
 * role, so their tests and in-memory doubles use plain string keys.
 */
type Write = Parameters<ExchangeStore["compareAndSet"]>;
export type OpaqueStore = {
  read(key: string): Promise<RetainedDocument | undefined>;
  readProgress(key: string): Promise<RetainedProgress | undefined>;
  compareAndSet(
    key: string,
    previous: number,
    value: RetainedProgress & { workdown?: string },
    publication?: Write[3],
    peer?: Write[4],
  ): Promise<boolean>;
};

/** A double plays the storage boundary: it returns what each role wrote. */
export const roleTyped = (store: OpaqueStore) => store as ExchangeStore;

/** Name a test key by role; production derives keys with `exchangeDocumentKey`. */
export const testKey = <Role extends ExchangeRole = "destination">(
  name: string,
) => name as ExchangeKey<Role>;

export function withWorkdown(
  next: RetainedProgress & { workdown?: string },
  current?: RetainedDocument,
): RetainedDocument {
  const workdown =
    current?.updateSequenceNumber === next.updateSequenceNumber
      ? current.workdown
      : next.workdown;
  if (workdown === undefined)
    throw new Error("Version change requires Workdown");
  return { ...next, workdown };
}

export function progressOf(record?: RetainedDocument) {
  if (!record) return undefined;
  const { workdown: _workdown, ...progress } = record;
  return progress;
}

type MemoryStoreOptions = {
  cloneOnRead?: boolean;
  guardPublication?: boolean;
};

export function memory({
  cloneOnRead = false,
  guardPublication = true,
}: MemoryStoreOptions = {}): ExchangeStore {
  const records = new Map<string, RetainedDocument>();
  return roleTyped({
    async read(key) {
      const record = records.get(key);
      return cloneOnRead ? structuredClone(record) : record;
    },
    async readProgress(key) {
      return structuredClone(progressOf(records.get(key)));
    },
    async compareAndSet(key, previous, value, publication) {
      const current = records.get(key);
      if ((current?.updateSequenceNumber ?? 0) !== previous) return false;
      if (
        guardPublication &&
        publication &&
        (current?.publishedSequence !== publication.sequence ||
          current?.notificationPending !== publication.pending)
      )
        return false;
      records.set(key, structuredClone(withWorkdown(value, current)));
      return true;
    },
  });
}

export const params = {
  connection: "development-loopback",
  profile: "jira-epic" as const,
  issue: "DEMO-42",
};
export const context = {
  installation: {
    cloudId,
    apiBase:
      "https://api.atlassian.com/ex/jira/00000000-0000-4000-8000-000000000001",
  },
  principal: { accountId: "source-admin", authorization: "Basic fake" },
  callPath: "web" as const,
};
export const read = { connection: params.connection, document };
export const defaults = () => ({
  store: memory(),
  environment: () => "DEVELOPMENT",
  generate: async () => ok<string, string>(workdown),
  isProjectAdmin: async () => true,
  now: () => 0,
  random: () => 0.5,
});
