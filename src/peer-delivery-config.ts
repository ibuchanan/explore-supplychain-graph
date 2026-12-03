import { getAppContext } from "@forge/api";

export function realPeerDeliveryEnabled(): boolean {
  const allowed = process.env["WORKDOWN_REAL_PEER_INSTALLATIONS"];
  if (!allowed) return false;
  const id = getAppContext().installationAri?.installationId;
  return !!id && allowed.split(",").some((entry) => entry.trim() === id);
}
