import { Queue } from "@forge/events";

// The consumer is registered for this key in manifest.yml.
const queue = new Queue({ key: "workdown-retries" });

export const documentConcurrencyKey = (connection: string, document: string) =>
  JSON.stringify([connection, document]);

/** Enqueue a retry job; jobs sharing a concurrency key run one at a time. */
export const enqueueRetry = (
  body: Record<string, unknown>,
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
