import { getAppContext, webTrigger } from "@forge/api";
import { installation } from "../adapters/jira/jira";
import type { PeerEndpointIssue } from "../logging/logging";
import type { Lifecycle } from "./connection-storage";
import { type Descriptor, isUuid, uuid } from "./peer-wire";

export type RuntimeBinding = Omit<Descriptor, "peerEndpoint">;

export function peerEndpointHostname(endpoint: unknown): string | undefined {
  const url =
    typeof endpoint === "string" && endpoint.length <= 2048
      ? URL.parse(endpoint)
      : null;
  if (url && (url.protocol === "https:" || url.protocol === "http:"))
    return url.hostname;
  return undefined;
}

export function peerEndpointIssue(
  endpoint: unknown,
  installationId: string,
): PeerEndpointIssue | undefined {
  if (
    !uuid.test(installationId) ||
    typeof endpoint !== "string" ||
    endpoint.length > 2048
  )
    return "invalid-endpoint-value";
  const origin = `https://${installationId}.webtrigger.atlassian.app`;
  if (!endpoint.startsWith(`${origin}/`)) {
    const hostnameId =
      /^https:\/\/([0-9a-f-]+)\.webtrigger\.atlassian\.app\//.exec(
        endpoint,
      )?.[1];
    return hostnameId && uuid.test(hostnameId)
      ? "hostname-installation-mismatch"
      : "unexpected-hostname-format";
  }
  const prefix = `${origin}/public/`;
  if (
    !endpoint.startsWith(prefix) ||
    !/^[A-Za-z0-9_-]+$/.test(endpoint.slice(prefix.length))
  )
    return "invalid-path";
  return undefined;
}

export function isForgeEndpoint(
  endpoint: string,
  installationId: string,
): boolean {
  return peerEndpointIssue(endpoint, installationId) === undefined;
}

export async function localDescriptor(
  binding: RuntimeBinding,
): Promise<Descriptor> {
  const peerEndpoint = await webTrigger.getUrl("workdown-peer");
  if (!isForgeEndpoint(peerEndpoint, binding.installationId))
    throw Error("Binding unavailable");
  return { ...binding, peerEndpoint };
}

export function peerDescriptor(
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

export function peerBinding(context: {
  installContext?: string;
}): RuntimeBinding | undefined {
  const site = installation(context);
  return site ? runtimeBinding(site.cloudId).binding : undefined;
}

export function runtimeBinding(cloudId: string) {
  const runtime = getAppContext();
  const binding: RuntimeBinding = {
    appId: runtime.appAri.appId,
    installationId: runtime.installationAri.installationId,
    environmentId: runtime.environmentAri.environmentId,
    cloudId,
  };
  if (!Object.values(binding).every(isUuid))
    return { error: "runtime-identity-invalid" } as const;
  if (runtime.installation) {
    if (runtime.installation.ari.installationId !== binding.installationId)
      return { error: "runtime-installation-mismatch" } as const;
    if (
      !runtime.installation.contexts.some(
        (context) => context.cloudId === cloudId,
      )
    )
      return { error: "runtime-site-mismatch" } as const;
  }
  return { binding };
}
