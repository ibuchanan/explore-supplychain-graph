import { randomUUID } from "node:crypto";
import type { WebTriggerRequest, WebTriggerResponse } from "@forge/api";
import { withLogContext } from "@forge-ahead/logging";
import { receiveDelivery } from "./exchange/peer-delivery";
import { withOperationalLogs } from "./logging/logging";
import { readLifecycle } from "./peer-connection/connection-storage";
import {
  operationalHandshake,
  receiveHandshake,
} from "./peer-connection/handshake-inbound";
import { localDescriptor, peerBinding } from "./peer-connection/peer-endpoint";
import { notFound, unavailable } from "./peer-connection/peer-transport";
import { decodeHeaders } from "./peer-connection/peer-wire";
import { receiveRevocation } from "./peer-connection/revocation";

type PeerRequest = WebTriggerRequest & { userPath?: string };

async function runPeer(
  request: PeerRequest,
  context: { installContext?: string },
): Promise<WebTriggerResponse> {
  const now = Date.now();
  const decoded = decodeHeaders(request.headers, now);
  const body = request.body;
  if (
    !decoded ||
    request.method !== "POST" ||
    request.userPath ||
    Object.keys(request.queryParameters ?? {}).length ||
    !body
  )
    return notFound;
  const bytes = Buffer.byteLength(body);
  if (bytes > 262144 * 6 + 2048) return notFound;
  const binding = peerBinding(context);
  if (!binding) return notFound;
  const source = await localDescriptor(binding);
  if (request.path !== new URL(source.peerEndpoint).pathname) return notFound;
  const id = decoded.metadata.connectionId;
  const before = await readLifecycle(id);
  if (!before || before.payload.record.connectionId !== id) return notFound;
  const record = before.payload.record;
  const bootstrap = decoded.metadata.generation === "0";
  // An incoming operational request gets the delivery path first. A hidden
  // delivery response can still be a revocation and must fall through.
  if (
    !bootstrap &&
    record.direction === "incoming" &&
    record.state === "active"
  ) {
    const response = await receiveDelivery(source, before, decoded, body);
    if (response !== notFound) return response;
  }
  if (bytes > 4096) return notFound;
  const operation = bootstrap ? "accept" : operationalHandshake(body);
  if (operation === "revoke")
    return receiveRevocation(source, before, decoded, body);
  return receiveHandshake({ source, before, decoded, body }, operation, now);
}

export async function onPeer(
  request: PeerRequest,
  context: { installContext?: string },
): Promise<WebTriggerResponse> {
  return withOperationalLogs(() =>
    withLogContext({ operation: "peer", requestId: randomUUID() }, async () => {
      try {
        return await runPeer(request, context);
      } catch {
        return unavailable;
      }
    }),
  );
}
