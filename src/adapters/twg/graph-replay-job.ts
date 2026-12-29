// Teamwork Graph replay runs as a chain of queued jobs, one phase per job.
type ReplayTarget = { cloudId: string; connector: string };
type Paged = { cursor?: string };

export type ReplayJob = ReplayTarget &
  (
    | ({ phase: "loopback" } & Paged)
    | ({ phase: "peers" } & Paged)
    | ({ phase: "inventory"; connection: string } & Paged)
    | { phase: "document"; connection: string; document: string }
  );

export function parseReplayJob(
  body: Record<string, unknown>,
): ReplayJob | undefined {
  const { cloudId, connector, phase, cursor, connection, document } = body;
  if (
    typeof cloudId !== "string" ||
    typeof connector !== "string" ||
    !connector ||
    (cursor !== undefined && typeof cursor !== "string")
  )
    return undefined;
  const target = { cloudId, connector };
  const paged = typeof cursor === "string" ? { cursor } : {};
  switch (phase) {
    case "loopback":
      return { ...target, phase: "loopback", ...paged };
    case "peers":
      return { ...target, phase: "peers", ...paged };
    case "inventory":
      if (typeof connection !== "string") return undefined;
      return { ...target, phase: "inventory", connection, ...paged };
    case "document":
      if (typeof connection !== "string" || typeof document !== "string")
        return undefined;
      return { ...target, phase: "document", connection, document };
  }
  return undefined;
}

type ScanJob = Exclude<ReplayJob, { phase: "document" }>;

export const loopbackConnection = "development-loopback";

// The jobs that follow one scanned page, in enqueue order. A repeated cursor
// ends the scan so a stuck page cannot loop forever.
export function planReplay(
  job: ScanJob,
  page: { items: readonly string[]; nextCursor?: string | undefined },
): ReplayJob[] {
  const target = { cloudId: job.cloudId, connector: job.connector };
  const jobs = page.items.map((item) => fanOut(job, item));
  if (page.nextCursor && page.nextCursor !== job.cursor)
    jobs.push({ ...job, cursor: page.nextCursor });
  else if (job.phase === "loopback") jobs.push({ ...target, phase: "peers" });
  return jobs;
}

function fanOut(job: ScanJob, item: string): ReplayJob {
  const target = { cloudId: job.cloudId, connector: job.connector };
  switch (job.phase) {
    case "loopback":
      return {
        ...target,
        phase: "document",
        connection: loopbackConnection,
        document: item,
      };
    case "peers":
      return { ...target, phase: "inventory", connection: item };
    case "inventory":
      return {
        ...target,
        phase: "document",
        connection: job.connection,
        document: item,
      };
  }
}
