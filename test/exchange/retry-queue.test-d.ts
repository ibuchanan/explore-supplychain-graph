import type { enqueueRetry } from "../../src/exchange/retry-queue";

type Job = Parameters<typeof enqueueRetry>[0];
type Enqueue<T extends Job> = T;

export type ExchangeRetry = Enqueue<{
  connection: "connection";
  document: "document";
  stage: "delivery";
  sequence: 1;
}>;

// @ts-expect-error A misspelled kind is not a kind-less Exchange job.
export type UnknownKind = Enqueue<ExchangeRetry & { kind: "jira-refesh" }>;

// @ts-expect-error A withdrawal job requires the connection to withdraw.
export type IncompleteWithdrawal = Enqueue<{ kind: "withdrawal" }>;
