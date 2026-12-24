import type { Lifecycle } from "./connection-storage";
import { deletePeerSecret } from "./connection-storage";

export const windowMs = 600_000;
/** An outbound handshake step stops sending after this many sends. */
export const maxSends = 3;
export const accepted = '{"outcome":"accepted","credentialGeneration":1}';
export const ready = '{"outcome":"ready"}';

export const fresh = (record: Lifecycle["payload"]["record"], now: number) =>
  Date.parse(record.invitationExpiresAt) > now;
export async function removeBootstrap(id: string) {
  try {
    await deletePeerSecret(id, "bootstrap");
  } catch {
    /* Explicit application expiry and storage TTL still bound use. */
  }
}
