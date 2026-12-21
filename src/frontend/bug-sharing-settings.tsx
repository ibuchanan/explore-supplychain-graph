import ForgeReconciler, {
  Button,
  Label,
  SectionMessage,
  Select,
  Stack,
  Text,
} from "@forge/react";
import { useEffect, useState } from "react";
import type { Commands } from "../rpc/generated/contract";
import { invoke } from "./bridge";

type Settings = Commands["bugSharing.get"]["result"];
type Saved = Commands["bugSharing.set"]["result"];
type Result<T> = { ok: true; result: T } | { ok: false; code: number };
type Page =
  | { kind: "loading" | "denied" | "error" }
  | { kind: "ready"; settings: Settings; selected: string | null };
const off = { value: "off", label: "Off" };
const label = ({
  connectionId,
  destinationCloudId,
}: Settings["connections"][number]) =>
  `${destinationCloudId} · Connector ${connectionId}`;

export function BugSharingSettings() {
  const [page, setPage] = useState<Page>({ kind: "loading" });
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<"saved" | "failed" | null>(null);

  useEffect(() => {
    if (page.kind !== "loading") return;
    let mounted = true;
    void invoke<Result<Settings>>("bugSharing.get").then(
      (result) => {
        if (!mounted) return;
        if (!result || !("ok" in result)) {
          setPage({ kind: "error" });
          return;
        }
        if (result.ok)
          setPage({
            kind: "ready",
            settings: result.result,
            selected: result.result.connectionId,
          });
        else setPage({ kind: result.code === -32001 ? "denied" : "error" });
      },
      () => {
        if (mounted) setPage({ kind: "error" });
      },
    );
    return () => {
      mounted = false;
    };
  }, [page.kind]);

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
        <Button onClick={() => setPage({ kind: "loading" })}>Retry</Button>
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

  async function save() {
    if (saving || selected === settings.connectionId) return;
    setSaving(true);
    setFeedback(null);
    try {
      const response = await invoke<Result<Saved>>("bugSharing.set", {
        connectionId: selected,
      });
      if (!response || !("ok" in response)) {
        setFeedback("failed");
      } else if (response.ok) {
        const connectionId = response.result.connectionId;
        setPage({
          kind: "ready",
          settings: { ...settings, connectionId },
          selected: connectionId,
        });
        setFeedback("saved");
      } else if (response.code === -32001) setPage({ kind: "denied" });
      else setFeedback("failed");
    } catch {
      setFeedback("failed");
    } finally {
      setSaving(false);
    }
  }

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
            setPage({
              kind: "ready",
              settings,
              selected: option.value === off.value ? null : option.value,
            });
            setFeedback(null);
          }}
        />
      </Stack>
      <Button
        appearance="primary"
        isDisabled={saving || selected === settings.connectionId}
        onClick={save}
      >
        {saving ? "Saving…" : "Save"}
      </Button>
      {feedback === "saved" && (
        <SectionMessage appearance="success">
          <Text>Bug sharing settings saved.</Text>
        </SectionMessage>
      )}
      {feedback === "failed" && (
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
