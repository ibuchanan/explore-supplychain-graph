import { invoke, rovo, view } from "@forge/bridge";
import type { PeerCommands, Result } from "./connection-workflow";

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

export async function callPeer<M extends keyof PeerCommands>(
  method: M,
  params: PeerCommands[M]["params"],
): Promise<Result<PeerCommands[M]["result"]>> {
  try {
    const response = await invoke<Result<PeerCommands[M]["result"]>>(
      method,
      params,
    );
    return "ok" in response ? response : { ok: false, code: -32603 };
  } catch {
    return { ok: false, code: -32603 };
  }
}
