import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { outputValidators } from "../../src/rpc/generated/validators.js";
import { createDeployedRpc } from "../deployed-harness";

it("invites a disposable target, rejects import on the Source, and inspects the pending outgoing Connection", async () => {
  const call = createDeployedRpc();
  // Synthetic target: no second installation and no peer network traffic.
  const destination = { cloudId: randomUUID(), environmentId: randomUUID() };
  const invite = await call("connections.invite", { destination });
  expect(invite.status).toBe(200);
  const invitation = invite.result;
  if (!outputValidators["connections.invite"](invitation))
    throw new Error("Invalid deployed invitation response; content suppressed");
  expect(invitation.destination.cloudId === destination.cloudId).toBe(true);
  expect(invitation.source.cloudId !== destination.cloudId).toBe(true);
  expect(
    (await call("connections.import", { invitation }, true, -32016)).errorCode,
  ).toBe(-32016);

  // This real installed Source must not be able to accept its own invitation.
  const refusal = await call(
    "connections.accept",
    { connectionId: invitation.connectionId },
    true,
    -32016,
  );
  expect(refusal.status).toBe(200);
  expect(refusal.errorCode).toBe(-32016);

  // The KVS list index is eventually consistent. Bound both pages and polling.
  await expect
    .poll(
      async () => {
        let cursor: string | undefined;
        for (let pageNumber = 0; pageNumber < 10; pageNumber++) {
          const page = await call("connections.list", cursor ? { cursor } : {});
          if (!outputValidators["connections.list"](page.result))
            throw new Error(
              "Invalid deployed inspection response; content suppressed",
            );
          const row = page.result.connections.find(
            ({ connectionId }) => connectionId === invitation.connectionId,
          );
          if (row)
            return (
              row.direction === "outgoing" &&
              row.state === "pending" &&
              row.invitationExpired === false
            );
          cursor = page.result.nextCursor;
          if (!cursor) return false;
        }
        return false;
      },
      { timeout: 15_000 },
    )
    .toBe(true);
  const revoke = await call("connections.revoke", {
    connectionId: invitation.connectionId,
  });
  expect(revoke.status).toBe(200);
  if (!outputValidators["connections.revoke"](revoke.result))
    throw new Error("Invalid deployed revocation response; content suppressed");
  expect(revoke.result.state).toBe("revoked");
  expect(revoke.result.revocationNotification).toBe("not-applicable");
  const repeat = await call("connections.revoke", {
    connectionId: invitation.connectionId,
  });
  expect(repeat.result).toEqual(revoke.result);
}, 45_000);
