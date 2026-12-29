// Accepted risk: keep UI Kit tabs for switching log views even though prelint's list omits them; Forge upgrades could break this UI.
// ast-grep-ignore: prefer-documented-forge-react-exports-tsx
import {
  Button,
  CodeBlock,
  DynamicTable,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalTitle,
  ModalTransition,
  Spinner,
  Stack,
  Tab,
  TabList,
  TabPanel,
  Tabs,
  Text,
} from "@forge/react";
import { useEffect, useReducer, useRef, useState } from "react";
import type { Commands } from "../rpc/generated/contract";
import { invoke } from "./bridge";
import {
  initialLogView,
  type LogEvent,
  type LogQuery,
  type LogViewerError,
  type LogViewerResponse,
  logViewDisplay,
  logViewReducer,
} from "./log-viewer-state";

type LogKind = LogQuery["kind"];

const limit = 20;
const oneHourMs = 60 * 60 * 1000;
const tabKinds: LogKind[] = ["operational", "audit"];

function newQuery(kind: LogKind): LogQuery {
  const to = new Date();
  return {
    kind,
    from: new Date(to.getTime() - oneHourMs).toISOString(),
    to: to.toISOString(),
  };
}

function params(query: LogQuery): Commands["logs.list"]["params"] {
  return {
    kind: query.kind,
    limit,
    from: query.from,
    to: query.to,
    ...(query.cursor ? { cursor: query.cursor } : {}),
  };
}

// Summary fields after the event name and stage, in order; a labeled field
// reads "label: value".
const summaryFields = [
  ["callPath", "path"],
  ["gate", "gate"],
  ["outcome", undefined],
  ["reason", "reason"],
  ["method", "method"],
] as const;

function summaryField(
  fields: Record<string, unknown>,
  [key, label]: (typeof summaryFields)[number],
) {
  const value = fields[key];
  if (value === undefined || value === "") return [];
  return [label ? `${label}: ${value}` : String(value)];
}

function eventSummary({ data, source, type }: LogEvent) {
  const fields: Record<string, unknown> = data;
  // Only background events name their stage in the summary.
  const stage =
    fields["event"] === "workdown.background" ? fields["stage"] : undefined;
  return [
    fields["event"] ?? type,
    stage,
    ...summaryFields.flatMap((field) => summaryField(fields, field)),
    `source: ${source}`,
  ]
    .filter(Boolean)
    .join(" · ");
}

function auditTarget({ data }: LogEvent) {
  if (!("target" in data) || !data.target)
    return "connectionId" in data && "direction" in data
      ? `Peer Connection (${data.direction === "incoming" ? "peer Source" : "peer Destination"})`
      : "Not recorded";
  const target = data.target;
  if (!("location" in target)) {
    return {
      "not-applicable": "Not applicable",
      unresolved: "Not established by this event",
      subject: "Subject",
    }[target.kind];
  }
  const labels = {
    exchange: "Exchange",
    "retained-document": "Retained document",
    "peer-connection": "Peer Connection",
  };
  const locations = {
    "local-loopback": "local loopback",
    "peer-source": "peer Source",
    "peer-destination": "peer Destination",
  };
  return `${labels[target.kind]} (${locations[target.location]})`;
}

function prettyJson(value: unknown) {
  return JSON.stringify(value, null, 2);
}

function errorText(error: LogViewerError) {
  if (error === "forbidden")
    return "Jira global ADMINISTER permission is required to view stored logs.";
  if (error === "invalid-params")
    return "The log query could not be used. Restart search to try a fresh one-hour window.";
  return "Stored logs are unavailable right now. Retry the request.";
}

