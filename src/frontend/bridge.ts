import { invoke } from "@forge/bridge";
import type { PeerCommands, Result } from "./connection-workflow";

export { invoke };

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
