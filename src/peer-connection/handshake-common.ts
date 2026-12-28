import type { Lifecycle } from "./connection-storage";

export const accepted = '{"outcome":"accepted","credentialGeneration":1}';
export const ready = '{"outcome":"ready"}';

export const fresh = (record: Lifecycle["payload"]["record"], now: number) =>
  Date.parse(record.invitationExpiresAt) > now;
