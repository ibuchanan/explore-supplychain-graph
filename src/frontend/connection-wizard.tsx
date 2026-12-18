import {
  Button,
  DynamicTable,
  EmptyState,
  Heading,
  Inline,
  Label,
  Lozenge,
  SectionMessage,
  Spinner,
  Stack,
  Text,
  TextArea,
  Textfield,
} from "@forge/react";
import { useEffect, useState, useSyncExternalStore } from "react";
import { callPeer, openScoutForInvitationFailure } from "./bridge";
import {
  type Connection,
  canAccept,
  createConnectionWorkflow,
  nextStep,
} from "./connection-workflow";

const setupHeading = {
  choose: "Choose how to connect",
  send: "Create an outgoing invitation",
  receive: "Import an incoming invitation",
  share: "Invitation created",
};

function InvitationScoutHelp() {
  const [unavailable, setUnavailable] = useState(false);
  return unavailable ? (
    <Text>
      Could not open SCG Scout here. If Rovo Chat is available on this site,
      open it and select SCG Scout. Otherwise, check Operational logs and ask
      your Site Admin for help.
    </Text>
  ) : (
    <Button
      onClick={async () =>
        setUnavailable(!(await openScoutForInvitationFailure()))
      }
    >
      Ask SCG Scout
    </Button>
  );
}

