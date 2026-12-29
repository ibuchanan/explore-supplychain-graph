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
import { callCommand } from "./bridge";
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

type Actor = NonNullable<
  Extract<LogEvent, { source: "urn:workdown:audit" }>["data"]["actor"]
>;

const authenticationLabels = {
  "jira-basic": "Verified Jira Basic credential",
  "forge-session": "Verified Forge session",
  "peer-connection": "Authenticated Peer Connection",
  unavailable: "Unavailable",
  "not-applicable": "Not applicable",
};

const changeLabels = {
  "pending-invitation-created": "Pending invitation created",
  "readiness-confirmed": "Connection readiness confirmed",
  unavailable: "Unavailable",
  "not-applicable": "Not applicable",
};

function auditActor(actor: Actor | undefined) {
  if (!actor) return "Not recorded";
  const label = {
    human: "Human",
    "peer-connection": "Peer Connection",
    system: "System",
    unauthenticated: "Unauthenticated",
    unavailable: "Unavailable",
  }[actor.kind];
  return actor.id ? `${label} (${actor.id})` : label;
}

function auditRole(value?: Actor["role"]) {
  return value
    ? {
        "site-admin": "Site Admin",
        "project-admin": "Project Admin",
        peer: "Peer Connection",
        "not-established": "Not established",
        "not-applicable": "Not applicable",
        unavailable: "Unavailable",
      }[value]
    : "Not recorded";
}

function prettyJson(value: unknown) {
  return JSON.stringify(value, null, 2);
}

function logError(code: number): LogViewerError {
  if (code === -32001) return "forbidden";
  if (code === -32602) return "invalid-params";
  if (code === -32002) return "retry-later";
  return "logs-unavailable";
}

function logResponse(
  reply: Awaited<ReturnType<typeof callCommand<"logs.list">>>,
): LogViewerResponse {
  return reply.ok
    ? { ok: true, page: reply.result }
    : { ok: false, error: logError(reply.code) };
}

const retryableLogErrors = new Set(["logs-unavailable", "retry-later"]);

function errorText(error: LogViewerError) {
  if (error === "retry-later")
    return "Could not load stored logs. Try again later.";
  if (error === "forbidden")
    return "Jira global ADMINISTER permission is required to view stored logs.";
  if (error === "invalid-params")
    return "The log query could not be used. Restart search to try a fresh one-hour window.";
  return "Stored logs are unavailable right now. Retry the request.";
}

function LogEventDetails({
  event,
  close,
}: {
  event: LogEvent | undefined;
  close: () => void;
}) {
  return (
    <ModalTransition>
      {event ? (
        <Modal onClose={close} width="large">
          <ModalHeader>
            <ModalTitle>Log event details</ModalTitle>
          </ModalHeader>
          <ModalBody>
            <Text>Occurred (UTC): {event.time}</Text>
            {event.source === "urn:workdown:audit" ? (
              <>
                <Text>Installation: {event.data.installationId}</Text>
                <Text>Environment: {event.data.environment}</Text>
                <Text>
                  Entry point: {event.data.callPath ?? "Not recorded"}
                </Text>
                <Text>
                  Authentication:{" "}
                  {event.data.authenticationMechanism
                    ? authenticationLabels[event.data.authenticationMechanism]
                    : "Not recorded"}
                </Text>
                <Text>
                  State change:{" "}
                  {event.data.changeSummary
                    ? changeLabels[event.data.changeSummary]
                    : "Not recorded"}
                </Text>
                <Text>Target: {auditTarget(event)}</Text>
                <Text>Actor: {auditActor(event.data.actor)}</Text>
                <Text>
                  Authorization role: {auditRole(event.data.actor?.role)}
                </Text>
                <Text>
                  Network origin: {auditRole(event.data.networkOrigin)}
                </Text>
              </>
            ) : null}
            <CodeBlock
              text={prettyJson(event)}
              language="json"
              showLineNumbers
              shouldWrapLongLines
            />
          </ModalBody>
          <ModalFooter>
            <Button onClick={close}>Close</Button>
          </ModalFooter>
        </Modal>
      ) : null}
    </ModalTransition>
  );
}

export function LogViewer() {
  const [view, dispatch] = useReducer(logViewReducer, undefined, () =>
    initialLogView(newQuery("operational"), 1),
  );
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
    void callCommand("logs.list", params(query)).then((reply) => {
      const response = logResponse(reply);
      dispatch({ type: "response", request: inFlight, response });
    });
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
      {error && retryableLogErrors.has(error) ? (
        <Button onClick={() => dispatch({ type: "retry", request: request() })}>
          Retry
        </Button>
      ) : null}
      <LogEventDetails
        event={selectedEvent}
        close={() => setSelectedId(undefined)}
      />
    </Stack>
  );
}
