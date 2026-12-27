import ForgeReconciler, {
  Button,
  Label,
  SectionMessage,
  Select,
  Stack,
  Text,
} from "@forge/react";
import { useEffect, useReducer } from "react";
import type { Commands } from "../rpc/generated/contract";
import { invoke } from "./bridge";
import {
  bugSharingViewReducer,
  canSaveBugSharing,
  type BugSharingSettingsResult as Settings,
} from "./bug-sharing-settings-state";
import type { Result } from "./connection-workflow";

type Saved = Commands["bugSharing.set"]["result"];

async function callSettings<T>(
  call: () => ReturnType<typeof invoke<Result<T>>>,
): Promise<Result<T> | undefined> {
  try {
    const response = await call();
    return response && "ok" in response ? response : undefined;
  } catch {
    return undefined;
  }
}
const off = { value: "off", label: "Off" };
const label = ({
  connectionId,
  destinationCloudId,
}: Settings["connections"][number]) =>
  `${destinationCloudId} · Connector ${connectionId}`;

export function BugSharingSettings() {
  const [page, dispatch] = useReducer(bugSharingViewReducer, {
    kind: "loading",
  });
  const saving = page.kind === "ready" && page.save === "saving";
  const pendingConnector = saving ? page.selected : undefined;

  useEffect(() => {
    if (page.kind !== "loading") return;
    let mounted = true;
    void callSettings(() => invoke<Result<Settings>>("bugSharing.get")).then(
      (response) => {
        if (mounted) dispatch({ type: "loaded", response });
      },
    );
    return () => {
      mounted = false;
    };
  }, [page.kind]);

  useEffect(() => {
    if (pendingConnector === undefined) return;
    void callSettings(() =>
      invoke<Result<Saved>>("bugSharing.set", {
        connectionId: pendingConnector,
      }),
    ).then((response) => dispatch({ type: "saved", response }));
  }, [pendingConnector]);

  if (page.kind === "loading")
    return <Text>Loading Bug sharing settings…</Text>;
  if (page.kind === "denied")
    return (
      <SectionMessage appearance="warning">
        <Text>
          Only a Jira Project Admin can manage Bug sharing for this project.
        </Text>
      </SectionMessage>
    );
  if (page.kind !== "ready")
    return (
      <Stack space="space.150">
        <SectionMessage appearance="error">
          <Text>Bug sharing settings couldn’t be loaded.</Text>
        </SectionMessage>
        <Button onClick={() => dispatch({ type: "retry" })}>Retry</Button>
      </Stack>
    );

  const { settings, selected } = page;
  const options = [
    off,
    ...settings.connections.map((connection) => ({
      value: connection.connectionId,
      label: label(connection),
    })),
  ];
  const unavailable =
    settings.connectionId !== null &&
    !settings.connections.some(
      (connection) => connection.connectionId === settings.connectionId,
    );
  const selectedOption = options.find(
    ({ value }) => value === (selected ?? off.value),
  ) ?? { value: selected ?? off.value, label: "Unavailable Connector" };

  return (
    <Stack space="space.150">
      <SectionMessage appearance="warning">
        <Text>
          Saving a Connector shares all eligible Bugs in this project, including
          existing Bugs. Destination readers don’t need access to this project.
          Bug descriptions may contain sensitive text and aren’t redacted.
        </Text>
        <Text>
          Changing the Connector or turning sharing off won’t withdraw copies
          already delivered.
        </Text>
      </SectionMessage>
      {unavailable && (
        <SectionMessage appearance="warning">
          <Text>
            The saved Connector is no longer available. Choose an available
            Connector or turn sharing off.
          </Text>
        </SectionMessage>
      )}
      {settings.connections.length === 0 && (
        <Text>
          No outgoing Connectors are ready. Ask a Site Admin to set one up.
        </Text>
      )}
      <Text>
        Saved setting:{" "}
        {settings.connectionId === null
          ? "Off"
          : (options.find(({ value }) => value === settings.connectionId)
              ?.label ?? "Unavailable Connector")}
      </Text>
      <Stack space="space.050">
        <Label labelFor="bug-sharing-connector">Connector</Label>
        <Select
          inputId="bug-sharing-connector"
          value={selectedOption}
          options={options}
          isDisabled={saving}
          onChange={(option) => {
            if (!option) return;
            dispatch({
              type: "selected",
              connectionId: option.value === off.value ? null : option.value,
            });
          }}
        />
      </Stack>
      <Button
        appearance="primary"
        isDisabled={!canSaveBugSharing(page)}
        onClick={() => dispatch({ type: "save" })}
      >
        {saving ? "Saving…" : "Save"}
      </Button>
      {page.save === "saved" && (
        <SectionMessage appearance="success">
          <Text>Bug sharing settings saved.</Text>
        </SectionMessage>
      )}
      {page.save === "failed" && (
        <SectionMessage appearance="error">
          <Text>
            Bug sharing settings couldn’t be saved. Try again or reopen the page
            to check the current setting.
          </Text>
        </SectionMessage>
      )}
    </Stack>
  );
}

ForgeReconciler.render(<BugSharingSettings />);
