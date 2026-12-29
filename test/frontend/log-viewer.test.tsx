/** @vitest-environment jsdom */

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { MouseEventHandler, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Commands } from "../../src/rpc/generated/contract";

type Cell = { key?: string; content: ReactNode; width?: number };
const invoke = vi.fn();

vi.mock("@forge/bridge", () => ({ invoke }));

vi.mock("@forge/react", async () => {
  const React = await vi.importActual<typeof import("react")>("react");

  const DynamicTable = ({
    head,
    rows = [],
    label,
    isLoading,
    emptyView,
    isFixedSize,
  }: {
    head?: { cells: Cell[] };
    rows?: { key: string; cells: Cell[] }[];
    label?: string;
    isLoading?: boolean;
    emptyView?: ReactNode;
    isFixedSize?: boolean;
  }) => (
    <div aria-busy={isLoading ? "true" : "false"}>
      <table
        aria-label={label}
        style={{ tableLayout: isFixedSize ? "fixed" : "auto" }}
      >
        <thead>
          <tr>
            {head?.cells?.map((cell) => (
              <th
                key={cell.key}
                style={{
                  width:
                    cell.width === undefined ? undefined : `${cell.width}%`,
                }}
              >
                {cell.content}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row: { key: string; cells: Cell[] }) => (
            <tr key={row.key}>
              {row.cells.map((cell, index) => (
                <td key={cell.key ?? index}>{cell.content}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {!rows.length && emptyView}
    </div>
  );
  const CodeBlock = ({ text }: { text: string }) => <pre>{text}</pre>;
  const Stack = ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  );
  const Text = ({
    children,
    maxLines,
  }: {
    children: React.ReactNode;
    maxLines?: number;
  }) => <p data-max-lines={maxLines}>{children}</p>;
  const Button = ({
    children,
    onClick,
    isDisabled,
  }: {
    children: ReactNode;
    onClick?: MouseEventHandler<HTMLButtonElement>;
    isDisabled?: boolean;
  }) => (
    <button disabled={isDisabled} onClick={onClick} type="button">
      {children}
    </button>
  );
  const Spinner = ({ label }: { label?: string }) => (
    <div role="status">{label}</div>
  );
  type TabChange = {
    onChange?: ((index: number) => void) | undefined;
    selected?: number | undefined;
  };
  type TabPosition = TabChange & { index?: number };
  type ModalClose = { onClose?: (() => void) | undefined };
  const Tabs = ({
    children,
    selected,
    onChange,
  }: TabChange & { children: ReactNode; selected: number }) => (
    <div>
      {React.Children.map(children, (child: React.ReactNode) =>
        React.isValidElement<TabChange>(child)
          ? React.cloneElement(child, { onChange, selected })
          : child,
      )}
    </div>
  );
  const TabList = ({
    children,
    onChange,
    selected,
  }: TabChange & { children: ReactNode }) => (
    <div role="tablist">
      {React.Children.map(children, (child: React.ReactNode, index: number) =>
        React.isValidElement<TabPosition>(child)
          ? React.cloneElement(child, { index, onChange, selected })
          : child,
      )}
    </div>
  );
  const Tab = ({
    children,
    index,
    onChange,
    selected,
  }: TabPosition & { children: ReactNode }) => (
    <button
      aria-selected={index === selected}
      onClick={() => (index === undefined ? undefined : onChange?.(index))}
      role="tab"
      type="button"
    >
      {children}
    </button>
  );
  const TabPanel = ({ children }: { children: React.ReactNode }) => (
    <div role="tabpanel">{children}</div>
  );
  const ModalTransition = ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  );
  const Modal = ({
    children,
    onClose,
  }: ModalClose & { children: ReactNode }) => (
    <div aria-modal="true" role="dialog">
      {React.Children.map(children, (child) =>
        React.isValidElement<ModalClose>(child)
          ? React.cloneElement(child, { onClose })
          : child,
      )}
    </div>
  );
  const ModalHeader = ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  );
  const ModalTitle = ({ children }: { children: React.ReactNode }) => (
    <h2>{children}</h2>
  );
  const ModalBody = ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  );
  const ModalFooter = ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  );

  return {
    DynamicTable,
    CodeBlock,
    Stack,
    Text,
    Button,
    Spinner,
    Tabs,
    TabList,
    Tab,
    TabPanel,
    ModalTransition,
    Modal,
    ModalHeader,
    ModalTitle,
    ModalBody,
    ModalFooter,
  };
});

const operationalEvent = {
  specversion: "1.0" as const,
  id: "op-1",
  source: "urn:workdown:operational" as const,
  type: "com.workdown.log.info" as const,
  time: "2026-11-23T16:30:00.000Z",
  data: {
    installationId: "ari:cloud:jira::site/123",
    environment: "development",
    correlationId: "corr-1",
    level: "info" as const,
    event: "workdown.publication" as const,
    stage: "ingestion" as const,
    outcome: "recorded" as const,
  },
};

type LogPage = Commands["logs.list"]["result"];

function logPage(page: Omit<LogPage, "order">): { result: LogPage } {
  return { result: { ...page, order: "newest-first" } };
}

const publicationSummary =
  "workdown.publication · recorded · source: urn:workdown:operational";

describe("LogViewer", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date("2026-11-23T16:45:00.000Z"));
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("distinguishes resolved, not applicable, and legacy audit targets in details", async () => {
    const seed = {
      specversion: "1.0",
      source: "urn:workdown:audit",
      time: "2026-11-23T16:30:00.123Z",
    } as const;
    const identity = {
      installationId: "install-1",
      environment: "development",
    };
    const phase = {
      ...identity,
      correlationId: "correlation-1",
      reason: "succeeded",
      method: "docs.read",
    } as const;
    const events: LogPage["events"] = [
      {
        ...seed,
        id: "resolved",
        type: "com.workdown.resource.resolved",
        data: {
          ...identity,
          callPath: "resolver",
          authenticationMechanism: "forge-session",
          changeSummary: "not-applicable",
          actor: {
            kind: "human",
            id: "verified-reader",
            role: "not-established",
          },
          networkOrigin: "unavailable",
          method: "workdown.export",
          target: {
            kind: "subject",
            subjectId:
              "ari:cloud:jira:00000000-0000-4000-8000-000000000001:issue/42",
          },
        },
      },
      {
        ...seed,
        id: "resource-free",
        type: "com.forge-ahead.rpc.outcome",
        data: { ...phase, target: { kind: "not-applicable" } },
      },
      {
        ...seed,
        id: "legacy",
        type: "com.forge-ahead.rpc.outcome",
        data: phase,
      },
    ];
    invoke.mockResolvedValueOnce(logPage({ kind: "operational", events: [] }));
    invoke.mockResolvedValueOnce(logPage({ kind: "audit", events }));
    const { LogViewer } = await import("../../src/frontend/log-viewer");
    render(<LogViewer />);
    await screen.findByText("No stored events found in this one-hour window");
    fireEvent.click(screen.getByRole("tab", { name: "Audit" }));
    const buttons = await screen.findAllByRole("button", {
      name: "View details",
    });
    const labels = [
      "Target: Subject",
      "Target: Not applicable",
      "Target: Not recorded",
    ];
    for (const [index, button] of buttons.entries()) {
      fireEvent.click(button);
      const dialog = within(screen.getByRole("dialog"));
      expect(dialog.getByText(labels[index] ?? "")).toBeTruthy();
      expect(
        dialog.getByText(
          `Entry point: ${index === 0 ? "resolver" : "Not recorded"}`,
        ),
      ).toBeTruthy();
      expect(
        dialog.getByText(
          `Actor: ${index === 0 ? "Human (verified-reader)" : "Not recorded"}`,
        ),
      ).toBeTruthy();
      expect(
        dialog.getByText(
          `Network origin: ${index === 0 ? "Unavailable" : "Not recorded"}`,
        ),
      ).toBeTruthy();
      expect(
        dialog.getByText(
          `Authentication: ${index === 0 ? "Verified Forge session" : "Not recorded"}`,
        ),
      ).toBeTruthy();
      expect(
        dialog.getByText(
          `State change: ${index === 0 ? "Not applicable" : "Not recorded"}`,
        ),
      ).toBeTruthy();
      expect(dialog.getByText("Installation: install-1")).toBeTruthy();
      expect(dialog.getByText("Environment: development")).toBeTruthy();
      if (index === 0) expect(dialog.getByText(/issue\/42/)).toBeTruthy();
      fireEvent.click(dialog.getByRole("button", { name: "Close" }));
    }
  });

  it("shows both Connection lifecycle outcomes in Audit with Connection details", async () => {
    const events = (["invitation-created", "completed"] as const).map(
      (outcome): LogPage["events"][number] => ({
        specversion: "1.0",
        id: outcome,
        source: "urn:workdown:audit",
        type: `com.workdown.connection.${outcome}`,
        time: "2026-11-23T16:30:00.123Z",
        data: {
          installationId: "install-1",
          environment: "development",
          connectionId: "11111111-1111-4111-8111-111111111111",
          direction: "outgoing",
          authenticationMechanism: "peer-connection",
          changeSummary:
            outcome === "completed"
              ? "readiness-confirmed"
              : "pending-invitation-created",
        },
      }),
    );
    invoke.mockResolvedValueOnce(logPage({ kind: "operational", events: [] }));
    invoke.mockResolvedValueOnce(logPage({ kind: "audit", events }));
    const { LogViewer } = await import("../../src/frontend/log-viewer");
    render(<LogViewer />);
    await screen.findByText("No stored events found in this one-hour window");
    fireEvent.click(screen.getByRole("tab", { name: "Audit" }));
    const summaries = await screen.findAllByText(/com\.workdown\.connection\./);
    expect(summaries.map((summary) => summary.textContent)).toEqual([
      "com.workdown.connection.invitation-created · source: urn:workdown:audit",
      "com.workdown.connection.completed · source: urn:workdown:audit",
    ]);
    for (const event of events) {
      const summary = await screen.findByText(
        `${event.type} · source: urn:workdown:audit`,
      );
      const row = summary.closest("tr");
      if (!row) throw Error("Missing event row");
      fireEvent.click(
        within(row).getByRole("button", { name: "View details" }),
      );
      const dialog = screen.getByRole("dialog");
      expect(
        within(dialog).getByText("Occurred (UTC): 2026-11-23T16:30:00.123Z"),
      ).toBeTruthy();
      expect(
        within(dialog).getByText(
          event.type === "com.workdown.connection.completed"
            ? "State change: Connection readiness confirmed"
            : "State change: Pending invitation created",
        ),
      ).toBeTruthy();
      expect(dialog.querySelector("pre")?.textContent).toBe(
        JSON.stringify(event, null, 2),
      );
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
    }
  });

  it("loads the fixed last-hour Operational page on open", async () => {
    invoke.mockResolvedValue(
      logPage({
        kind: "operational",
        events: [operationalEvent],
      }),
    );
    const { LogViewer } = await import("../../src/frontend/log-viewer");

    vi.setSystemTime(new Date("2026-11-23T16:45:00.000Z"));
    render(<LogViewer />);

    expect(screen.getByRole("status").textContent).toBe("Loading logs");
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("logs.list", {
        kind: "operational",
        limit: 20,
        from: "2026-11-23T15:45:00.000Z",
        to: "2026-11-23T16:45:00.000Z",
      }),
    );
    expect(await screen.findByText("2026-11-23T16:30:00.000Z")).toBeTruthy();
    expect(screen.getByText(publicationSummary)).toBeTruthy();
    expect(screen.getByText("1 event shown. Newest first.")).toBeTruthy();
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
      "Operational",
      "Audit",
    ]);
    expect(screen.getByRole("tab", { selected: true }).textContent).toBe(
      "Operational",
    );
    expect(screen.queryByText("Audit logs")).toBeNull();
    expect(screen.queryByText("Operational logs")).toBeNull();
    expect(screen.queryByText(/Inspect recent stored events/)).toBeNull();
    expect(screen.queryByText(/This viewer is not/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();

    const table = screen.getByRole("table", { name: "Stored log events" });
    expect(
      within(table).getByRole("columnheader", { name: "Time (UTC)" }),
    ).toBeTruthy();
    expect(
      within(table).getByRole("columnheader", { name: "Event" }),
    ).toBeTruthy();
    expect(
      within(table).queryByRole("columnheader", { name: "Result" }),
    ).toBeNull();
  });

  it("distinguishes an empty candidate batch from an exhausted window and refreshes explicitly", async () => {
    invoke
      .mockResolvedValueOnce(
        logPage({
          kind: "operational",
          events: [],
          nextCursor: "sparse",
        }),
      )
      .mockResolvedValueOnce(logPage({ kind: "operational", events: [] }))
      .mockResolvedValueOnce(logPage({ kind: "operational", events: [] }));
    const { LogViewer } = await import("../../src/frontend/log-viewer");
    render(<LogViewer />);
    await screen.findByText(
      "No events in this batch. More events can be checked.",
    );
    expect(invoke).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    await screen.findByText("No stored events found in this one-hour window");
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
    vi.setSystemTime(new Date("2026-11-23T17:00:00.000Z"));
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledTimes(3));
    expect(invoke).toHaveBeenLastCalledWith("logs.list", {
      kind: "operational",
      limit: 20,
      from: "2026-11-23T16:00:00.000Z",
      to: "2026-11-23T17:00:00.000Z",
    });
  });

  it("reports a sparse continuation even when earlier events remain visible", async () => {
    invoke
      .mockResolvedValueOnce(
        logPage({
          kind: "operational",
          events: [operationalEvent],
          nextCursor: "a",
        }),
      )
      .mockResolvedValueOnce(
        logPage({
          kind: "operational",
          events: [],
          nextCursor: "b",
        }),
      );
    const { LogViewer } = await import("../../src/frontend/log-viewer");
    render(<LogViewer />);
    fireEvent.click(await screen.findByRole("button", { name: "Load more" }));
    await screen.findByText(
      "No events in this batch. More events can be checked.",
    );
    expect(screen.getByText(operationalEvent.time)).toBeTruthy();
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it("bounds long event previews and opens complete formatted details without another command", async () => {
    const event = {
      ...operationalEvent,
      data: { ...operationalEvent.data, correlationId: "x".repeat(10_000) },
    };
    invoke.mockResolvedValue(
      logPage({
        kind: "operational",
        events: [event],
      }),
    );
    const { LogViewer } = await import("../../src/frontend/log-viewer");

    render(<LogViewer />);
    const preview = await screen.findByText(publicationSummary);
    expect(preview.getAttribute("data-max-lines")).toBe("1");
    const table = screen.getByRole("table", { name: "Stored log events" });
    expect(table.style.tableLayout).toBe("fixed");
    expect(
      within(table)
        .getAllByRole("columnheader")
        .map((header) => ({
          name: header.textContent,
          width: header.style.width,
        })),
    ).toEqual([
      { name: "Time (UTC)", width: "20%" },
      { name: "Event", width: "65%" },
      { name: "Actions", width: "15%" },
    ]);
    const row = preview.closest("tr");
    expect.assert(row !== null, "Expected the preview to be in a table row");
    const cells = within(row).getAllByRole("cell");
    expect(cells).toHaveLength(3);
    const [, eventCell, actionsCell] = cells;
    expect.assert(eventCell && actionsCell, "Expected event and actions cells");
    expect(within(eventCell).queryByRole("button")).toBeNull();
    fireEvent.click(
      within(actionsCell).getByRole("button", { name: "View details" }),
    );

    const dialog = screen.getByRole("dialog");
    expect(
      within(dialog).getByText(JSON.stringify(event, null, 2), {
        normalizer: (text) => text,
      }),
    ).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByText(publicationSummary)).toBeTruthy();
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("changes to Audit with a fresh fixed window and clears old rows", async () => {
    const auditEvent = {
      ...operationalEvent,
      id: "audit-1",
      source: "urn:workdown:audit" as const,
      type: "com.forge-ahead.rpc.outcome" as const,
      time: "2026-11-23T16:50:00.000Z",
      data: {
        installationId: "ari:cloud:jira::site/123",
        environment: "development",
        correlationId: "corr-2",
        reason: "succeeded" as const,
        method: "logs.list" as const,
      },
    };
    invoke
      .mockResolvedValueOnce(
        logPage({
          kind: "operational",
          events: [operationalEvent],
        }),
      )
      .mockResolvedValueOnce(logPage({ kind: "audit", events: [auditEvent] }));
    const { LogViewer } = await import("../../src/frontend/log-viewer");

    render(<LogViewer />);
    await screen.findByText("2026-11-23T16:30:00.000Z");
    vi.setSystemTime(new Date("2026-11-23T17:00:00.000Z"));
    fireEvent.click(screen.getByRole("tab", { name: "Audit" }));

    await waitFor(() =>
      expect(invoke).toHaveBeenLastCalledWith("logs.list", {
        kind: "audit",
        limit: 20,
        from: "2026-11-23T16:00:00.000Z",
        to: "2026-11-23T17:00:00.000Z",
      }),
    );
    expect(
      await screen.findByText(
        "com.forge-ahead.rpc.outcome · reason: succeeded · method: logs.list · source: urn:workdown:audit",
      ),
    ).toBeTruthy();
    expect(await screen.findByText("2026-11-23T16:50:00.000Z")).toBeTruthy();
    expect(screen.queryByText("2026-11-23T16:30:00.000Z")).toBeNull();
  });

  it("leads with the operational event name and includes its failure reason", async () => {
    invoke.mockResolvedValue(
      logPage({
        kind: "operational",
        events: [
          {
            ...operationalEvent,
            type: "com.workdown.log.warn",
            data: {
              environment: "development",
              installationId: "install-1",
              level: "warn",
              event: "workdown.jira-refresh",
              outcome: "failed",
              reason: "exhausted",
              correlationId: "11111111-1111-4111-8111-111111111111",
            },
          },
        ],
      }),
    );
    const { LogViewer } = await import("../../src/frontend/log-viewer");
    render(<LogViewer />);
    expect(
      await screen.findByText(
        "workdown.jira-refresh · failed · reason: exhausted · source: urn:workdown:operational",
      ),
    ).toBeTruthy();
  });

  it("shows a web Command gate and both status codes without a legacy completion event", async () => {
    invoke.mockResolvedValue(
      logPage({
        kind: "operational",
        events: [
          {
            ...operationalEvent,
            type: "com.workdown.log.warn",
            data: {
              environment: "development",
              installationId: "install-1",
              level: "warn",
              event: "workdown.command",
              callPath: "web",
              gate: "input",
              method: "document.get",
              outcome: "refused",
              durationMs: 42,
              statusCode: 200,
              rpcErrorCode: -32602,
              correlationId: "11111111-1111-4111-8111-111111111111",
            },
          },
        ],
      }),
    );
    const { LogViewer } = await import("../../src/frontend/log-viewer");
    render(<LogViewer />);
    expect(
      await screen.findByText(/workdown\.command · path: web · gate: input/),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /view details/i }));
    expect(screen.getByText(/"statusCode": 200/)).toBeTruthy();
    expect(screen.getByText(/"rpcErrorCode": -32602/)).toBeTruthy();
  });

  it("shows a failed web Command without implying a response was sent", async () => {
    invoke.mockResolvedValue(
      logPage({
        kind: "operational",
        events: [
          {
            ...operationalEvent,
            data: {
              environment: "development",
              installationId: "install-1",
              level: "error",
              event: "workdown.command",
              callPath: "web",
              outcome: "failed",
              durationMs: 42,
              correlationId: "11111111-1111-4111-8111-111111111111",
            },
          },
        ],
      }),
    );
    const { LogViewer } = await import("../../src/frontend/log-viewer");
    render(<LogViewer />);
    expect(
      await screen.findByText(/workdown\.command · path: web.*failed/),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /view details/i }));
    expect(screen.queryByText(/statusCode|rpcErrorCode/)).toBeNull();
  });

  it("renders a legacy completion record if the bridge supplies one", async () => {
    invoke.mockResolvedValue({
      result: {
        kind: "operational",
        order: "newest-first",
        events: [
          {
            ...operationalEvent,
            data: {
              environment: "development",
              installationId: "install-1",
              level: "info",
              event: "workdown.rpc.completed",
              outcome: "success",
            },
          },
        ],
      },
    });
    const { LogViewer } = await import("../../src/frontend/log-viewer");
    render(<LogViewer />);
    expect(
      await screen.findByText(/workdown\.rpc\.completed · success/),
    ).toBeTruthy();
  });

  it("loads one continuation batch per click and deduplicates repeated ids", async () => {
    const repeated = { ...operationalEvent };
    const second = {
      ...operationalEvent,
      id: "op-2",
      time: "2026-11-23T16:20:00.000Z",
    };
    invoke
      .mockResolvedValueOnce(
        logPage({
          kind: "operational",
          events: [operationalEvent],
          nextCursor: "cursor-1",
        }),
      )
      .mockResolvedValueOnce(
        logPage({
          kind: "operational",
          events: [repeated, second],
        }),
      );
    const { LogViewer } = await import("../../src/frontend/log-viewer");

    render(<LogViewer />);
    await screen.findByText("2026-11-23T16:30:00.000Z");
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));

    await waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
    expect(invoke).toHaveBeenLastCalledWith("logs.list", {
      kind: "operational",
      limit: 20,
      from: "2026-11-23T15:45:00.000Z",
      to: "2026-11-23T16:45:00.000Z",
      cursor: "cursor-1",
    });
    expect(await screen.findByText("2026-11-23T16:20:00.000Z")).toBeTruthy();
    expect(screen.getByText("2 events shown. Newest first.")).toBeTruthy();
  });

  it("restarts the search after an invalid continuation", async () => {
    invoke
      .mockResolvedValueOnce(
        logPage({
          kind: "operational",
          events: [operationalEvent],
          nextCursor: "cursor-1",
        }),
      )
      .mockResolvedValueOnce({
        error: { code: -32602, message: "Invalid params" },
      })
      .mockResolvedValueOnce(logPage({ kind: "operational", events: [] }));
    const { LogViewer } = await import("../../src/frontend/log-viewer");

    render(<LogViewer />);
    await screen.findByText("2026-11-23T16:30:00.000Z");
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    expect(
      await screen.findByText(
        "The log query could not be used. Restart search to try a fresh one-hour window.",
      ),
    ).toBeTruthy();

    vi.setSystemTime(new Date("2026-11-23T17:10:00.000Z"));
    fireEvent.click(screen.getByRole("button", { name: "Restart search" }));

    await waitFor(() =>
      expect(invoke).toHaveBeenLastCalledWith("logs.list", {
        kind: "operational",
        limit: 20,
        from: "2026-11-23T16:10:00.000Z",
        to: "2026-11-23T17:10:00.000Z",
      }),
    );
  });

  it("ignores superseded responses after a kind change", async () => {
    let resolveOperational: (value: unknown) => void = () => undefined;
    invoke
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveOperational = resolve;
        }),
      )
      .mockResolvedValueOnce(logPage({ kind: "audit", events: [] }));
    const { LogViewer } = await import("../../src/frontend/log-viewer");

    render(<LogViewer />);
    fireEvent.click(screen.getByRole("tab", { name: "Audit" }));
    resolveOperational(
      logPage({
        kind: "operational",
        events: [operationalEvent],
      }),
    );

    await waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.queryByText("2026-11-23T16:30:00.000Z")).toBeNull(),
    );
  });

  it("suggests trying later when the Command asks for a retry", async () => {
    invoke.mockResolvedValueOnce({
      body: { error: { code: -32002, message: "Internal detail" } },
    });
    const { LogViewer } = await import("../../src/frontend/log-viewer");
    render(<LogViewer />);
    expect(await screen.findByText(/try again later/i)).toBeTruthy();
    expect(screen.queryByText("Internal detail")).toBeNull();
  });

  it("keeps rows on continuation unavailability but clears them on forbidden", async () => {
    invoke
      .mockResolvedValueOnce(
        logPage({
          kind: "operational",
          events: [operationalEvent],
          nextCursor: "cursor-1",
        }),
      )
      .mockResolvedValueOnce({
        error: { code: -32014, message: "Logs unavailable" },
      })
      .mockResolvedValueOnce({ error: { code: -32001, message: "Forbidden" } });
    const { LogViewer } = await import("../../src/frontend/log-viewer");

    render(<LogViewer />);
    await screen.findByText("2026-11-23T16:30:00.000Z");
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    expect(
      await screen.findByText(
        "Stored logs are unavailable right now. Retry the request.",
      ),
    ).toBeTruthy();
    expect(screen.getByText("2026-11-23T16:30:00.000Z")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(
      await screen.findByText(
        "Jira global ADMINISTER permission is required to view stored logs.",
      ),
    ).toBeTruthy();
    expect(screen.queryByText("2026-11-23T16:30:00.000Z")).toBeNull();
  });
});
