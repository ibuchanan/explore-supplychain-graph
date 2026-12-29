import type { Commands } from "../rpc/generated/contract";

type LogKind = Commands["logs.list"]["params"]["kind"];
export type LogEvent = Commands["logs.list"]["result"]["events"][number];
type LogPage = Commands["logs.list"]["result"];
export type LogViewerError =
  "forbidden" | "invalid-params" | "retry-later" | "logs-unavailable";
export type LogViewerResponse =
  { ok: true; page: LogPage } | { ok: false; error: LogViewerError };

export type LogQuery = {
  kind: LogKind;
  from: string;
  to: string;
  cursor?: string;
};

type Rows = { events: LogEvent[]; nextCursor?: string };

/** Everything the log viewer shows about its current query. */
type LogView =
  | { phase: "idle"; query: LogQuery }
  | { phase: "loading"; query: LogQuery; request: number }
  | ({ phase: "loaded"; query: LogQuery; emptyBatch: boolean } & Rows)
  | ({ phase: "loading-more"; query: LogQuery; request: number } & Rows)
  | ({ phase: "error"; query: LogQuery; error: LogViewerError } & Rows);

type LogViewAction =
  | { type: "start"; request: number; query: LogQuery }
  | { type: "more"; request: number }
  | { type: "retry"; request: number }
  | { type: "response"; request: number; response: LogViewerResponse };

type Awaiting = Extract<LogView, { phase: "loading" | "loading-more" }>;

export const initialLogView = (query: LogQuery): LogView => ({
  phase: "idle",
  query,
});

const rows = (events: LogEvent[], nextCursor?: string): Rows => ({
  events,
  ...(nextCursor ? { nextCursor } : {}),
});

function more(view: LogView, request: number): LogView {
  if ((view.phase !== "loaded" && view.phase !== "error") || !view.nextCursor)
    return view;
  return {
    phase: "loading-more",
    query: { ...view.query, cursor: view.nextCursor },
    request,
    ...rows(view.events, view.nextCursor),
  };
}

/** Repeats the failed request: the same page when rows are shown. */
function retry(view: LogView, request: number): LogView {
  if (view.phase !== "error") return view;
  if (!view.events.length)
    return { phase: "loading", query: view.query, request };
  return {
    phase: "loading-more",
    query: view.query,
    request,
    ...rows(view.events, view.nextCursor),
  };
}

function failed(view: Awaiting, error: LogViewerError): LogView {
  // Forbidden hides rows already shown; an invalid cursor cannot be reused.
  if (error === "forbidden" || view.phase === "loading")
    return { phase: "error", query: view.query, error, events: [] };
  const cursor = error === "invalid-params" ? undefined : view.nextCursor;
  return {
    phase: "error",
    query: view.query,
    error,
    ...rows(view.events, cursor),
  };
}

function received(view: Awaiting, page: LogPage): LogView {
  const kept = view.phase === "loading-more" ? view.events : [];
  const seen = new Set(kept.map(({ id }) => id));
  const fresh = page.events.filter(({ id }) => !seen.has(id));
  return {
    phase: "loaded",
    query: view.query,
    ...rows([...kept, ...fresh], page.nextCursor),
    emptyBatch: page.events.length === 0,
  };
}

const awaiting = (view: LogView, request: number): view is Awaiting =>
  (view.phase === "loading" || view.phase === "loading-more") &&
  view.request === request;

export function logViewReducer(view: LogView, action: LogViewAction): LogView {
  switch (action.type) {
    case "start":
      return { phase: "loading", query: action.query, request: action.request };
    case "more":
      return more(view, action.request);
    case "retry":
      return retry(view, action.request);
    case "response": {
      // Only the request in flight may change the view.
      if (!awaiting(view, action.request)) return view;
      const { response } = action;
      return response.ok
        ? received(view, response.page)
        : failed(view, response.error);
    }
  }
}

/** The flags and rows the log viewer renders for a view. */
export function logViewDisplay(view: LogView) {
  const settled = "events" in view ? view : { events: [] as LogEvent[] };
  return {
    request:
      view.phase === "loading" || view.phase === "loading-more"
        ? view.request
        : undefined,
    loading: view.phase === "loading",
    loadingMore: view.phase === "loading-more",
    error: view.phase === "error" ? view.error : undefined,
    events: settled.events,
    nextCursor: "nextCursor" in settled ? settled.nextCursor : undefined,
    emptyBatch: view.phase === "loaded" && view.emptyBatch,
  };
}
