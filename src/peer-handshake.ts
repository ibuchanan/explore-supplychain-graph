import { randomBytes, randomUUID } from "node:crypto";
import {
  fetch,
  getAppContext,
  type WebTriggerRequest,
  type WebTriggerResponse,
  webTrigger,
} from "@forge/api";
import { audit } from "./audit";
import {
  claimPeerNonce,
  deletePeerSecret,
  type Lifecycle,
  readLifecycle,
  readPeerSecret,
  storePeerSecret,
  writeLifecycle,
} from "./connection-storage";
import { installation } from "./jira";
import { runtimeIdentity } from "./log-events";
import {
  type Descriptor,
  decodeHeaders,
  digest,
  encodeHeaders,
  keys,
  matches,
  requestFields,
  sign,
  uuid,
  validKey,
} from "./peer-wire";

const windowMs = 600_000;
const accepted = '{"outcome":"accepted","credentialGeneration":1}';
const ready = '{"outcome":"ready"}';
const rejected = '{"outcome":"rejected"}';
const notFound = {
  statusCode: 404,
  headers: { "Content-Type": ["text/plain"] },
  body: "Not found",
};
const unavailable = {
  statusCode: 503,
  headers: { "Content-Type": ["text/plain"] },
  body: "Unavailable",
};
const newSecret = () => randomBytes(32).toString("base64url");
type Binding = Omit<Descriptor, "peerEndpoint">;

export function isForgeEndpoint(
  endpoint: string,
  installationId: string,
): boolean {
  const prefix = `https://${installationId}.webtrigger.atlassian.app/public/`;
  return (
    uuid.test(installationId) &&
    endpoint.length <= 2048 &&
    endpoint.startsWith(prefix) &&
    /^[A-Za-z0-9_-]+$/.test(endpoint.slice(prefix.length))
  );
}

export async function localDescriptor(binding: Binding): Promise<Descriptor> {
  const peerEndpoint = await webTrigger.getUrl("workdown-peer");
  if (!isForgeEndpoint(peerEndpoint, binding.installationId))
    throw Error("Binding unavailable");
  return { ...binding, peerEndpoint };
}

function peerDescriptor(
  local: Descriptor,
  record: Lifecycle["payload"]["record"],
): Descriptor | undefined {
  const { peer, peerEndpoint } = record;
  if (
    !peer.installationId ||
    !peerEndpoint ||
    !isForgeEndpoint(peerEndpoint, peer.installationId)
  )
    return;
  return {
    appId: local.appId,
    cloudId: peer.cloudId,
    environmentId: peer.environmentId,
    installationId: peer.installationId,
    peerEndpoint,
  };
}

const fresh = (record: Lifecycle["payload"]["record"], now: number) =>
  Date.parse(record.invitationExpiresAt) > now;
async function removeBootstrap(id: string) {
  try {
    await deletePeerSecret(id, "bootstrap");
  } catch {
    /* Explicit application expiry and storage TTL still bound use. */
  }
}

