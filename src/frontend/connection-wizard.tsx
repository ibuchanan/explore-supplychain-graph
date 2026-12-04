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
import { useEffect, useState, useSyncExternalStore } from "react";
import { callPeer } from "./bridge";
import {
  type Connection,
  canAccept,
  createConnectionWorkflow,
} from "./connection-workflow";

export function ConnectionWizard() {
  const [workflow] = useState(() =>
    createConnectionWorkflow({
      call: callPeer,
      writeClipboard: (value) => navigator.clipboard.writeText(value),
    }),
  );
  const {
    site,
    page,
    listError,
    actionError,
    copyMessage,
    busy,
    step,
    direction,
    cloudId,
    environmentId,
    bundle,
    rowError,
    confirmId,
    canAdd,
    canActOnRow,
    canConfirm,
    canAuthorize,
    canImport,
  } = useSyncExternalStore(workflow.subscribe, workflow.getSnapshot);
  const [detailsId, setDetailsId] = useState<string>();
  const details = page?.connections.find(
    ({ connectionId }) => connectionId === detailsId,
  );
  useEffect(() => {
    void workflow.refresh();
  }, [workflow]);

  return (
    <Stack space="space.200">
      <Inline space="space.100" shouldWrap>
        <Button
          appearance="primary"
          isDisabled={!canAdd}
          onClick={workflow.add}
        >
          Add connector
        </Button>
        <Button isDisabled={busy} onClick={() => void workflow.refresh()}>
          Refresh
        </Button>
      </Inline>
      {site && (
        <Stack space="space.050">
          <Text weight="bold">Site details</Text>
          <Text>Jira cloud ID: {site.cloudId}</Text>
          <Button onClick={() => void workflow.copySite("cloudId")}>
            Copy Jira cloud ID
          </Button>
          <Text>Forge environment ID: {site.environmentId}</Text>
          <Button onClick={() => void workflow.copySite("environmentId")}>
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
                onClick={() => workflow.choose("send")}
              >
                Invite to send
              </Button>
              <Button
                isSelected={direction === "receive"}
                onClick={() => workflow.choose("receive")}
              >
                Import invitation to receive
              </Button>
              <Button isDisabled={!direction} onClick={workflow.next}>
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
                onChange={(event) => workflow.setCloudId(event.target.value)}
              />
              <Label labelFor="peer-environment-id">
                Destination Forge environment ID
              </Label>
              <Textfield
                id="peer-environment-id"
                value={environmentId}
                onChange={(event) =>
                  workflow.setEnvironmentId(event.target.value)
                }
              />
              <Button
                appearance="primary"
                isDisabled={!canAuthorize}
                onClick={() => void workflow.authorize()}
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
                onChange={(event) => workflow.setBundle(event.target.value)}
              />
              <Text>
                Import saves the invitation. Review the pending row before
                accepting.
              </Text>
              <Button
                appearance="primary"
                isDisabled={!canImport}
                onClick={() => void workflow.importInvitation()}
              >
                Import
              </Button>
            </Stack>
          )}
          {step === "copy" && (
            <Stack space="space.100">
              <Text>
                Pending. Share this invitation privately with the Destination
                Site Admin. If it is lost, revoke the pending Connection and
                create a new invitation.
              </Text>
              <Button onClick={() => void workflow.copyInvitation()}>
                Copy invitation
              </Button>
            </Stack>
          )}
          <Button isDisabled={busy} onClick={workflow.close}>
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
                  {canAccept(connection) && (
                    <Button
                      isDisabled={!canActOnRow}
                      onClick={() =>
                        void workflow.accept(connection.connectionId)
                      }
                    >
                      {connection.state === "active"
                        ? "Retry readiness"
                        : "Accept"}
                    </Button>
                  )}
                  {connection.state !== "revoked" && (
                    <Button
                      isDisabled={!canActOnRow}
                      onClick={() =>
                        workflow.requestRevoke(connection.connectionId)
                      }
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
        <Button isDisabled={busy} onClick={() => void workflow.loadMore()}>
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
                isDisabled={!canConfirm}
                onClick={() => void workflow.confirmRevoke()}
              >
                Confirm revoke
              </Button>
              <Button onClick={workflow.cancelRevoke}>Cancel revoke</Button>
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
