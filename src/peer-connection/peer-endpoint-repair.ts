import { webTrigger } from "@forge/api";
import { kvs } from "@forge/kvs";
import { peerEndpointHostname, peerEndpointIssue } from "../peer-handshake";
import { pageConnections } from "./connection-storage";

const moduleKey = "workdown-peer";

export async function repairPeerEndpoint(
  installationId: string,
  payload: unknown,
  log: (fields: Record<string, unknown>) => void,
) {
  const denied = (reason: string) => {
    log({ outcome: "denied", reason });
    return { ok: false, code: -32001, reason } as const;
  };
  if (
    !installationId ||
    process.env["WORKDOWN_PEER_REPAIR_TARGET"] !== installationId ||
    typeof payload !== "object" ||
    payload === null ||
    !("installationId" in payload) ||
    payload.installationId !== installationId
  )
    return denied("target-not-confirmed");

  const issue = (url: string) => peerEndpointIssue(url, installationId);
  const safeToRetire = (url: string) => {
    const hostname = peerEndpointHostname(url);
    if (!hostname || issue(url) !== "hostname-installation-mismatch")
      return false;
    return peerEndpointIssue(url, hostname.split(".")[0] ?? "") === undefined;
  };
  const list = async () =>
    new Set(
      (await webTrigger.queryUrls(moduleKey))
        .filter((entry) => entry.moduleKey === moduleKey)
        .map(({ url }) => url),
    );
  const inventoryIsClear = async () => {
    const page = await pageConnections(100);
    return (
      !page.nextCursor &&
      page.results.every(({ value }) => value.state === "revoked")
    );
  };
  let step = "connection-inventory";
  let mutationAttempted = false;
  let retiredCount = 0;
  const trace = (fields: Record<string, unknown>) =>
    log({ step, runtimeInstallationId: installationId, ...fields });
  const failed = (reason: string) => {
    const outcome = mutationAttempted ? "partial" : "failed";
    trace({ outcome, reason, retiredCount });
    return {
      ok: false,
      code: -32603,
      outcome,
      step,
      reason,
      retiredCount,
    } as const;
  };
  try {
    if (!(await inventoryIsClear()))
      return denied("connection-inventory-not-clear");

    step = "list-before";
    const before = await list();
    const candidates = [...before].filter(safeToRetire);
    trace({
      outcome: "completed",
      endpointCount: before.size,
      candidateCount: candidates.length,
    });
    if (!candidates.length) return denied("no-mismatched-endpoint-to-retire");

    step = "claim-once";
    // Keep the claim after an uncertain write; do not retry automatically.
    await kvs.set(`peer-endpoint-repair:v1:${installationId}`, true, {
      keyPolicy: "FAIL_IF_EXISTS",
    });

    step = "force-create";
    mutationAttempted = true;
    trace({ outcome: "started" });
    const replacement = await webTrigger.getUrl(moduleKey, true);
    const replacementIssue = issue(replacement);
    trace({
      outcome: "completed",
      hostname: peerEndpointHostname(replacement),
      issue: replacementIssue,
    });
    if (replacementIssue || before.has(replacement))
      return failed("replacement-not-new-and-valid");

    step = "verify-replacement";
    const afterCreate = await list();
    if (!afterCreate.has(replacement))
      return failed("replacement-not-registered");
    const remaining = candidates.filter((url) => afterCreate.has(url));
    step = "recheck-connection-inventory";
    if (!(await inventoryIsClear()))
      return failed("connection-inventory-not-clear");

    step = "retire-mismatched";
    for (const url of remaining) {
      trace({
        outcome: "started",
        hostname: peerEndpointHostname(url),
        retiredCount,
      });
      await webTrigger.deleteUrl(url);
      retiredCount++;
    }

    step = "verify-retirement";
    const afterRetirement = await list();
    if (
      !afterRetirement.has(replacement) ||
      candidates.some((url) => afterRetirement.has(url))
    )
      return failed("unexpected-inventory-after-retirement");

    step = "ordinary-lookup";
    trace({ outcome: "started", retiredCount });
    const selected = await webTrigger.getUrl(moduleKey);
    if (issue(selected) || !afterRetirement.has(selected))
      return failed("ordinary-lookup-not-registered-and-valid");
    trace({
      outcome: "completed",
      hostname: peerEndpointHostname(selected),
      retiredCount,
    });
    return {
      ok: true,
      result: {
        outcome: "repaired",
        retiredCount,
        hostname: peerEndpointHostname(selected),
      },
    } as const;
  } catch {
    return failed("operation-failed");
  }
}
