import { webTrigger } from "@forge/api";
import { kvs } from "@forge/kvs";
import { inspectConnection, pageConnections } from "./connection-storage";
import { peerEndpointHostname, peerEndpointIssue } from "./peer-endpoint";

const moduleKey = "workdown-peer";

/** Repair steps in run order; traces and failures name one of these. */
const repairSteps = [
  "check-claim",
  "connection-inventory",
  "list-before",
  "claim-once",
  "force-create",
  "verify-replacement",
  "recheck-connection-inventory",
  "retire-mismatched",
  "verify-retirement",
  "ordinary-lookup",
] as const;
type RepairStep = (typeof repairSteps)[number];

/** True only when the deployment is armed for, and the caller names, this installation. */
function targetConfirmed(installationId: string, payload: unknown) {
  return (
    !!installationId &&
    process.env["WORKDOWN_PEER_REPAIR_TARGET"] === installationId &&
    typeof payload === "object" &&
    payload !== null &&
    "installationId" in payload &&
    payload.installationId === installationId
  );
}

/** A valid URL for another installation, so it is safe to retire here. */
function safelyMismatched(url: string, installationId: string) {
  const hostname = peerEndpointHostname(url);
  if (
    !hostname ||
    peerEndpointIssue(url, installationId) !== "hostname-installation-mismatch"
  )
    return false;
  return peerEndpointIssue(url, hostname.split(".")[0] ?? "") === undefined;
}

async function list() {
  return new Set(
    (await webTrigger.queryUrls(moduleKey))
      .filter((entry) => entry.moduleKey === moduleKey)
      .map(({ url }) => url),
  );
}

/** Every recorded Peer Connection is revoked, and the page is complete. */
async function inventoryIsClear() {
  const page = await pageConnections(100);
  if (page.nextCursor) return false;
  const lifecycles = await Promise.all(
    page.results.map(({ value }) => inspectConnection(value)),
  );
  return lifecycles.every(({ payload }) => payload.record.state === "revoked");
}

const claimKey = (installationId: string) =>
  `peer-endpoint-repair:v1:${installationId}`;

async function claimHeld(installationId: string) {
  return (await kvs.get(claimKey(installationId))) !== undefined;
}

/** Records the one-time claim; a failed write is rechecked, not retried. */
async function claimRepair(installationId: string) {
  try {
    await kvs.set(claimKey(installationId), true, {
      keyPolicy: "FAIL_IF_EXISTS",
    });
    return "claimed";
  } catch {
    // A concurrent run may have claimed first; otherwise nothing changed.
    return (await claimHeld(installationId))
      ? "repair-already-claimed"
      : "claim-not-recorded";
  }
}

/**
 * Repairs one installation's mismatched `workdown-peer` endpoints, at most
 * once. The claim is permanent: after it, a failure may already have created
 * or deleted a URL, and repeating a force-create risks extra endpoints that
 * peers may hold, so a human inspects the inventory instead. Only a reviewed
 * change to the claim key version resets it.
 */
export async function repairPeerEndpoint(
  installationId: string,
  payload: unknown,
  log: (fields: Record<string, unknown>) => void,
) {
  const denied = (reason: string) => {
    log({ outcome: "denied", reason });
    return { ok: false, code: -32001, reason } as const;
  };
  if (!targetConfirmed(installationId, payload))
    return denied("target-not-confirmed");

  const issue = (url: string) => peerEndpointIssue(url, installationId);
  const safeToRetire = (url: string) => safelyMismatched(url, installationId);
  let step: RepairStep = "check-claim";
  let retiredCount = 0;
  const trace = (fields: Record<string, unknown>) =>
    log({ step, runtimeInstallationId: installationId, ...fields });
  const advance = (next: RepairStep) => {
    step = next;
    trace({ outcome: "started", retiredCount });
  };
  const failed = (reason: string) => {
    const outcome =
      repairSteps.indexOf(step) >= repairSteps.indexOf("force-create")
        ? "partial"
        : "failed";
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
  // Neither outcome changed anything, but only a held claim forbids a rerun.
  const refuseClaim = (
    reason: "repair-already-claimed" | "claim-not-recorded",
  ) => (reason === "repair-already-claimed" ? denied(reason) : failed(reason));
  try {
    advance("check-claim");
    if (await claimHeld(installationId))
      return denied("repair-already-claimed");

    advance("connection-inventory");
    if (!(await inventoryIsClear()))
      return denied("connection-inventory-not-clear");

    advance("list-before");
    const before = await list();
    const candidates = [...before].filter(safeToRetire);
    trace({
      outcome: "completed",
      endpointCount: before.size,
      candidateCount: candidates.length,
    });
    if (!candidates.length) return denied("no-mismatched-endpoint-to-retire");

    advance("claim-once");
    const claim = await claimRepair(installationId);
    if (claim !== "claimed") return refuseClaim(claim);

    advance("force-create");
    const replacement = await webTrigger.getUrl(moduleKey, true);
    const replacementIssue = issue(replacement);
    trace({
      outcome: "completed",
      hostname: peerEndpointHostname(replacement),
      issue: replacementIssue,
    });
    if (replacementIssue || before.has(replacement))
      return failed("replacement-not-new-and-valid");

    advance("verify-replacement");
    const afterCreate = await list();
    if (!afterCreate.has(replacement))
      return failed("replacement-not-registered");
    const remaining = candidates.filter((url) => afterCreate.has(url));

    advance("recheck-connection-inventory");
    if (!(await inventoryIsClear()))
      return failed("connection-inventory-not-clear");

    advance("retire-mismatched");
    for (const url of remaining) {
      trace({
        outcome: "started",
        hostname: peerEndpointHostname(url),
        retiredCount,
      });
      await webTrigger.deleteUrl(url);
      retiredCount++;
    }

    advance("verify-retirement");
    const afterRetirement = await list();
    const retirementVerified =
      afterRetirement.has(replacement) &&
      !candidates.some((url) => afterRetirement.has(url));
    if (!retirementVerified)
      return failed("unexpected-inventory-after-retirement");

    advance("ordinary-lookup");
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
