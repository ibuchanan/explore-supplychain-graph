import type { CommandContext } from "../adapters/jira/jira";
import { reviewedPolicy } from "./generated/reviewed-policy";

type Method = keyof typeof reviewedPolicy;
type CallPath = CommandContext["callPath"] | "peer";

const contractSiteAdminCommands = new Set(
  Object.entries(reviewedPolicy)
    .filter(
      ([, policy]) =>
        "authority" in policy && policy.authority.includes("jira:administer"),
    )
    .map(([method]) => method),
);

/**
 * The one Site Admin rule the contract cannot express: the HTTP RPC webtrigger
 * admits `workdown.export` only for a Site Admin, while Scout lets any verified
 * Jira user export. Every other path fails closed.
 */
export const appRequiresSiteAdmin = (method: string, callPath: CallPath) =>
  method === "workdown.export" && callPath !== "action";

/** Whether the dispatcher verified Site Admin before the handler ran. */
export const requiresSiteAdmin = (method: string, callPath: CallPath) =>
  contractSiteAdminCommands.has(method) ||
  appRequiresSiteAdmin(method, callPath);

// These handlers verify Project Admin before they resolve a resource.
const projectAdminCommands = new Set<string>([
  "exchange.start",
  "exchange.status",
] satisfies Method[]);

/** The role a handler has verified by the time it records a resolved resource. */
export function verifiedRole(method: string, callPath: CallPath) {
  if (requiresSiteAdmin(method, callPath)) return "site-admin";
  if (projectAdminCommands.has(method)) return "project-admin";
  return "not-established";
}

const readOnlyCommands = new Set<string>([
  "rpc.discover",
  "docs.read",
  "logs.list",
  "connections.list",
  "workdown.export",
  "document.get",
  "exchange.status",
  "publication.status",
  "webhooks.get",
  "bugSharing.get",
] satisfies (Method | "rpc.discover")[]);

export const isReadOnly = (method: string | undefined) =>
  readOnlyCommands.has(method ?? "");
