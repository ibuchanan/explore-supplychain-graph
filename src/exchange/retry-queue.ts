import { Queue } from "@forge/events";
import type { RefreshJob } from "../adapters/jira/jira-trigger";
import type { ReplayJob } from "../adapters/twg/graph-replay-job";
import type { BugSharingJob } from "./bug-sharing-job";
import type { RetryBody } from "./retry";

export type RetryJob =
  | (RetryBody & { kind?: never; handoffId?: string })
  | BugSharingJob
  | RefreshJob
  | (ReplayJob & { kind: "graph-replay" })
  | { kind: "withdrawal"; connectionId: string }
  | {
      kind: "peer-revocation";
      connectionId: string;
      operationId: string;
      sends: number;
    };

// The consumer is registered for this key in manifest.yml.
const queue = new Queue({ key: "workdown-retries" });

export const documentConcurrencyKey = (connection: string, document: string) =>
  JSON.stringify([connection, document]);

/** Enqueue a retry job; jobs sharing a concurrency key run one at a time. */
export const enqueueRetry = (
  body: RetryJob,
  {
    delayInSeconds,
    concurrencyKey,
  }: {
    delayInSeconds?: number | undefined;
    concurrencyKey?: string | undefined;
  } = {},
) =>
  queue.push({
    body,
    ...(delayInSeconds === undefined ? {} : { delayInSeconds }),
    ...(concurrencyKey === undefined
      ? {}
      : { concurrency: { key: concurrencyKey, limit: 1 } }),
  });
