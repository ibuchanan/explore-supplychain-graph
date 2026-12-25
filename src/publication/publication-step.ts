// The Destination Publication step decision. A run notifies an older published
// version, then ingests the latest version, then notifies it. Given the same
// progress and request, it always chooses the same step; the runner carries
// that step out and asks again.
import type { PublicationProgress } from "../exchange/retained-state";

type Stage = "ingestion" | "notification";

export type PublicationStep =
  | { kind: "notify-previous"; sequence: number }
  | { kind: "ingest"; sequence: number }
  | { kind: "notify"; sequence: number }
  | { kind: "schedule-ingestion"; sequence: number }
  | { kind: "none" };

type Taken = Exclude<PublicationStep["kind"], "none">;

// Steps run in phase order; a run never returns to an earlier phase.
const phase: Record<Taken, number> = {
  "notify-previous": 0,
  ingest: 1,
  "schedule-ingestion": 1,
  notify: 2,
};

const none: PublicationStep = { kind: "none" };

/**
 * Chooses the next step for `progress`. `only` is the stage a single-stage
 * retry requested; `after` is the step this run last completed. Progress that
 * breaks the pending invariant (undefined) takes no step.
 */
export function nextPublicationStep(
  progress: PublicationProgress | undefined,
  { only, after }: { only?: Stage; after?: Taken },
): PublicationStep {
  if (!progress) return none;
  const reached = after === undefined ? -1 : phase[after];
  const { latest, published, pending } = progress;
  if (reached < 0 && pending && published !== latest)
    // A pending older notification blocks newer Publication acknowledgment.
    return only === "ingestion"
      ? none
      : { kind: "notify-previous", sequence: published };
  if (reached < 1 && published !== latest)
    // Notification retries do not repeat ingestion.
    return only === "notification"
      ? { kind: "schedule-ingestion", sequence: latest }
      : { kind: "ingest", sequence: latest };
  if (reached < 2 && pending) return { kind: "notify", sequence: published };
  return none;
}
