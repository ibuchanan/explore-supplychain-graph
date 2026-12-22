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
import type { Commands } from "../rpc/generated/contract";
import { invoke, view } from "./bridge";

type Ready = Commands["document.get"]["result"] & {
  state: "ready";
  title: string;
  description: string;
  sourceUrl?: string;
  key?: string;
  status?: string;
  priority?: string;
  updatedAt?: string;
};
type ViewerState =
  Ready | { state: "loading" | "empty" | "unavailable" | "retry" };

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
            Open source issue on Green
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
        const params = new URLSearchParams(search);
        const connection = params.getAll("connection");
        const document = params.getAll("document");
        const result =
          connection.length === 1 && document.length === 1
            ? await invoke<ViewerState>("readReceivedBug", {
                connection: connection[0],
                document: document[0],
              })
            : { state: "unavailable" as const };
        if (mounted && generation === request) {
          setSnapshot("state" in result ? result : { state: "retry" });
        }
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