export function LogViewer() {
  const [view, dispatch] = useReducer(logViewReducer, undefined, () => {
    const query = newQuery("operational");
    return logViewReducer(initialLogView(query), {
      type: "start",
      request: 1,
      query,
    });
  });
  const [selectedId, setSelectedId] = useState<string | undefined>();
  const requestId = useRef(1);
  const fetched = useRef(0);
  const { query } = view;
  const {
    request: inFlight,
    loading,
    loadingMore,
    error,
    events,
    nextCursor,
    emptyBatch,
  } = logViewDisplay(view);

  useEffect(() => {
    if (inFlight === undefined || fetched.current === inFlight) return;
    fetched.current = inFlight;
    const respond = (response: LogViewerResponse) =>
      dispatch({ type: "response", request: inFlight, response });
    void invoke<LogViewerResponse>("logs.list", params(query)).then(
      (value) => respond("body" in value ? value.body : value),
      () => respond({ ok: false, error: "logs-unavailable" }),
    );
  }, [inFlight, query]);

  const selectedEvent = events.find(({ id }) => id === selectedId);
  const request = () => ++requestId.current;

  const restart = (kind = query.kind) => {
    setSelectedId(undefined);
    dispatch({ type: "start", request: request(), query: newQuery(kind) });
  };

  const selectedTab = tabKinds.indexOf(query.kind);
  const rows = events.map((event: LogEvent) => ({
    key: event.id,
    cells: [
      { key: "time", content: <Text>{event.time}</Text> },
      {
        key: "event",
        content: <Text maxLines={1}>{eventSummary(event)}</Text>,
      },
      {
        key: "actions",
        content: (
          <Button onClick={() => setSelectedId(event.id)}>View details</Button>
        ),
      },
    ],
  }));

  return (
    <Stack space="space.200">
      <Tabs
        id="log-kind-tabs"
        selected={selectedTab}
        onChange={(index: number) => restart(tabKinds[index] ?? "operational")}
      >
        <TabList>
          <Tab>Operational</Tab>
          <Tab>Audit</Tab>
        </TabList>
        <TabPanel>{null}</TabPanel>
        <TabPanel>{null}</TabPanel>
      </Tabs>
      <Text>
        Last hour: {query.from} – {query.to}
      </Text>
      <Button isDisabled={loading || loadingMore} onClick={() => restart()}>
        Refresh
      </Button>
      {loading ? <Spinner label="Loading logs" /> : null}
      {error ? <Text>{errorText(error)}</Text> : null}
      <DynamicTable
        isFixedSize
        head={{
          cells: [
            { key: "time", content: "Time (UTC)", width: 20 },
            { key: "event", content: "Event", width: 65 },
            { key: "actions", content: "Actions", width: 15 },
          ],
        }}
        rows={rows}
        label="Stored log events"
        isLoading={loading}
        emptyView={
          !loading && !error ? (
            <Text>
              {emptyBatch && nextCursor
                ? "No events in this batch. More events can be checked."
                : "No stored events found in this one-hour window"}
            </Text>
          ) : (
            <Text>{loading ? "Loading logs" : ""}</Text>
          )
        }
      />
      {emptyBatch && events.length > 0 && !loading && !error ? (
        <Text>
          {nextCursor
            ? "No events in this batch. More events can be checked."
            : "No more events for this query."}
        </Text>
      ) : null}
      <Text>
        {events.length} {events.length === 1 ? "event" : "events"} shown. Newest
        first.
      </Text>
      {nextCursor ? (
        <Button
          isDisabled={loading || loadingMore}
          onClick={() => dispatch({ type: "more", request: request() })}
        >
          {loadingMore ? "Loading more" : "Load more"}
        </Button>
      ) : null}
      {error === "invalid-params" ? (
        <Button onClick={() => restart()}>Restart search</Button>
      ) : null}
      {error === "logs-unavailable" ? (
        <Button onClick={() => dispatch({ type: "retry", request: request() })}>
          Retry
        </Button>
      ) : null}
      <ModalTransition>
        {selectedEvent ? (
          <Modal onClose={() => setSelectedId(undefined)} width="large">
            <ModalHeader>
              <ModalTitle>Log event details</ModalTitle>
            </ModalHeader>
            <ModalBody>
              <Text>Occurred (UTC): {selectedEvent.time}</Text>
              {selectedEvent.source === "urn:workdown:audit" ? (
                <Text>Target: {auditTarget(selectedEvent)}</Text>
              ) : null}
              <CodeBlock
                text={prettyJson(selectedEvent)}
                language="json"
                showLineNumbers
                shouldWrapLongLines
              />
            </ModalBody>
            <ModalFooter>
              <Button onClick={() => setSelectedId(undefined)}>Close</Button>
            </ModalFooter>
          </Modal>
        ) : null}
      </ModalTransition>
    </Stack>
  );
}
