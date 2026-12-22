import { readFileSync } from "node:fs";
import { ok } from "@forge-ahead/errors";
import type {
  ExchangeStore,
  RetainedDocument,
} from "../../src/exchange/exchange-commands";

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

export function withWorkdown(
  next: Parameters<ExchangeStore["compareAndSet"]>[2],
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
  return {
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
  };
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
