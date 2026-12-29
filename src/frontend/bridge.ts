import { invoke, rovo, view } from "@forge/bridge";
import type { Commands } from "../rpc/generated/contract";
import type { PeerCall, PeerCommands, Result } from "./connection-workflow";

export type ReceivedBug = Commands["document.get"]["result"] & {
  state: "ready";
  title: string;
  description: string;
  sourceUrl?: string;
  key?: string;
  status?: string;
  priority?: string;
  updatedAt?: string;
};

type FrontendCommands = PeerCommands & {
  "bugSharing.get": {
    params: Record<string, never>;
    result: Commands["bugSharing.get"]["result"];
  };
  "bugSharing.set": {
    params: Pick<Commands["bugSharing.set"]["params"], "connectionId">;
    result: Commands["bugSharing.set"]["result"];
  };
  "document.get": {
    params: Commands["document.get"]["params"];
    result: ReceivedBug;
  };
  "logs.list": Commands["logs.list"];
};

export { invoke, view };

export async function openScoutForInvitationFailure(): Promise<boolean> {
  try {
    if (!(await rovo.isEnabled())) return false;
    await rovo.open({
      type: "forge",
      agentName: "SCG Scout",
      agentKey: "scg-scout",
      prompt:
        "Help me troubleshoot an outgoing Workdown invitation that did not return a bundle. Check recent Peer Connection setup events in Operational logs for this site and suggest what to do next.",
    });
    return true;
  } catch {
    return false;
  }
}

function failedCommand(error: unknown): Result<never> {
  const code =
    error && typeof error === "object" && "code" in error
      ? error.code
      : undefined;
  return { ok: false, code: typeof code === "number" ? code : -32603 };
}

function parseOverview<Value>(response: object): Result<Value> {
  if ("ok" in response) {
    if (response.ok === false) return failedCommand(response);
    if (
      response.ok === true &&
      "result" in response &&
      response.result !== undefined
    )
      return { ok: true, result: response.result as Value };
  }
  return { ok: false, code: -32603 };
}

export async function callCommand<M extends keyof FrontendCommands>(
  method: M,
  params: FrontendCommands[M]["params"],
): Promise<Result<FrontendCommands[M]["result"]>> {
  type Value = FrontendCommands[M]["result"];
  try {
    const raw: unknown = await invoke(method, params);
    const response =
      raw && typeof raw === "object" && "body" in raw ? raw.body : raw;
    if (!response || typeof response !== "object")
      return { ok: false, code: -32603 };
    if (method === "connections.overview")
      return parseOverview<Value>(response);
    if ("error" in response) return failedCommand(response.error);
    if ("result" in response && response.result !== undefined)
      return { ok: true, result: response.result as Value };
  } catch {
    // Transport failures use the same fallback as malformed replies.
  }
  return { ok: false, code: -32603 };
}

export const callPeer: PeerCall = callCommand;