export function ConnectionWizard({
  onOpenOperationalLogs,
}: {
  onOpenOperationalLogs?: () => void;
} = {}) {
  const [workflow] = useState(() =>
    createConnectionWorkflow({ call: callPeer }),
  );
  const {
    site,
    page,
    listError,
    actionError,
    busy,
    step,
    cloudId,
    environmentId,
    bundle,
    rowError,
    acceptingId,
    confirmId,
    canAdd,
    canActOnRow,
    canConfirm,
    canAuthorize,
    canImport,
    cloudIdError,
    invitationText,
    environmentIdError,
  } = useSyncExternalStore(workflow.subscribe, workflow.getSnapshot);
  const [detailsId, setDetailsId] = useState<string>();
  const [showSite, setShowSite] = useState(false);
  const empty = !!page && page.connections.length === 0 && !listError;
  const createAction = canAdd ? (
    <Button appearance="primary" onClick={workflow.add}>
      Create connection
    </Button>
  ) : undefined;
  const diagnostics = onOpenOperationalLogs && (
    <Stack space="space.050">
      <Text>Operational logs are not filtered by Connection.</Text>
      <Button onClick={onOpenOperationalLogs}>Open Operational logs</Button>
    </Stack>
  );
  const details = page?.connections.find(
    ({ connectionId }) => connectionId === detailsId,
  );
  useEffect(() => {
    void workflow.refresh();
  }, [workflow]);

  return (
    <Stack space="space.200">
      <Heading as="h2" size="large">
        Connections
      </Heading>
      <Text>
        A Peer Connection shares Workdown in one direction. Sharing back
        requires a separate Peer Connection.
      </Text>
      {!empty && createAction}
      {site && (
        <Button appearance="subtle" onClick={() => setShowSite(!showSite)}>
          {showSite ? "Hide site details" : "Show site details"}
        </Button>
      )}
      {site && showSite && (
        <Stack space="space.100">
          <Text weight="bold">Site details</Text>
          <SiteField
            id="site-cloud-id"
            label="Jira cloud ID"
            value={site.cloudId}
          />
          <SiteField
            id="site-environment-id"
            label="Forge environment ID"
            value={site.environmentId}
          />
        </Stack>
      )}
      {!site && page && !busy && (
        <Text>Site details are unavailable. Try refreshing.</Text>
      )}
      {step === "send" || step === "share" ? (
        <OutgoingInvitation
          step={step}
          busy={busy}
          actionError={actionError}
          cloudId={cloudId}
          cloudIdError={cloudIdError}
          environmentId={environmentId}
          environmentIdError={environmentIdError}
          canAuthorize={canAuthorize}
          invitationText={invitationText}
          onCloudIdChange={workflow.setCloudId}
          onEnvironmentIdChange={workflow.setEnvironmentId}
          onAuthorize={workflow.authorize}
          onClose={workflow.close}
          onOpenOperationalLogs={onOpenOperationalLogs}
        />
      ) : (
        step && (
          <Stack space="space.100">
            <Heading as="h3" size="medium">
              {setupHeading[step]}
            </Heading>
            {actionError && (
              <SectionMessage appearance="error">
                <Stack space="space.100">
                  <Text>{actionError}</Text>
                </Stack>
              </SectionMessage>
            )}
            {step === "choose" && (
              <Inline space="space.100" shouldWrap>
                <Button onClick={() => workflow.choose("send")}>
                  Invite to send
                </Button>
                <Button onClick={() => workflow.choose("receive")}>
                  Import invitation to receive
                </Button>
              </Inline>
            )}
            {step === "receive" && (
              <Stack space="space.100">
                <Text>
                  Invitations do not appear here by themselves. Paste the
                  invitation the Source Site Admin gave you.
                </Text>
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
            <Button isDisabled={busy} onClick={workflow.close}>
              Cancel
            </Button>
          </Stack>
        )
      )}
      {busy && <Spinner label="Working with Peer Connections" />}
      {listError && (
        <SectionMessage appearance="error">{listError}</SectionMessage>
      )}
      {rowError && (
        <SectionMessage appearance="error">
          <Stack space="space.100">
            <Text>{rowError}</Text>
            {diagnostics}
          </Stack>
        </SectionMessage>
      )}
      <Inline space="space.100" shouldWrap>
        <Button isDisabled={busy} onClick={() => void workflow.refresh()}>
          Refresh
        </Button>
      </Inline>
      {empty && !step && (
        <EmptyState
          headingLevel={3}
          header="No Peer Connections yet."
          description="Create a Peer Connection to send curated Jira work or receive Workdown from another site. To receive, import the invitation the Source Site Admin gives you; invitations are not delivered automatically."
          primaryAction={createAction}
        />
      )}
      {page &&
        (page.connections.length === 0 ? null : (
          <DynamicTable
            label="Peer Connections"
            head={{
              cells: ["Peer", "Direction", "Status", "Next action"].map(
                (content) => ({ key: content, content }),
              ),
            }}
            rows={page.connections.map((connection) =>
              row(
                connection,
                acceptingId === connection.connectionId,
                <ConnectionActions
                  connection={connection}
                  disabled={!canActOnRow}
                  onDetails={() => setDetailsId(connection.connectionId)}
                  onAccept={() => void workflow.accept(connection.connectionId)}
                  onRevoke={() =>
                    workflow.requestRevoke(connection.connectionId)
                  }
                />,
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
        <ConnectionDetails
          details={details}
          diagnostics={diagnostics}
          onClose={() => setDetailsId(undefined)}
        />
      )}
    </Stack>
  );
}

function OutgoingInvitation({
  step,
  busy,
  actionError,
  cloudId,
  cloudIdError,
  environmentId,
  environmentIdError,
  canAuthorize,
  invitationText,
  onCloudIdChange,
  onEnvironmentIdChange,
  onAuthorize,
  onClose,
  onOpenOperationalLogs,
}: {
  step: "send" | "share";
  busy: boolean;
  actionError: string;
  cloudId: string;
  cloudIdError: string;
  environmentId: string;
  environmentIdError: string;
  canAuthorize: boolean;
  invitationText: string;
  onCloudIdChange: (value: string) => void;
  onEnvironmentIdChange: (value: string) => void;
  onAuthorize: () => void;
  onClose: () => void;
  onOpenOperationalLogs: (() => void) | undefined;
}) {
  return (
    <Stack space="space.100">
      <Heading as="h3" size="medium">
        {setupHeading[step]}
      </Heading>
      {actionError && (
        <SectionMessage appearance="error">
          <Stack space="space.100">
            <Text>{actionError}</Text>
            {step === "send" && (
              <>
                <Text>
                  For troubleshooting, look for recent invitation setup events
                  in Operational logs or ask SCG Scout for help.
                </Text>
                <Inline space="space.100" shouldWrap>
                  {onOpenOperationalLogs && (
                    <Button onClick={onOpenOperationalLogs}>
                      Open Operational logs
                    </Button>
                  )}
                  <InvitationScoutHelp />
                </Inline>
              </>
            )}
          </Stack>
        </SectionMessage>
      )}
      {step === "send" && (
        <Stack space="space.100">
          <Text>
            Ask the Destination Site Admin for both IDs. Creating an invitation
            does not complete the Connection, and nothing is sent to the
            Destination automatically: no email or notification. After creating
            it, copy the invitation and give it to the Destination Site Admin,
            who imports it with "Import invitation to receive".
          </Text>
          <Label labelFor="peer-cloud-id">Destination Jira cloud ID</Label>
          <Textfield
            id="peer-cloud-id"
            value={cloudId}
            isInvalid={!!cloudIdError}
            onChange={(event) => onCloudIdChange(event.target.value)}
          />
          {cloudIdError && <Text>{cloudIdError}</Text>}
          <Label labelFor="peer-environment-id">
            Destination Forge environment ID
          </Label>
          <Textfield
            id="peer-environment-id"
            value={environmentId}
            isInvalid={!!environmentIdError}
            onChange={(event) => onEnvironmentIdChange(event.target.value)}
          />
          {environmentIdError && <Text>{environmentIdError}</Text>}
          <Button
            appearance="primary"
            isDisabled={!canAuthorize}
            onClick={() => void onAuthorize()}
          >
            Create invitation
          </Button>
        </Stack>
      )}
      {step === "share" && (
        <Stack space="space.100">
          <Text>
            The invitation is created and Pending. The Connection is not
            complete until the Destination Site Admin accepts it.
          </Text>
          <Heading as="h4" size="small">
            Next steps to finish connecting
          </Heading>
          <Text>
            1. Select all the text in the Invitation box and copy it with your
            keyboard, then send it privately to the Destination Site Admin.
          </Text>
          <Label labelFor="peer-invitation">Invitation</Label>
          <TextArea
            id="peer-invitation"
            value={invitationText}
            isReadOnly
            isMonospaced
            minimumRows={4}
          />
          <Text>
            2. The Destination Site Admin opens Workdown admin on their site and
            selects Import invitation to receive.
          </Text>
          <Text>3. They review the pending row and select Accept.</Text>
          <Text>
            4. Return here and select Refresh. This row becomes Ready.
          </Text>
          <Text>
            The invitation contains a one-time secret. Send it only over a
            private channel, never in chat. It expires in 24 hours and cannot be
            shown again after you select Done. If it is lost or expires, revoke
            the pending row and create a new invitation.
          </Text>
        </Stack>
      )}
      <Button isDisabled={busy} onClick={onClose}>
        {step === "share" ? "Done" : "Cancel"}
      </Button>
    </Stack>
  );
}

/**
 * A read-only field. Forge UI Kit cannot write to the clipboard, so the admin
 * selects the value and copies it with the keyboard.
 */
function SiteField({
  id,
  label,
  value,
}: {
  id: string;
  label: string;
  value: string;
}) {
  return (
    <Stack space="space.050">
      <Label labelFor={id}>{label}</Label>
      <Textfield id={id} value={value} isReadOnly isMonospaced />
    </Stack>
  );
}

function ConnectionActions({
  connection,
  disabled,
  onDetails,
  onAccept,
  onRevoke,
}: {
  connection: Connection;
  disabled: boolean;
  onDetails: () => void;
  onAccept: () => void;
  onRevoke: () => void;
}) {
  return (
    <Inline space="space.050" shouldWrap>
      <Button onClick={onDetails}>View details</Button>
      {canAccept(connection) && (
        <Button isDisabled={disabled} onClick={onAccept}>
          {connection.state === "active"
            ? "Retry readiness"
            : connection.acceptanceProgress === "unconfirmed"
              ? "Retry acceptance"
              : "Accept"}
        </Button>
      )}
      {connection.state !== "revoked" && (
        <Button isDisabled={disabled} onClick={onRevoke}>
          Revoke
        </Button>
      )}
    </Inline>
  );
}

function ConnectionDetails({
  details,
  diagnostics,
  onClose,
}: {
  details: Connection;
  diagnostics: React.ReactNode;
  onClose: () => void;
}) {
  const pending = details.state === "pending";
  const incomplete =
    pending ||
    (details.state === "active" && details.readiness !== "confirmed");
  return (
    <SectionMessage title="Peer Connection details">
      <Stack space="space.050">
        <Text>Connection ID: {details.connectionId}</Text>
        <Text>Peer Jira cloud ID: {details.peer.cloudId}</Text>
        <Text>Peer Forge environment ID: {details.peer.environmentId}</Text>
        {details.peer.installationId && (
          <Text>Peer installation ID: {details.peer.installationId}</Text>
        )}
        {pending && (
          <Text>Invitation expires: {details.invitationExpiresAt} (UTC)</Text>
        )}
        {pending && details.direction === "incoming" && (
          <Text>The Source identity is supplied by the invitation.</Text>
        )}
        {details.revocationNotification && (
          <Text>
            Peer revocation notification: {details.revocationNotification}
          </Text>
        )}
        {details.withdrawal && (
          <>
            <Text>Storage withdrawal: {details.withdrawal.storage.state}</Text>
            <Text>
              Teamwork Graph withdrawal: {details.withdrawal.twg.state}
            </Text>
          </>
        )}
        {incomplete && diagnostics}
        <Button onClick={onClose}>Close details</Button>
      </Stack>
    </SectionMessage>
  );
}

function connectionStatus(connection: Connection, accepting: boolean) {
  const { state, readiness, invitationExpired, acceptanceProgress } =
    connection;
  if (accepting)
    return {
      label: state === "active" ? "Checking readiness" : "Accepting",
      appearance: "warning",
    } as const;
  if (state === "revoked")
    return { label: "Revoked", appearance: "neutral" } as const;
  if (state === "active")
    return readiness === "confirmed"
      ? ({ label: "Ready", appearance: "success" } as const)
      : ({ label: "Readiness unconfirmed", appearance: "warning" } as const);
  if (invitationExpired)
    return { label: "Invitation expired", appearance: "warning" } as const;
  if (acceptanceProgress === "unconfirmed")
    return { label: "Acceptance unconfirmed", appearance: "warning" } as const;
  return { label: "Pending", appearance: "warning" } as const;
}

function row(
  connection: Connection,
  accepting: boolean,
  actions: React.ReactNode,
) {
  const { connectionId, peer, direction } = connection;
  const { label, appearance } = connectionStatus(connection, accepting);
  const hint = accepting ? "" : nextStep(connection);
  return {
    key: connectionId,
    cells: [
      { key: "site", content: <Text maxLines={1}>{peer.cloudId}</Text> },
      {
        key: "direction",
        content: direction === "incoming" ? "Receive" : "Send",
      },
      {
        key: "status",
        content: (
          <Stack space="space.050">
            <Lozenge appearance={appearance}>{label}</Lozenge>
            {hint && <Text>{hint}</Text>}
          </Stack>
        ),
      },
      { key: "actions", content: actions },
    ],
  };
}
