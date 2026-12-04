import { invoke } from "@forge/bridge";
import {
  Button,
  DynamicTable,
  Inline,
  Label,
  SectionMessage,
  Spinner,
  Stack,
  Text,
  Textfield,
} from "@forge/react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { Commands } from "../rpc/generated/contract";

type Connection = Commands["connections.import"]["result"];
type Page = Commands["connections.list"]["result"];
type Site = Commands["connections.invite"]["params"]["destination"];
type Invitation = Commands["connections.invite"]["result"];
type Result<T> = { ok: true; result: T } | { ok: false; code: number };
type PeerCommands = Pick<
  Commands,
  | "connections.list"
  | "connections.invite"
  | "connections.import"
  | "connections.accept"
  | "connections.revoke"
> & {
  "connections.siteDetails": { params: Record<string, never>; result: Site };
};

async function call<M extends keyof PeerCommands>(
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

const errors: Record<number, string> = {
  [-32001]: "You need current Jira Site Admin permission.",
  [-32602]: "Check the supplied details and try again.",
  [-32016]: "This invitation was rejected. Check the bundle and its expiry.",
  [-32017]: "This invitation was already recorded. Check the Connections list.",
  [-32018]:
    "Acceptance has not been confirmed. Check the local status before retrying.",
  [-32019]:
    "Delivery readiness has not been confirmed. Check the local status before retrying.",
};

export function ConnectionWizard() {
  const [site, setSite] = useState<Site>();
  const [page, setPage] = useState<Page>();
  const [listError, setListError] = useState("");
  const [actionError, setActionError] = useState("");
  const [copyMessage, setCopyMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const [step, setStep] = useState<"choose" | "send" | "receive" | "copy">();
  const [direction, setDirection] = useState<"send" | "receive">();
  const [cloudId, setCloudId] = useState("");
  const [environmentId, setEnvironmentId] = useState("");
  const [invitation, setInvitation] = useState<Invitation>();
  const [bundle, setBundle] = useState("");
  const [rowError, setRowError] = useState("");
  const [confirmId, setConfirmId] = useState<string>();
  const [detailsId, setDetailsId] = useState<string>();
  const details = page?.connections.find(
    ({ connectionId }) => connectionId === detailsId,
  );
  const mutationDisabled = busy || !!step || !!listError;

  async function revoke(connectionId: string) {
    setConfirmId(undefined);
    setRowError("");
    const response = await call("connections.revoke", { connectionId });
    if (!response.ok)
      setRowError(
        errors[response.code] ??
          "Could not confirm revocation. Check the list before trying again.",
      );
    await load();
  }

  const load = useCallback(async (cursor?: string) => {
    setListError("");
    const response = await call("connections.list", cursor ? { cursor } : {});
    if (!response.ok) {
      setListError(
        errors[response.code] ??
          "Could not load Peer Connections. Try refreshing.",
      );
      return;
    }
    const next = response.result;
    setPage((previous) =>
      cursor && previous
        ? {
            ...next,
            connections: [...previous.connections, ...next.connections],
          }
        : next,
    );
  }, []);

  const refresh = useCallback(async () => {
    await Promise.all([
      load(),
      call("connections.siteDetails", {}).then((response) => {
        setSite(response.ok ? response.result : undefined);
      }),
    ]);
  }, [load]);

  const run = useCallback(async (action: () => Promise<void>) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    try {
      await action();
    } finally {
      running.current = false;
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    void run(refresh);
  }, [refresh, run]);

  function close() {
    setStep(undefined);
    setDirection(undefined);
    setCloudId("");
    setEnvironmentId("");
    setInvitation(undefined);
    setBundle("");
    setActionError("");
    setCopyMessage("");
  }

  async function copy(value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopyMessage("Copied to clipboard.");
    } catch {
      setCopyMessage("Could not copy to clipboard. Try again.");
    }
  }

  async function authorize() {
    setActionError("");
    const response = await call("connections.invite", {
      destination: {
        cloudId: cloudId.trim(),
        environmentId: environmentId.trim(),
      },
    });
    if (response.ok) {
      setInvitation(response.result);
      setStep("copy");
    } else {
      setActionError(
        errors[response.code] ??
          "Could not confirm the invitation. Check the list before trying again.",
      );
    }
    await load();
  }

  async function importInvitation() {
    setActionError("");
    setBundle("");
    let value: Invitation;
    try {
      value = JSON.parse(bundle);
    } catch {
      setActionError("Paste a valid invitation bundle.");
      return;
    }
    const response = await call("connections.import", { invitation: value });
    if (response.ok) close();
    else
      setActionError(
        errors[response.code] ??
          "Could not confirm the import. Check the list before trying again.",
      );
    await load();
  }

  async function accept(connectionId: string) {
    setRowError("");
    const response = await call("connections.accept", { connectionId });
    if (!response.ok)
      setRowError(
        errors[response.code] ??
          "Could not confirm acceptance. Check the list before trying again.",
      );
    await load();
  }

  return (
    <Stack space="space.200">
      <Inline space="space.100" shouldWrap>
        <Button
          appearance="primary"
          isDisabled={mutationDisabled || !!confirmId || !page}
          onClick={() => setStep("choose")}
        >
          Add connector
        </Button>
        <Button isDisabled={busy} onClick={() => void run(refresh)}>
          Refresh
        </Button>
      </Inline>
      {site && (
        <Stack space="space.050">
          <Text weight="bold">Site details</Text>
          <Text>Jira cloud ID: {site.cloudId}</Text>
          <Button onClick={() => void copy(site.cloudId)}>
            Copy Jira cloud ID
          </Button>
          <Text>Forge environment ID: {site.environmentId}</Text>
          <Button onClick={() => void copy(site.environmentId)}>
            Copy Forge environment ID
          </Button>
        </Stack>
      )}
      {!site && page && !busy && (
        <Text>Site details are unavailable. Try refreshing.</Text>
      )}
      {copyMessage && <SectionMessage>{copyMessage}</SectionMessage>}
      {step && (
        <Stack space="space.100">
          <Text weight="bold">Peer Connection</Text>
          <Text>
            Sharing is one way. Sharing back requires a separate Peer
            Connection.
          </Text>
          {actionError && (
            <SectionMessage appearance="error">{actionError}</SectionMessage>
          )}
          {step === "choose" && (
            <Inline space="space.100" shouldWrap>
              <Button
                isSelected={direction === "send"}
                onClick={() => setDirection("send")}
              >
                Invite to send
              </Button>
              <Button
                isSelected={direction === "receive"}
                onClick={() => setDirection("receive")}
              >
                Import invitation to receive
              </Button>
              <Button
                isDisabled={!direction}
                onClick={() => setStep(direction)}
              >
                Next
              </Button>
            </Inline>
          )}
          {step === "send" && (
            <Stack space="space.100">
              <Label labelFor="peer-cloud-id">Destination Jira cloud ID</Label>
              <Textfield
                id="peer-cloud-id"
                value={cloudId}
                onChange={(event) => setCloudId(event.target.value)}
              />
              <Label labelFor="peer-environment-id">
                Destination Forge environment ID
              </Label>
              <Textfield
                id="peer-environment-id"
                value={environmentId}
                onChange={(event) => setEnvironmentId(event.target.value)}
              />
              <Button
                appearance="primary"
                isDisabled={
                  busy ||
                  !!listError ||
                  !cloudId.trim() ||
                  !environmentId.trim()
                }
                onClick={() => void run(authorize)}
              >
                Authorize
              </Button>
            </Stack>
          )}
          {step === "receive" && (
            <Stack space="space.100">
              <Label labelFor="peer-bundle">Invitation bundle</Label>
              <Textfield
                id="peer-bundle"
                type="password"
                value={bundle}
                onChange={(event) => setBundle(event.target.value)}
              />
              <Text>
                Import saves the invitation. Review the pending row before
                accepting.
              </Text>
              <Button
                appearance="primary"
                isDisabled={busy || !!listError || !bundle.trim()}
                onClick={() => void run(importInvitation)}
              >
                Import
              </Button>
            </Stack>
          )}
          {step === "copy" && invitation && (
            <Stack space="space.100">
              <Text>
                Pending. Share this invitation privately with the Destination
                Site Admin. If it is lost, revoke the pending Connection and
                create a new invitation.
              </Text>
              <Button onClick={() => void copy(JSON.stringify(invitation))}>
                Copy invitation
              </Button>
            </Stack>
          )}
          <Button isDisabled={busy} onClick={close}>
            {step === "copy" ? "Done" : "Cancel"}
          </Button>
        </Stack>
      )}
      {busy && <Spinner label="Working with Peer Connections" />}
      {listError && (
        <SectionMessage appearance="error">{listError}</SectionMessage>
      )}
      {rowError && (
        <SectionMessage appearance="error">{rowError}</SectionMessage>
      )}
      {page &&
        (page.connections.length === 0 ? (
          <Text>No Peer Connections yet.</Text>
        ) : (
          <DynamicTable
            label="Peer Connections"
            head={{
              cells: ["Peer site", "Direction", "Local status", "Actions"].map(
                (content) => ({ key: content, content }),
              ),
            }}
            rows={page.connections.map((connection) =>
              row(
                connection,
                <Inline space="space.050" shouldWrap>
                  <Button onClick={() => setDetailsId(connection.connectionId)}>
                    View details
                  </Button>
                  {connection.direction === "incoming" &&
                    ((connection.state === "pending" &&
                      !connection.invitationExpired) ||
                      (connection.state === "active" &&
                        connection.readiness === "unconfirmed")) && (
                      <Button
                        isDisabled={mutationDisabled || !!confirmId}
                        onClick={() =>
                          void run(() => accept(connection.connectionId))
                        }
                      >
                        {connection.state === "active"
                          ? "Retry readiness"
                          : "Accept"}
                      </Button>
                    )}
                  {connection.state !== "revoked" && (
                    <Button
                      isDisabled={mutationDisabled || !!confirmId}
                      onClick={() => setConfirmId(connection.connectionId)}
                    >
                      Revoke
                    </Button>
                  )}
                </Inline>,
              ),
            )}
          />
        ))}
      {page?.nextCursor && (
        <Button
          isDisabled={busy}
          onClick={() => void run(() => load(page.nextCursor))}
        >
          Load more
        </Button>
      )}
      {confirmId && (
        <SectionMessage appearance="warning" title="Revoke Peer Connection?">
          <Stack space="space.100">
            <Text>Connection ID: {confirmId}</Text>
            <Text>
              This ends local sharing. Peer acknowledgment and withdrawal are
              separate outcomes. Withdrawal cannot recall exported copies or
              undo Automation actions.
            </Text>
            <Inline space="space.100" shouldWrap>
              <Button
                appearance="danger"
                isDisabled={mutationDisabled}
                onClick={() => void run(() => revoke(confirmId))}
              >
                Confirm revoke
              </Button>
              <Button onClick={() => setConfirmId(undefined)}>
                Cancel revoke
              </Button>
            </Inline>
          </Stack>
        </SectionMessage>
      )}
      {details && (
        <SectionMessage title="Peer Connection details">
          <Stack space="space.050">
            <Text>Connection ID: {details.connectionId}</Text>
            <Text>Peer Jira cloud ID: {details.peer.cloudId}</Text>
            <Text>Peer Forge environment ID: {details.peer.environmentId}</Text>
            {details.peer.installationId && (
              <Text>Peer installation ID: {details.peer.installationId}</Text>
            )}
            {details.state === "pending" && (
              <Text>
                Invitation expires: {details.invitationExpiresAt} (UTC)
              </Text>
            )}
            {details.direction === "incoming" &&
              details.state === "pending" && (
                <Text>The Source identity is supplied by the invitation.</Text>
              )}
            {details.revocationNotification && (
              <Text>
                Peer revocation notification: {details.revocationNotification}
              </Text>
            )}
            {details.withdrawal && (
              <>
                <Text>
                  Storage withdrawal: {details.withdrawal.storage.state}
                </Text>
                <Text>
                  Teamwork Graph withdrawal: {details.withdrawal.twg.state}
                </Text>
              </>
            )}
            <Button onClick={() => setDetailsId(undefined)}>
              Close details
            </Button>
          </Stack>
        </SectionMessage>
      )}
    </Stack>
  );
}

function row(connection: Connection, actions: React.ReactNode) {
  const { connectionId, peer, direction, state } = connection;
  const status =
    state === "pending"
      ? `Pending${connection.invitationExpired ? " — invitation expired" : ""}${connection.acceptanceProgress === "unconfirmed" ? " — acceptance unconfirmed" : ""}`
      : state === "active"
        ? `Active${connection.readiness === "confirmed" ? "" : " — readiness unconfirmed"}`
        : "Revoked";
  return {
    key: connectionId,
    cells: [
      { key: "site", content: <Text maxLines={1}>{peer.cloudId}</Text> },
      {
        key: "direction",
        content: direction === "incoming" ? "Receive" : "Send",
      },
      { key: "status", content: status },
      { key: "actions", content: actions },
    ],
  };
}