export async function acceptPeer(before: Lifecycle, destination: Descriptor) {
  const record = before.payload.record;
  const id = record.connectionId;
  const source = peerDescriptor(destination, record);
  if (
    !source ||
    source.installationId === destination.installationId ||
    source.cloudId === destination.cloudId
  )
    return { error: "connection-binding-unavailable" } as const;
  let current = before;
  for (const phase of ["accept", "ready"] as const) {
    if (phase === "accept" && current.payload.record.state === "active")
      continue;
    const uncertain =
      phase === "accept" ? "acceptance-unconfirmed" : "readiness-unconfirmed";
    const existing = current.payload[phase];
    const now = Date.now();
    if (current.payload.refused || (phase === "accept" && !fresh(record, now)))
      return {
        error:
          existing && !current.payload.refused
            ? uncertain
            : "invitation-rejected",
      } as const;
    const progress = existing ?? {
      operationId: randomUUID(),
      startedAt: now,
      sends: 0,
    };
    if (progress.sends >= 3 || now >= progress.startedAt + windowMs)
      return { error: uncertain } as const;
    const secret =
      phase === "accept"
        ? await readPeerSecret<string>(id, "bootstrap")
        : await readPeerSecret<string>(id, "operational");
    if (!validKey(secret))
      return {
        error: existing ? uncertain : "connection-binding-unavailable",
      } as const;
    const operational =
      phase === "accept"
        ? await storePeerSecret(id, "operational", newSecret())
        : secret;
    if (!validKey(operational))
      return { error: "storage-unavailable" } as const;
    const body =
      phase === "accept"
        ? JSON.stringify({
            operation: "accept",
            destination: {
              appId: destination.appId,
              environmentId: destination.environmentId,
              cloudId: destination.cloudId,
              installationId: destination.installationId,
              peerEndpoint: destination.peerEndpoint,
            },
            operationalSecret: operational,
          })
        : '{"operation":"ready"}';
    const bodyDigest = digest(body);
    if (existing && existing.digest !== bodyDigest)
      return { error: uncertain } as const;
    current = await writeLifecycle(current, {
      ...current.payload,
      [phase]: { ...progress, sends: progress.sends + 1, digest: bodyDigest },
      record:
        phase === "accept"
          ? { ...current.payload.record, acceptanceProgress: "unconfirmed" }
          : current.payload.record,
    });
    const sendingAt = Date.now();
    if (
      sendingAt >= progress.startedAt + windowMs ||
      (phase === "accept" && !fresh(record, sendingAt))
    )
      return { error: uncertain } as const;
    const metadata = {
      connectionId: id,
      operationId: progress.operationId,
      nonce: randomUUID(),
      timestamp: new Date(sendingAt).toISOString(),
      generation: phase === "accept" ? "0" : "1",
    };
    const key = keys(secret, source, destination, id, metadata.generation);
    const fields = requestFields(source, destination, metadata, body);
    try {
      const response = await fetch(source.peerEndpoint, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(4000),
        headers: encodeHeaders(metadata, sign(key.request, fields)),
        body,
      });
      const content = await response.text();
      if (
        response.headers.get("content-type") !== "application/json" ||
        response.headers.has("content-encoding") ||
        !matches(response.headers.get("workdown-signature"), key.response, [
          ...fields,
          String(response.status),
          digest(content),
        ])
      )
        return { error: uncertain } as const;
      if (
        response.status === 409 &&
        content === rejected &&
        phase === "accept"
      ) {
        const { acceptanceProgress: _, ...pending } = current.payload.record;
        await writeLifecycle(current, {
          ...current.payload,
          record: pending,
          refused: true,
        });
        await removeBootstrap(id);
        return { error: "invitation-rejected" } as const;
      }
      if (
        response.status !== 200 ||
        content !== (phase === "accept" ? accepted : ready)
      )
        return { error: uncertain } as const;
      const { acceptanceProgress: _, ...active } = current.payload.record;
      current = await writeLifecycle(current, {
        ...current.payload,
        record: {
          ...active,
          state: "active",
          credentialGeneration: 1,
          readiness: phase === "accept" ? "unconfirmed" : "confirmed",
        },
      });
      if (phase === "accept") await removeBootstrap(id);
    } catch {
      return { error: uncertain } as const;
    }
  }
  return { record: current.payload.record } as const;
}

function readAccept(body: string, source: Descriptor) {
  const value = JSON.parse(body);
  if (
    value?.operation !== "accept" ||
    Object.keys(value).length !== 3 ||
    !validKey(value.operationalSecret)
  )
    return;
  const d = value.destination;
  if (
    !d ||
    typeof d !== "object" ||
    Object.keys(d).length !== 5 ||
    d.appId !== source.appId ||
    typeof d.peerEndpoint !== "string"
  )
    return;
  if (
    ![d.cloudId, d.environmentId, d.installationId].every(
      (id) => typeof id === "string" && uuid.test(id),
    ) ||
    d.cloudId === source.cloudId ||
    d.installationId === source.installationId ||
    !isForgeEndpoint(d.peerEndpoint, d.installationId)
  )
    return;
  return { destination: d as Descriptor, secret: value.operationalSecret };
}

// JSON.parse alone loses duplicate members. Tokenize only after a successful parse.
function uniqueMembers(body: string) {
  const objects: Set<string>[] = [];
  const tokens = body.matchAll(/"(?:\\[\s\S]|[^"\\])*"\s*:?|[{}]/g);
  for (const [token] of tokens) {
    if (token === "{") objects.push(new Set());
    else if (token === "}") objects.pop();
    else if (token.endsWith(":")) {
      const key = JSON.parse(token.slice(0, -1)) as string;
      const object = objects.at(-1);
      if (!object || object.has(key)) return false;
      object.add(key);
    }
  }
  return true;
}

