import {
  Button,
  ErrorMessage,
  Heading,
  Inline,
  Label,
  Link,
  Spinner,
  Stack,
  Text,
  Textfield,
} from "@forge/react";
import { useEffect, useReducer, useRef, useState } from "react";
import { callPeer } from "./bridge";
import type { Connection, PeerCommands } from "./connection-workflow";
import {
  rejectedInput,
  type WebhookStatus,
  webhookViewReducer,
} from "./webhook-settings-state";

const guide =
  "https://github.com/ibuchanan/explore-supplychain-graph/blob/main/docs/how-to/configure-a-destination-automation-webhook.md";

type Configuration = PeerCommands["webhooks.set"]["params"]["configuration"];
type Save = (configuration: Configuration) => Promise<boolean>;

function checkedStatus(
  response: WebhookStatus,
  connection: string,
): WebhookStatus {
  if (!response.ok) return response;
  if (
    response.result?.connection === connection &&
    typeof response.result.configured === "boolean"
  )
    return response;
  return { ok: false, code: -32603 };
}

export function ConnectionAutomationWebhook({
  details,
}: {
  details: Connection;
}) {
  if (
    details.direction !== "incoming" ||
    details.state !== "active" ||
    details.connectionId === "development-loopback"
  )
    return null;
  return (
    <AutomationWebhookSettings
      key={details.connectionId}
      connection={details.connectionId}
    />
  );
}

function AutomationWebhookSettings({ connection }: { connection: string }) {
  const [view, dispatch] = useReducer(webhookViewReducer, {
    phase: "loading",
  });

  useEffect(() => {
    if (view.phase !== "loading") return;
    let current = true;
    void callPeer("webhooks.get", { connection }).then((response) => {
      if (current)
        dispatch({
          type: "loaded",
          status: checkedStatus(response, connection),
        });
    });
    return () => {
      current = false;
    };
  }, [connection, view.phase]);

  const saveInFlight = useRef(false);
  async function save(configuration: Configuration) {
    if (saveInFlight.current || view.phase === "saving") return false;
    saveInFlight.current = true;
    dispatch({ type: "save" });
    try {
      const status = checkedStatus(
        await callPeer("webhooks.set", { connection, configuration }),
        connection,
      );
      dispatch({ type: "saved", status });
      return configuration !== null && rejectedInput(status);
    } finally {
      saveInFlight.current = false;
    }
  }

  function content() {
    if (view.phase === "loading")
      return <Spinner label="Loading webhook status" />;
    if (view.phase === "failed")
      return (
        <StatusError
          code={view.code}
          reload={() => dispatch({ type: "reload" })}
        />
      );
    const saving = view.phase === "saving";
    const mode = view.phase === "viewing" ? undefined : view.mode;
    const configured =
      view.phase === "viewing" ? view.configured : mode !== "configure";
    return (
      <>
        <Text>{configured ? "Configured" : "Not configured"}</Text>
        {!configured || mode === "replace" ? (
          <WebhookForm
            saving={saving}
            save={save}
            cancel={configured ? () => dispatch({ type: "cancel" }) : undefined}
          />
        ) : (
          <SavedWebhook
            removing={mode === "remove"}
            saving={saving}
            onReplace={() => dispatch({ type: "edit", mode: "replace" })}
            onRemove={() => dispatch({ type: "edit", mode: "remove" })}
            onCancel={() => dispatch({ type: "cancel" })}
            onConfirm={() => void save(null)}
          />
        )}
      </>
    );
  }

  return (
    <Stack space="space.100">
      <Heading size="small">Automation webhook</Heading>
      {content()}
    </Stack>
  );
}

function StatusError({ code, reload }: { code: number; reload: () => void }) {
  if (code === -32001)
    return (
      <ErrorMessage>You need current Jira Site Admin permission.</ErrorMessage>
    );
  if (code === -32010)
    return (
      <ErrorMessage>
        This incoming connection is no longer available for webhook setup.
      </ErrorMessage>
    );
  return (
    <>
      <ErrorMessage>
        {code === -32002
          ? "Could not confirm webhook settings. Try again later."
          : "Could not confirm webhook settings. Reload status before trying again."}
      </ErrorMessage>
      <Button onClick={reload}>Reload webhook status</Button>
    </>
  );
}

function SavedWebhook({
  removing,
  saving,
  onReplace,
  onRemove,
  onCancel,
  onConfirm,
}: {
  removing: boolean;
  saving: boolean;
  onReplace: () => void;
  onRemove: () => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <>
      <Text>
        Saving does not run the rule or replay prior publications. Share a new
        test Workdown, then check the rule's audit log for the expected run and
        result.
      </Text>
      {removing ? (
        <>
          <Text>
            Remove this webhook? This stops future notifications from this
            connection. It does not disable the Jira Automation rule or undo
            actions already run.
          </Text>
          <Inline space="space.100" shouldWrap>
            <Button appearance="danger" isDisabled={saving} onClick={onConfirm}>
              Confirm removal
            </Button>
            <Button isDisabled={saving} onClick={onCancel}>
              Cancel
            </Button>
            {saving && <Spinner label="Removing webhook" />}
          </Inline>
        </>
      ) : (
        <Inline space="space.100" shouldWrap>
          <Button onClick={onReplace}>Replace</Button>
          <Button onClick={onRemove}>Remove</Button>
        </Inline>
      )}
    </>
  );
}

function WebhookForm({
  saving,
  save,
  cancel,
}: {
  saving: boolean;
  save: Save;
  cancel: (() => void) | undefined;
}) {
  const [url, setUrl] = useState("");
  const [webhookSecret, setSecret] = useState("");
  const [invalid, setInvalid] = useState(false);

  async function submit() {
    setInvalid(false);
    if (await save({ url: url.trim(), webhookSecret })) setInvalid(true);
  }

  return (
    <>
      <Text>
        In Jira Automation on this site, add an Incoming webhook trigger to your
        rule. Copy its webhook URL and secret here.
      </Text>
      <Text>
        <Link href={guide} openNewTab>
          Webhook setup guide
        </Link>
      </Text>
      <Label labelFor="automation-webhook-url">Webhook URL</Label>
      <Textfield
        id="automation-webhook-url"
        value={url}
        isRequired
        isInvalid={invalid}
        isReadOnly={saving}
        onChange={(event) => setUrl(event.target.value)}
      />
      {invalid && (
        <ErrorMessage>
          Paste the URL from the Incoming webhook trigger.
        </ErrorMessage>
      )}
      <Label labelFor="automation-webhook-secret">Webhook secret</Label>
      <Textfield
        id="automation-webhook-secret"
        type="password"
        value={webhookSecret}
        isRequired
        isInvalid={invalid}
        isReadOnly={saving}
        onChange={(event) => setSecret(event.target.value)}
      />
      {invalid && (
        <ErrorMessage>
          Paste the secret from the same trigger without extra spaces.
        </ErrorMessage>
      )}
      <Inline space="space.100" shouldWrap>
        <Button
          appearance="primary"
          isDisabled={saving || !url.trim() || !webhookSecret}
          onClick={() => void submit()}
        >
          Save webhook
        </Button>
        {cancel && (
          <Button isDisabled={saving} onClick={cancel}>
            Cancel
          </Button>
        )}
        {saving && <Spinner label="Saving webhook" />}
      </Inline>
    </>
  );
}
