import ForgeReconciler, {
  Button,
  CodeBlock,
  Heading,
  Link,
  SectionMessage,
  Spinner,
  Stack,
  Text,
} from "@forge/react";
import React, { useEffect, useState } from "react";
import { callCommand, type ReceivedBug as Ready, view } from "./bridge";
type ViewerState =
  Ready | { state: "loading" | "empty" | "unavailable" | "retry" };

async function loadReceivedBug(
  connection: string,
  document: string,
): Promise<ViewerState> {
  const response = await callCommand("document.get", { connection, document });
  if (response.ok)
    return response.result?.state === "ready"
      ? response.result
      : { state: "retry" };
  switch (response.code) {
    case -32013:
      return { state: "empty" };
    case -32002:
    case -32012:
    case -32603:
      return { state: "retry" };
    default:
      return { state: "unavailable" };
  }
}

function Snapshot({ snapshot }: { snapshot: Ready }) {
  const [details, setDetails] = useState(false);
  const [copyMessage, setCopyMessage] = useState("");
  async function copy() {
    try {
      await navigator.clipboard.writeText(snapshot.workdown);
      setCopyMessage("Workdown copied.");
    } catch {
      setCopyMessage(
        "Clipboard unavailable. Select and copy the Workdown text instead.",
      );
    }
  }
  return (
    <Stack space="space.150">
      <Text>Received Bug</Text>
      <Heading as="h1" size="large">
        {snapshot.title}
      </Heading>
      <Text>Source key: {snapshot.key ?? "Not provided"}</Text>
      <Text>Source status: {snapshot.status ?? "Not provided"}</Text>
      <Text>Source priority: {snapshot.priority ?? "Not provided"}</Text>
      <Text>Source last updated: {snapshot.updatedAt ?? "Not provided"}</Text>
      <Heading as="h2" size="medium">
        Description
      </Heading>
      {snapshot.description ? (
        <CodeBlock text={snapshot.description} shouldWrapLongLines />
      ) : (
        <Text>Not provided</Text>
      )}
      {snapshot.sourceUrl && (
        <Text>
          <Link href={snapshot.sourceUrl} openNewTab>
            Open issue on Source site
          </Link>
        </Text>
      )}
      <Button onClick={() => setDetails(!details)}>
        {details ? "Hide Automation details" : "Automation details"}
      </Button>
      {details && (
        <Stack space="space.100">
          <Heading as="h2" size="medium">
            Automation details
          </Heading>
          <Text>Connection ID</Text>
          <CodeBlock text={snapshot.connection} shouldWrapLongLines />
          <Text>Document ARI</Text>
          <CodeBlock text={snapshot.document} shouldWrapLongLines />
          <Text>Latest retained sequence: {snapshot.updateSequenceNumber}</Text>
          <Button onClick={() => void copy()}>Copy Workdown</Button>
          {copyMessage && <Text>{copyMessage}</Text>}
          <CodeBlock text={snapshot.workdown} shouldWrapLongLines />
        </Stack>
      )}
    </Stack>
  );
}

async function loadFromSearch(search?: string): Promise<ViewerState> {
  const params = new URLSearchParams(search);
  const [connection, ...extraConnections] = params.getAll("connection");
  const [document, ...extraDocuments] = params.getAll("document");
  if (
    connection === undefined ||
    document === undefined ||
    extraConnections.length ||
    extraDocuments.length
  )
    return { state: "unavailable" };
  return loadReceivedBug(connection, document);
}

export function ReceivedWorkdown() {
  const [snapshot, setSnapshot] = useState<ViewerState>({ state: "loading" });
  const [attempt, setAttempt] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Retry must reopen history if initialization failed.
  useEffect(() => {
    let mounted = true;
    let unlisten: (() => void) | undefined;
    let request = 0;
    async function load(search?: string) {
      const generation = ++request;
      setSnapshot({ state: "loading" });
      try {
        const snapshot = await loadFromSearch(search);
        if (mounted && generation === request) setSnapshot(snapshot);
      } catch {
        if (mounted && generation === request) setSnapshot({ state: "retry" });
      }
    }
    void view.createHistory().then(
      (history) => {
        if (!mounted) return;
        unlisten = history.listen((location) => void load(location.search));
        void load(history.location.search);
      },
      () => {
        if (mounted) setSnapshot({ state: "retry" });
      },
    );
    return () => {
      mounted = false;
      unlisten?.();
    };
  }, [attempt]);

  switch (snapshot.state) {
    case "loading":
      return <Spinner label="Loading received Workdown" />;
    case "ready":
      return <Snapshot snapshot={snapshot} />;
    case "empty":
      return (
        <SectionMessage>
          No received Workdown is available for this link.
        </SectionMessage>
      );
    case "unavailable":
      return (
        <SectionMessage>
          This received Workdown link is unavailable. Open a received Bug result
          from Rovo Search.
        </SectionMessage>
      );
    case "retry":
      return (
        <Stack space="space.100">
          <SectionMessage appearance="error">
            Could not load received Workdown.
          </SectionMessage>
          <Button
            onClick={() => {
              setSnapshot({ state: "loading" });
              setAttempt(attempt + 1);
            }}
          >
            Retry
          </Button>
        </Stack>
      );
  }
}

ForgeReconciler.render(
  <React.StrictMode>
    <ReceivedWorkdown />
  </React.StrictMode>,
);