async function runPeer(
  request: WebTriggerRequest & { userPath?: string },
  context: { installContext?: string },
): Promise<WebTriggerResponse> {
  const now = Date.now();
  const decoded = decodeHeaders(request.headers, now);
  const site = installation(context);
  const body = request.body;
  if (
    !decoded ||
    !site ||
    request.method !== "POST" ||
    request.userPath ||
    Object.keys(request.queryParameters ?? {}).length ||
    !body ||
    Buffer.byteLength(body) > 4096
  )
    return notFound;
  const runtime = getAppContext();
  const binding = {
    appId: runtime.appAri.appId,
    installationId: runtime.installationAri.installationId,
    environmentId: runtime.environmentAri.environmentId,
    cloudId: site.cloudId,
  };
  if (
    !Object.values(binding).every(
      (id) => typeof id === "string" && uuid.test(id),
    ) ||
    (runtime.installation &&
      (runtime.installation.ari.installationId !== binding.installationId ||
        !runtime.installation.contexts.some(
          ({ cloudId }) => cloudId === site.cloudId,
        )))
  )
    return notFound;
  const source = await localDescriptor(binding);
  if (request.path !== new URL(source.peerEndpoint).pathname) return notFound;
  const { metadata, signature } = decoded;
  const id = metadata.connectionId;
  const before = await readLifecycle(id);
  if (
    !before ||
    before.payload.record.connectionId !== id ||
    before.payload.record.direction !== "outgoing"
  )
    return notFound;
  const record = before.payload.record;
  const bootstrap = metadata.generation === "0";
  let proposed: ReturnType<typeof readAccept>;
  if (bootstrap) {
    try {
      proposed = readAccept(body, source);
    } catch {
      return notFound;
    }
    if (
      !proposed ||
      !uniqueMembers(body) ||
      proposed.destination.cloudId !== record.peer.cloudId ||
      proposed.destination.environmentId !== record.peer.environmentId ||
      !fresh(record, now)
    )
      return notFound;
  } else {
    try {
      const value = JSON.parse(body);
      if (
        value?.operation !== "ready" ||
        Object.keys(value).length !== 1 ||
        !uniqueMembers(body)
      )
        return notFound;
    } catch {
      return notFound;
    }
  }
  const destination = bootstrap
    ? proposed?.destination
    : peerDescriptor(source, record);
  if (!destination) return notFound;
  const secret = await readPeerSecret<string>(
    id,
    bootstrap ? "bootstrap" : "operational",
  );
  const receipt = bootstrap ? before.payload.accepted : before.payload.readied;
  const bodyDigest = digest(body);
  const exact =
    receipt?.operationId === metadata.operationId &&
    receipt.digest === bodyDigest;
  const key =
    bootstrap && record.state === "active" && exact
      ? await readPeerSecret<ReturnType<typeof keys>>(id, "receipt-keys")
      : validKey(secret)
        ? keys(secret, source, destination, id, metadata.generation)
        : undefined;
  if (
    !key ||
    !validKey(key.request) ||
    !validKey(key.response) ||
    (!bootstrap && record.credentialGeneration !== 1)
  )
    return notFound;
  const fields = requestFields(source, destination, metadata, body);
  if (!matches(signature, key.request, fields)) return notFound;
  const reply = (statusCode: number, replyBody: string) => ({
    statusCode,
    headers: {
      "Content-Type": ["application/json"],
      "Workdown-Signature": [
        sign(key.response, [...fields, String(statusCode), digest(replyBody)]),
      ],
    },
    body: replyBody,
  });
  try {
    await claimPeerNonce(id, metadata.nonce);
  } catch {
    return notFound;
  }
  if (
    record.state === "revoked" ||
    (bootstrap ? !fresh(record, Date.now()) : record.state !== "active")
  )
    return reply(409, rejected);
  if (receipt) {
    if (!exact) return reply(409, rejected);
    if (Date.now() >= receipt.committedAt + windowMs) return unavailable;
    const latest = await readLifecycle(id);
    if (latest?.payload.record.state !== "active") return reply(409, rejected);
    return reply(200, bootstrap ? accepted : ready);
  }
  if (bootstrap ? record.state !== "pending" : record.readiness === "confirmed")
    return reply(409, rejected);
  const identity = runtimeIdentity();
  const auditEvent: Parameters<typeof audit.publish>[0] = {
    specversion: "1.0" as const,
    source: audit.source,
    id: randomUUID(),
    time: new Date().toISOString(),
    type: "com.forge-ahead.rpc.attempt" as const,
    data: {
      ...identity,
      method: "connections.accept",
      correlationId: metadata.operationId,
      reason: "started",
    },
  };
  await audit.publish(auditEvent);
  const result = {
    operationId: metadata.operationId,
    digest: bodyDigest,
    committedAt: Date.now(),
  };
  if (bootstrap && proposed) {
    if (
      (await storePeerSecret(id, "operational", proposed.secret)) !==
      proposed.secret
    )
      return reply(409, rejected);
    const storedKeys = await storePeerSecret(id, "receipt-keys", key, 600);
    if (
      storedKeys.request !== key.request ||
      storedKeys.response !== key.response ||
      !fresh(record, Date.now())
    )
      return unavailable;
    await writeLifecycle(before, {
      ...before.payload,
      accepted: result,
      record: {
        ...record,
        state: "active",
        readiness: "unconfirmed",
        credentialGeneration: 1,
        peer: {
          cloudId: destination.cloudId,
          environmentId: destination.environmentId,
          installationId: destination.installationId,
        },
        peerEndpoint: destination.peerEndpoint,
      },
    });
    await removeBootstrap(id);
  } else {
    await writeLifecycle(before, {
      ...before.payload,
      readied: result,
      record: { ...record, readiness: "confirmed" },
    });
  }
  await audit.publish({
    ...auditEvent,
    id: randomUUID(),
    time: new Date().toISOString(),
    type: "com.forge-ahead.rpc.outcome",
    data: { ...auditEvent.data, reason: "succeeded" },
  });
  return reply(200, bootstrap ? accepted : ready);
}

export async function onPeer(
  request: WebTriggerRequest & { userPath?: string },
  context: { installContext?: string },
): Promise<WebTriggerResponse> {
  try {
    return await runPeer(request, context);
  } catch {
    return unavailable;
  }
}
