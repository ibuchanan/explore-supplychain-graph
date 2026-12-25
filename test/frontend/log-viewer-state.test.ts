import { describe, expect, it } from "vitest";
import {
  initialLogView,
  type LogEvent,
  type LogQuery,
  logViewReducer,
} from "../../src/frontend/log-viewer-state";

const query: LogQuery = {
  kind: "operational",
  from: "2026-12-25T11:00:00.000Z",
  to: "2026-12-25T12:00:00.000Z",
};
const event = (id: string): LogEvent => ({
  specversion: "1.0",
  id,
  source: "urn:workdown:operational",
  type: "com.workdown.log.info",
  time: "2026-12-25T11:30:00.000Z",
  data: {
    installationId: "ari:cloud:jira::site/123",
    environment: "development",
    correlationId: `corr-${id}`,
    level: "info",
    event: "workdown.publication",
    stage: "ingestion",
    outcome: "recorded",
  },
});
const page = (ids: string[], nextCursor?: string) => ({
  ok: true as const,
  page: {
    kind: "operational" as const,
    order: "newest-first" as const,
    events: ids.map(event),
    ...(nextCursor ? { nextCursor } : {}),
  },
});

describe("log view reducer", () => {
  it("starts idle and shows a fresh query's page once it loads", () => {
    const idle = initialLogView(query);
    expect(idle).toEqual({ phase: "idle", query });
    const loading = logViewReducer(idle, { type: "start", request: 1, query });
    expect(loading).toEqual({ phase: "loading", query, request: 1 });
    expect(
      logViewReducer(loading, {
        type: "response",
        request: 1,
        response: page(["a"], "c1"),
      }),
    ).toEqual({
      phase: "loaded",
      query,
      events: [event("a")],
      nextCursor: "c1",
      emptyBatch: false,
    });
  });

  it("loads more from the cursor, keeps rows, and drops repeated ids", () => {
    const loaded = logViewReducer(
      logViewReducer(initialLogView(query), {
        type: "start",
        request: 1,
        query,
      }),
      { type: "response", request: 1, response: page(["a", "b"], "c1") },
    );
    const more = logViewReducer(loaded, { type: "more", request: 2 });
    expect(more).toEqual({
      phase: "loading-more",
      query: { ...query, cursor: "c1" },
      request: 2,
      events: [event("a"), event("b")],
      nextCursor: "c1",
    });
    const empty = logViewReducer(more, {
      type: "response",
      request: 2,
      response: page([], "c2"),
    });
    expect(empty).toEqual({
      phase: "loaded",
      query: { ...query, cursor: "c1" },
      events: [event("a"), event("b")],
      nextCursor: "c2",
      emptyBatch: true,
    });
    const last = logViewReducer(
      logViewReducer(empty, { type: "more", request: 3 }),
      { type: "response", request: 3, response: page(["b", "c"]) },
    );
    expect(last).toEqual({
      phase: "loaded",
      query: { ...query, cursor: "c2" },
      events: [event("a"), event("b"), event("c")],
      emptyBatch: false,
    });
    expect(logViewReducer(last, { type: "more", request: 4 })).toBe(last);
    expect(logViewReducer(more, { type: "more", request: 5 })).toBe(more);
  });

  describe("errors", () => {
    const continuing = logViewReducer(
      logViewReducer(
        logViewReducer(initialLogView(query), {
          type: "start",
          request: 1,
          query,
        }),
        { type: "response", request: 1, response: page(["a"], "c1") },
      ),
      { type: "more", request: 2 },
    );
    const fail = (error: "forbidden" | "invalid-params" | "logs-unavailable") =>
      logViewReducer(continuing, {
        type: "response",
        request: 2,
        response: { ok: false, error },
      });
    const cursorQuery = { ...query, cursor: "c1" };

    it("drops the cursor but keeps rows after an invalid continuation", () => {
      expect(fail("invalid-params")).toEqual({
        phase: "error",
        error: "invalid-params",
        query: cursorQuery,
        events: [event("a")],
      });
      expect(
        logViewReducer(fail("invalid-params"), { type: "more", request: 3 }),
      ).toEqual(fail("invalid-params"));
    });

    it("clears rows and cursor when forbidden", () => {
      expect(fail("forbidden")).toEqual({
        phase: "error",
        error: "forbidden",
        query: cursorQuery,
        events: [],
      });
    });

    it("keeps rows and cursor when unavailable and retries the same page", () => {
      const unavailable = fail("logs-unavailable");
      expect(unavailable).toEqual({
        phase: "error",
        error: "logs-unavailable",
        query: cursorQuery,
        events: [event("a")],
        nextCursor: "c1",
      });
      expect(
        logViewReducer(unavailable, { type: "retry", request: 3 }),
      ).toEqual({ ...continuing, request: 3 });
    });

    it("retries a failed fresh query from the start", () => {
      const failed = logViewReducer(
        logViewReducer(initialLogView(query), {
          type: "start",
          request: 1,
          query,
        }),
        {
          type: "response",
          request: 1,
          response: { ok: false, error: "logs-unavailable" },
        },
      );
      expect(failed).toEqual({
        phase: "error",
        error: "logs-unavailable",
        query,
        events: [],
      });
      expect(logViewReducer(failed, { type: "retry", request: 2 })).toEqual({
        phase: "loading",
        query,
        request: 2,
      });
    });
  });

  it("ignores a response to an older query or page", () => {
    const audit = { ...query, kind: "audit" as const };
    const first = logViewReducer(initialLogView(query), {
      type: "start",
      request: 1,
      query,
    });
    const newer = logViewReducer(first, {
      type: "start",
      request: 2,
      query: audit,
    });
    const late = { type: "response" as const, request: 1 };
    expect(
      logViewReducer(newer, { ...late, response: page(["old"], "c1") }),
    ).toBe(newer);
    expect(
      logViewReducer(newer, {
        ...late,
        response: { ok: false, error: "forbidden" },
      }),
    ).toBe(newer);
    const loaded = logViewReducer(newer, {
      type: "response",
      request: 2,
      response: page(["a"]),
    });
    expect(logViewReducer(loaded, { ...late, response: page(["old"]) })).toBe(
      loaded,
    );
  });
});
