import type { Lifecycle } from "./connection-storage";

export const revocationWindowMs = 600_000;

/** Ticket 012: the window closes at exactly revokedAt + revocationWindowMs. */
export const notificationWindowClosed = (
  { revokedAt }: Pick<Lifecycle["payload"], "revokedAt">,
  now: number,
) => revokedAt !== undefined && now >= revokedAt + revocationWindowMs;
