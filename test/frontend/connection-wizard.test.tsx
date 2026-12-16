// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@forge/bridge", () => ({ invoke }));
vi.mock("@forge/react", () => {
  const Container = ({ children }: { children?: ReactNode }) => (
    <div>{children}</div>
  );
  return {
    Stack: Container,
    Inline: Container,
    Text: Container,
    Lozenge: Container,
    Heading: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
    EmptyState: ({
      header,
      description,
      primaryAction,
    }: {
      header: string;
      description: string;
      primaryAction: ReactNode;
    }) => (
      <section>
        <h3>{header}</h3>
        <p>{description}</p>
        {primaryAction}
      </section>
    ),
    SectionMessage: Container,
    Spinner: () => <div role="status">Loading</div>,
    Button: ({
      children,
      onClick,
      isDisabled,
    }: {
      children: ReactNode;
      onClick: () => void;
      isDisabled?: boolean;
    }) => (
      <button type="button" disabled={isDisabled} onClick={onClick}>
        {children}
      </button>
    ),
    Label: ({
      children,
      labelFor,
    }: {
      children: ReactNode;
      labelFor: string;
    }) => <label htmlFor={labelFor}>{children}</label>,
    Textfield: ({
      id,
      value,
      type,
      isReadOnly,
      onChange,
    }: {
      id: string;
      value: string;
      type?: string;
      isReadOnly?: boolean;
      onChange?: React.ChangeEventHandler<HTMLInputElement>;
    }) => (
      <input
        id={id}
        value={value}
        type={type}
        readOnly={isReadOnly}
        onChange={onChange}
      />
    ),
    DynamicTable: ({
      head,
      rows,
      label,
    }: {
      head: { cells: { key: string; content: ReactNode }[] };
      rows: { key: string; cells: { key: string; content: ReactNode }[] }[];
      label: string;
    }) => (
      <table aria-label={label}>
        <thead>
          <tr>
            {head.cells.map((cell) => (
              <th key={cell.key}>{cell.content}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.key}>
              {row.cells.map((cell) => (
                <td key={cell.key}>{cell.content}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    ),
  };
});

import { ConnectionWizard } from "../../src/frontend/connection-wizard";

const cloudId = "00000000-0000-4000-8000-000000000001";
const environmentId = "00000000-0000-4000-8000-000000000002";
const connectionId = "00000000-0000-4000-8000-000000000003";
const click = (name: string) =>
  fireEvent.click(screen.getByRole("button", { name }));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

it("guides first-time setup without putting site copy controls on the main page", async () => {
  invoke.mockImplementation(async (method: string) =>
    method === "connections.siteDetails"
      ? { ok: true, result: { cloudId, environmentId } }
      : { ok: true, result: { connections: [] } },
  );
  render(<ConnectionWizard />);

  expect(screen.getByRole("status")).toBeTruthy();
  expect(screen.queryByText("No Peer Connections yet.")).toBeNull();
  await screen.findByText("No Peer Connections yet.");
  expect(screen.getByRole("heading", { name: "Connections" })).toBeTruthy();
  expect(screen.getByText(/sharing back requires a separate/i)).toBeTruthy();
  expect(
    screen.getAllByRole("button", { name: "Create connection" }),
  ).toHaveLength(1);
  expect(screen.queryByRole("button", { name: "Copy" })).toBeNull();
  click("Show site details");
  // The IDs are read-only fields, so they stay selectable if copy is blocked,
  // each with a compact copy button in the same row.
  for (const [label, value] of [
    ["Jira cloud ID", cloudId],
    ["Forge environment ID", environmentId],
  ] as const) {
    const field = screen.getByLabelText(label) as HTMLInputElement;
    expect(field.value).toBe(value);
    expect(field.readOnly).toBe(true);
  }
  expect(screen.getAllByRole("button", { name: "Copy" })).toHaveLength(2);
});

it("authorizes an outgoing invitation, keeps it pending, and offers the bundle only until dismissal", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const bundle = {
    connectionId,
    bootstrapSecret: "synthetic-one-time-material",
  };
  invoke.mockImplementation(async (method: string) => {
    if (method === "connections.siteDetails")
      return { ok: true, result: { cloudId, environmentId } };
    if (method === "connections.invite") return { ok: true, result: bundle };
    return {
      ok: true,
      result: {
        connections: invoke.mock.calls.some(
          ([name]) => name === "connections.invite",
        )
          ? [
              {
                connectionId,
                peer: { cloudId, environmentId },
                state: "pending",
                direction: "outgoing",
              },
            ]
          : [],
      },
    };
  });
  render(<ConnectionWizard />);
  await screen.findByText("No Peer Connections yet.");
  click("Create connection");
  click("Invite to send");
  expect(
    screen.getByRole("heading", { name: "Create an outgoing invitation" }),
  ).toBeTruthy();
  expect(screen.queryByLabelText("Invitation bundle")).toBeNull();
  fireEvent.change(screen.getByLabelText("Destination Jira cloud ID"), {
    target: { value: cloudId },
  });
  fireEvent.change(screen.getByLabelText("Destination Forge environment ID"), {
    target: { value: environmentId },
  });
  click("Create invitation");
  await screen.findByRole("button", { name: "Copy invitation" });
  expect(invoke).toHaveBeenCalledWith("connections.invite", {
    destination: { cloudId, environmentId },
  });
  expect(screen.queryByText(bundle.bootstrapSecret)).toBeNull();
  click("Copy invitation");
  await waitFor(() =>
    expect(writeText).toHaveBeenCalledWith(JSON.stringify(bundle)),
  );
  expect(
    screen.getByRole("heading", { name: "Next steps to finish connecting" }),
  ).toBeTruthy();
  for (const step of [
    /1\. Copy the invitation, then send it privately to the Destination Site Admin/,
    /2\. The Destination Site Admin opens Workdown admin on their site and selects Import invitation to receive/,
    /3\. They review the pending row and select Accept/,
    /4\. Return here and select Refresh. This row becomes Ready/,
  ])
    expect(screen.getByText(step)).toBeTruthy();
  expect(screen.getByText(/expires in 24 hours/i)).toBeTruthy();
  click("Done");
  expect(await screen.findByText("Pending")).toBeTruthy();
  expect(
    screen.getByText(/Waiting for the Destination Site Admin/),
  ).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Copy invitation" })).toBeNull();
});

it("imports a masked invitation without accepting until the admin selects the pending row action", async () => {
  const bundle = { bootstrapSecret: "synthetic-incoming-material" };
  let state: "pending" | "active" | undefined;
  invoke.mockImplementation(async (method: string) => {
    if (method === "connections.siteDetails")
      return { ok: true, result: { cloudId, environmentId } };
    if (method === "connections.import") state = "pending";
    if (method === "connections.accept") state = "active";
    return {
      ok: true,
      result: {
        connections: state
          ? [
              {
                connectionId,
                peer: { cloudId, environmentId },
                state,
                direction: "incoming",
                readiness: state === "active" ? "unconfirmed" : undefined,
              },
            ]
          : [],
      },
    };
  });
  const openOperationalLogs = vi.fn();
  render(<ConnectionWizard onOpenOperationalLogs={openOperationalLogs} />);
  await screen.findByText("No Peer Connections yet.");
  click("Create connection");
  click("Import invitation to receive");
  expect(
    screen.getByRole("heading", { name: "Import an incoming invitation" }),
  ).toBeTruthy();
  expect(screen.queryByLabelText("Destination Jira cloud ID")).toBeNull();
  const input = screen.getByLabelText("Invitation bundle") as HTMLInputElement;
  expect(input.type).toBe("password");
  fireEvent.change(input, { target: { value: JSON.stringify(bundle) } });
  click("Import");
  await screen.findByText("Pending");
  expect(invoke).toHaveBeenCalledWith("connections.import", {
    invitation: bundle,
  });
  expect(invoke).not.toHaveBeenCalledWith(
    "connections.accept",
    expect.anything(),
  );
  expect(screen.queryByLabelText("Invitation bundle")).toBeNull();
  click("View details");
  expect(screen.getByText(/not filtered by Connection/i)).toBeTruthy();
  click("Open Operational logs");
  expect(openOperationalLogs).toHaveBeenCalledOnce();
  click("Close details");
  click("Accept");
  expect(await screen.findByText("Readiness unconfirmed")).toBeTruthy();
  expect(screen.queryByText("Ready")).toBeNull();
  expect(invoke).toHaveBeenCalledWith("connections.accept", { connectionId });
});

it("shows acceptance in progress and offers safe recovery if it is unconfirmed", async () => {
  const openOperationalLogs = vi.fn();
  let rejectAcceptance = (_error: Error) => {};
  const acceptance = new Promise<never>((_, reject) => {
    rejectAcceptance = reject;
  });
  let attempted = false;
  invoke.mockImplementation(async (method: string) => {
    if (method === "connections.siteDetails")
      return { ok: true, result: { cloudId, environmentId } };
    if (method === "connections.accept") {
      attempted = true;
      return acceptance;
    }
    return {
      ok: true,
      result: {
        connections: [
          {
            connectionId,
            peer: { cloudId, environmentId },
            direction: "incoming",
            state: "pending",
            ...(attempted ? { acceptanceProgress: "unconfirmed" } : {}),
          },
        ],
      },
    };
  });
  render(<ConnectionWizard onOpenOperationalLogs={openOperationalLogs} />);
  await screen.findByText("Pending");
  click("Accept");
  expect(screen.getByText("Accepting")).toBeTruthy();
  rejectAcceptance(new Error("synthetic private peer failure"));
  expect(await screen.findByText("Acceptance unconfirmed")).toBeTruthy();
  expect(screen.getByText(/check the list before trying again/i)).toBeTruthy();
  expect(screen.queryByText(/synthetic private peer failure/i)).toBeNull();
  click("Open Operational logs");
  expect(openOperationalLogs).toHaveBeenCalledOnce();
  expect(screen.getByRole("button", { name: "Retry acceptance" })).toBeTruthy();
});

it("requires confirmation before revoking and reports cleanup separately", async () => {
  let revoked = false;
  invoke.mockImplementation(async (method: string) => {
    if (method === "connections.siteDetails")
      return { ok: true, result: { cloudId, environmentId } };
    if (method === "connections.revoke") revoked = true;
    return {
      ok: true,
      result: {
        connections: [
          {
            connectionId,
            peer: { cloudId, environmentId },
            direction: "incoming",
            state: revoked ? "revoked" : "active",
            readiness: "confirmed",
            ...(revoked
              ? {
                  revocationNotification: "pending",
                  withdrawal: {
                    storage: { state: "succeeded" },
                    twg: { state: "unknown" },
                  },
                }
              : {}),
          },
        ],
      },
    };
  });
  render(<ConnectionWizard />);
  await screen.findByText("Ready");
  const table = screen.getByRole("table", { name: "Peer Connections" });
  expect(
    within(table)
      .getAllByRole("columnheader")
      .map((cell) => cell.textContent),
  ).toEqual(["Peer", "Direction", "Status", "Next action"]);
  expect(
    screen.queryByText(`Peer Forge environment ID: ${environmentId}`),
  ).toBeNull();
  click("View details");
  expect(
    screen.getByText(`Peer Forge environment ID: ${environmentId}`),
  ).toBeTruthy();
  click("Close details");
  click("Revoke");
  expect(invoke).not.toHaveBeenCalledWith(
    "connections.revoke",
    expect.anything(),
  );
  click("Confirm revoke");
  expect(await screen.findByText("Revoked")).toBeTruthy();
  expect(invoke).toHaveBeenCalledWith("connections.revoke", { connectionId });
  click("View details");
  expect(
    screen.getByText("Peer revocation notification: pending"),
  ).toBeTruthy();
  expect(screen.getByText("Teamwork Graph withdrawal: unknown")).toBeTruthy();
});

it("copies each site ID from the button in its own row", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  const readText = vi
    .fn()
    .mockResolvedValueOnce(cloudId)
    .mockResolvedValueOnce(environmentId);
  vi.stubGlobal("navigator", { clipboard: { writeText, readText } });
  invoke.mockImplementation(async (method: string) =>
    method === "connections.siteDetails"
      ? { ok: true, result: { cloudId, environmentId } }
      : { ok: true, result: { connections: [] } },
  );
  render(<ConnectionWizard />);
  await screen.findByText("No Peer Connections yet.");
  click("Show site details");
  const [cloudCopy, environmentCopy] = screen.getAllByRole("button", {
    name: "Copy",
  }) as HTMLElement[];
  fireEvent.click(cloudCopy as HTMLElement);
  await waitFor(() => expect(writeText).toHaveBeenLastCalledWith(cloudId));
  fireEvent.click(environmentCopy as HTMLElement);
  await waitFor(() =>
    expect(writeText).toHaveBeenLastCalledWith(environmentId),
  );
});

it("does not claim the cloud ID was copied when the clipboard still holds something else", async () => {
  // Reproduces the Loom feedback: the copy button reported success, but
  // pasting produced a stale Loom URL because the write never took effect.
  const staleClipboard =
    "https://www.loom.com/share/dc90b4ae5e1842519b991ed6f269e35b";
  vi.stubGlobal("navigator", {
    clipboard: {
      writeText: vi.fn().mockResolvedValue(undefined), // resolves, but is a no-op
      readText: vi.fn().mockResolvedValue(staleClipboard),
    },
  });
  invoke.mockImplementation(async (method: string) =>
    method === "connections.siteDetails"
      ? { ok: true, result: { cloudId, environmentId } }
      : { ok: true, result: { connections: [] } },
  );
  render(<ConnectionWizard />);
  await screen.findByText("No Peer Connections yet.");
  click("Show site details");

  fireEvent.click(
    screen.getAllByRole("button", { name: "Copy" })[0] as HTMLElement,
  );

  await screen.findByText(/Copied to clipboard|Could not copy/);
  expect(screen.queryByText("Copied to clipboard.")).toBeNull();
  expect(
    screen.getByText(
      "Could not copy to clipboard. Select the value in the field and copy it manually.",
    ),
  ).toBeTruthy();
});
