// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";

const { invoke, isEnabled, open } = vi.hoisted(() => ({
  invoke: vi.fn(),
  isEnabled: vi.fn(),
  open: vi.fn(),
}));
vi.mock("@forge/bridge", () => ({ invoke, rovo: { isEnabled, open } }));
vi.mock("@forge/react", () => {
  const Container = ({ children }: { children?: ReactNode }) => (
    <div>{children}</div>
  );
  return {
    Stack: Container,
    Inline: Container,
    Text: Container,
    Lozenge: Container,
    Link: Container,
    ErrorMessage: Container,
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
    TextArea: ({
      id,
      value,
      isReadOnly,
    }: {
      id: string;
      value: string;
      isReadOnly?: boolean;
    }) => <textarea id={id} value={value} readOnly={isReadOnly} />,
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

import { ConnectionAutomationWebhook } from "../../src/frontend/automation-webhook-settings";
import { ConnectionWizard } from "../../src/frontend/connection-wizard";

const cloudId = "00000000-0000-4000-8000-000000000001";
const environmentId = "00000000-0000-4000-8000-000000000002";
const connectionId = "00000000-0000-4000-8000-000000000003";
const click = (name: string) =>
  fireEvent.click(screen.getByRole("button", { name }));
function mockConnections(
  respond: (
    method: string,
    payload: { configuration?: unknown },
  ) => Promise<unknown>,
) {
  invoke.mockImplementation(async (method: string, payload) => {
    if (method !== "connections.overview") return respond(method, payload);
    const page = (await respond("connections.list", {})) as { result: unknown };
    return {
      result: {
        site: { ok: true, result: { cloudId, environmentId } },
        page: { ok: true, result: page.result },
      },
    };
  });
}

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

it("configures the Automation webhook from an active Receive connection", async () => {
  let configured = false;
  mockConnections(async (method) => {
    if (method === "webhooks.set") configured = true;
    if (method.startsWith("webhooks."))
      return { result: { connection: connectionId, configured } };
    return {
      result: {
        connections: [
          {
            connectionId,
            peer: { cloudId, environmentId },
            direction: "incoming",
            state: "active",
            phase: "ready",
            readiness: "confirmed",
          },
        ],
      },
    };
  });
  render(<ConnectionWizard onOpenOperationalLogs={() => {}} />);
  await screen.findByText("Ready");
  click("View details");
  await screen.findByText("Not configured");
  const url =
    "https://api-private.atlassian.com/automation/webhooks/jira/a/example/rule";
  const secret = screen.getByLabelText("Webhook secret");
  expect(secret.getAttribute("type")).toBe("password");
  fireEvent.change(screen.getByLabelText("Webhook URL"), {
    target: { value: url },
  });
  fireEvent.change(secret, { target: { value: "synthetic-token" } });
  expect(invoke).not.toHaveBeenCalledWith("webhooks.set", expect.anything());
  click("Save webhook");
  await screen.findByText("Configured");
  expect(invoke).toHaveBeenCalledWith("webhooks.set", {
    connection: connectionId,
    configuration: { url, webhookSecret: "synthetic-token" },
  });
  click("Close details");
  click("View details");
  await screen.findByText("Configured");
  expect(screen.queryByDisplayValue(url)).toBeNull();
  expect(screen.queryByDisplayValue("synthetic-token")).toBeNull();
});

const activeIncoming = {
  connectionId,
  peer: { cloudId, environmentId },
  direction: "incoming",
  state: "active",
  phase: "readiness-pending",
  invitationExpiresAt: "2026-12-29T00:00:00Z",
} as const;
const webhookStatus = (configured: boolean) => ({
  result: { connection: connectionId, configured },
});
function pendingWebhookStatus() {
  let resolve!: (response: ReturnType<typeof webhookStatus>) => void;
  const promise = new Promise<ReturnType<typeof webhookStatus>>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function enterWebhookConfiguration() {
  fireEvent.change(screen.getByLabelText("Webhook URL"), {
    target: { value: "https://example.test/automation/webhook" },
  });
  fireEvent.change(screen.getByLabelText("Webhook secret"), {
    target: { value: "synthetic-token" },
  });
}

it("ignores a replaced webhook status read and shows the saved configuration", async () => {
  const older = pendingWebhookStatus();
  const current = pendingWebhookStatus();
  invoke
    .mockReturnValueOnce(older.promise)
    .mockReturnValueOnce(current.promise)
    .mockResolvedValueOnce(webhookStatus(true));
  render(<ConnectionAutomationWebhook details={activeIncoming} />, {
    reactStrictMode: true,
  });
  expect(invoke.mock.calls).toEqual([
    ["webhooks.get", { connection: connectionId }],
    ["webhooks.get", { connection: connectionId }],
  ]);

  await act(async () => older.resolve(webhookStatus(true)));
  expect(screen.getByRole("status")).toBeTruthy();
  expect(screen.queryByText("Configured")).toBeNull();

  await act(async () => current.resolve(webhookStatus(false)));
  expect(screen.getByText("Not configured")).toBeTruthy();
  enterWebhookConfiguration();
  click("Save webhook");
  expect(await screen.findByText("Configured")).toBeTruthy();
  expect(screen.queryByText("Not configured")).toBeNull();
});

it("sends one webhook save for two activations before the panel rerenders", async () => {
  const saving = pendingWebhookStatus();
  invoke
    .mockResolvedValueOnce(webhookStatus(false))
    .mockReturnValue(saving.promise);
  render(<ConnectionAutomationWebhook details={activeIncoming} />);
  await screen.findByText("Not configured");
  enterWebhookConfiguration();
  const button = screen.getByRole("button", { name: "Save webhook" });

  act(() => {
    fireEvent.click(button);
    fireEvent.click(button);
  });
  expect(
    invoke.mock.calls.filter(([method]) => method === "webhooks.set"),
  ).toHaveLength(1);

  await act(async () => saving.resolve(webhookStatus(true)));
  expect(screen.getByText("Configured")).toBeTruthy();
});

it("can replace a saved webhook without revealing its credentials and removes it only after confirmation", async () => {
  let configured = true;
  mockConnections(async (method, payload) => {
    if (method === "webhooks.set") configured = payload.configuration !== null;
    if (method.startsWith("webhooks."))
      return { result: { connection: connectionId, configured } };
    return {
      result: {
        connections: [
          {
            connectionId,
            peer: { cloudId, environmentId },
            direction: "incoming",
            state: "active",
            phase: "ready",
            readiness: "confirmed",
          },
        ],
      },
    };
  });
  render(<ConnectionWizard onOpenOperationalLogs={() => {}} />);
  await screen.findByText("Ready");
  click("View details");
  await screen.findByText("Configured");
  click("Replace");
  expect(screen.getByLabelText<HTMLInputElement>("Webhook secret").value).toBe(
    "",
  );
  fireEvent.change(screen.getByLabelText("Webhook secret"), {
    target: { value: "discard-this" },
  });
  click("Cancel");
  click("Replace");
  expect(screen.getByLabelText<HTMLInputElement>("Webhook secret").value).toBe(
    "",
  );
  const url =
    "https://api-private.atlassian.com/automation/webhooks/jira/a/example/replacement";
  fireEvent.change(screen.getByLabelText("Webhook URL"), {
    target: { value: url },
  });
  fireEvent.change(screen.getByLabelText("Webhook secret"), {
    target: { value: "new-token" },
  });
  click("Save webhook");
  await screen.findByRole("button", { name: "Remove" });
  expect(invoke).toHaveBeenCalledWith("webhooks.set", {
    connection: connectionId,
    configuration: { url, webhookSecret: "new-token" },
  });
  click("Remove");
  expect(invoke).not.toHaveBeenCalledWith("webhooks.set", {
    connection: connectionId,
    configuration: null,
  });
  click("Confirm removal");
  await screen.findByText("Not configured");
  expect(invoke).toHaveBeenCalledWith("webhooks.set", {
    connection: connectionId,
    configuration: null,
  });
});

it("suggests trying later when an invitation cannot run yet", async () => {
  mockConnections(async (method) =>
    method === "connections.invite"
      ? { error: { code: -32002, message: "Internal detail" } }
      : { result: { connections: [] } },
  );
  render(<ConnectionWizard onOpenOperationalLogs={() => {}} />);
  await screen.findByText("No Peer Connections yet.");
  click("Create connection");
  click("Invite to send");
  fireEvent.change(screen.getByLabelText("Destination Jira cloud ID"), {
    target: { value: cloudId },
  });
  fireEvent.change(screen.getByLabelText("Destination Forge environment ID"), {
    target: { value: environmentId },
  });
  click("Create invitation");
  expect(await screen.findByText(/try again later/i)).toBeTruthy();
});

it("suggests trying later when a webhook save cannot run yet", async () => {
  invoke.mockResolvedValueOnce(webhookStatus(false)).mockResolvedValueOnce({
    error: { code: -32002, message: "Internal detail" },
  });
  render(<ConnectionAutomationWebhook details={activeIncoming} />);
  await screen.findByText("Not configured");
  enterWebhookConfiguration();
  click("Save webhook");
  expect(await screen.findByText(/try again later/i)).toBeTruthy();
});

it("preserves a refusal from the Connection overview", async () => {
  invoke.mockResolvedValueOnce({
    error: { code: -32001, message: "Forbidden" },
  });
  render(<ConnectionWizard onOpenOperationalLogs={() => {}} />);
  expect(
    await screen.findByText(/current Jira Site Admin permission/),
  ).toBeTruthy();
  expect(invoke).toHaveBeenCalledWith("connections.overview", {});
});

it("guides first-time setup and shows site IDs as selectable fields on request", async () => {
  mockConnections(async () => ({ result: { connections: [] } }));
  render(<ConnectionWizard onOpenOperationalLogs={() => {}} />);

  expect(screen.getByRole("status")).toBeTruthy();
  expect(screen.queryByText("No Peer Connections yet.")).toBeNull();
  await screen.findByText("No Peer Connections yet.");
  expect(screen.getByRole("heading", { name: "Connections" })).toBeTruthy();
  expect(screen.getByText(/sharing back requires a separate/i)).toBeTruthy();
  expect(
    screen.getAllByRole("button", { name: "Create connection" }),
  ).toHaveLength(1);
  expect(screen.queryByLabelText("Jira cloud ID")).toBeNull();
  click("Show site details");
  // Forge UI Kit cannot write to the clipboard, so there are no copy buttons:
  // each ID is a read-only field the admin selects and copies by hand.
  for (const [label, value] of [
    ["Jira cloud ID", cloudId],
    ["Forge environment ID", environmentId],
  ] as const) {
    const field = screen.getByLabelText(label) as HTMLInputElement;
    expect(field.value).toBe(value);
    expect(field.readOnly).toBe(true);
  }
  expect(screen.queryByRole("button", { name: /copy/i })).toBeNull();
});

it("authorizes an outgoing invitation, keeps it pending, and offers the bundle only until dismissal", async () => {
  const bundle = {
    connectionId,
    bootstrapSecret: "synthetic-one-time-material",
  };
  mockConnections(async (method) => {
    if (method === "connections.invite") return { result: bundle };
    return {
      result: {
        connections: invoke.mock.calls.some(
          ([name]) => name === "connections.invite",
        )
          ? [
              {
                connectionId,
                peer: { cloudId, environmentId },
                state: "pending",
                phase: "invited",
                direction: "outgoing",
              },
            ]
          : [],
      },
    };
  });
  render(<ConnectionWizard onOpenOperationalLogs={() => {}} />);
  await screen.findByText("No Peer Connections yet.");
  click("Create connection");
  click("Invite to send");
  expect(
    screen.getByRole("heading", { name: "Create an outgoing invitation" }),
  ).toBeTruthy();
  expect(screen.getByText(/\b10 outgoing Peer Connections\b/i)).toBeTruthy();
  expect(screen.queryByLabelText("Invitation bundle")).toBeNull();
  fireEvent.change(screen.getByLabelText("Destination Jira cloud ID"), {
    target: { value: cloudId },
  });
  fireEvent.change(screen.getByLabelText("Destination Forge environment ID"), {
    target: { value: environmentId },
  });
  click("Create invitation");
  const invitation = (await screen.findByLabelText(
    "Invitation",
  )) as HTMLTextAreaElement;
  expect(invoke).toHaveBeenCalledWith("connections.invite", {
    destination: { cloudId, environmentId },
  });
  expect(invitation.readOnly).toBe(true);
  expect(invitation.value).toBe(JSON.stringify(bundle));
  expect(screen.queryByRole("button", { name: /copy/i })).toBeNull();
  expect(
    screen.getByRole("heading", { name: "Next steps to finish connecting" }),
  ).toBeTruthy();
  for (const step of [
    /send it privately/i,
    /Import invitation to receive/i,
    /select Accept\b/i,
    /becomes Ready\b/i,
  ])
    expect(screen.getByText(step)).toBeTruthy();
  expect(screen.getByText(/expires in 24 hours/i)).toBeTruthy();
  click("Done");
  expect(await screen.findByText("Pending")).toBeTruthy();
  expect(
    screen.getByText(/Waiting for the Destination Site Admin/),
  ).toBeTruthy();
  expect(screen.queryByLabelText("Invitation")).toBeNull();
  expect(screen.queryByDisplayValue(JSON.stringify(bundle))).toBeNull();
});

it.each(["enabled", "disabled", "launch fails"])(
  "explains a confirmed binding failure and offers diagnostics when Rovo is %s",
  async (availability) => {
    mockConnections(async (method) => {
      if (method === "connections.invite")
        return {
          error: { code: -32015, message: "Connection binding unavailable" },
        };
      return { result: { connections: [] } };
    });
    isEnabled.mockResolvedValue(availability !== "disabled");
    if (availability === "launch fails") open.mockRejectedValue(new Error());
    else open.mockResolvedValue(undefined);
    const openOperationalLogs = vi.fn();
    render(<ConnectionWizard onOpenOperationalLogs={openOperationalLogs} />);
    await screen.findByText("No Peer Connections yet.");
    click("Create connection");
    click("Invite to send");
    fireEvent.change(screen.getByLabelText("Destination Jira cloud ID"), {
      target: { value: cloudId },
    });
    fireEvent.change(
      screen.getByLabelText("Destination Forge environment ID"),
      {
        target: { value: environmentId },
      },
    );
    click("Create invitation");
    expect(
      await screen.findByText(/The invitation was not created/),
    ).toBeTruthy();
    expect(screen.queryByLabelText("Invitation")).toBeNull();
    click("Open Operational logs");
    expect(openOperationalLogs).toHaveBeenCalledOnce();
    click("Ask SCG Scout");
    if (availability === "enabled") {
      await vi.waitFor(() =>
        expect(open).toHaveBeenCalledWith({
          type: "forge",
          agentName: "SCG Scout",
          agentKey: "scg-scout",
          prompt: expect.stringContaining("Operational logs"),
        }),
      );
    } else {
      expect(
        await screen.findByText(/open it and select SCG Scout/),
      ).toBeTruthy();
      if (availability === "disabled") expect(open).not.toHaveBeenCalled();
    }
  },
);

it("imports a masked invitation without accepting until the admin selects the pending row action", async () => {
  const bundle = { bootstrapSecret: "synthetic-incoming-material" };
  let state: "pending" | "active" | undefined;
  mockConnections(async (method) => {
    if (method === "connections.import") state = "pending";
    if (method === "connections.accept") state = "active";
    return {
      result: {
        connections: state
          ? [
              {
                connectionId,
                peer: { cloudId, environmentId },
                state,
                phase: state === "active" ? "readiness-pending" : "invited",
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
  const valid = JSON.stringify(bundle);
  const malformed = valid.slice(0, -1);
  fireEvent.change(input, { target: { value: malformed } });
  click("Import");
  expect(
    await screen.findByText("Paste a valid invitation bundle."),
  ).toBeTruthy();
  expect(input.value).toBe(malformed);
  expect(invoke).not.toHaveBeenCalledWith(
    "connections.import",
    expect.anything(),
  );
  fireEvent.change(input, { target: { value: `${input.value}}` } });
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
  click("Create connection");
  click("Import invitation to receive");
  const reopened = screen.getByLabelText(
    "Invitation bundle",
  ) as HTMLInputElement;
  expect(reopened.value).toBe("");
  fireEvent.change(reopened, { target: { value: malformed } });
  click("Cancel");
  click("Create connection");
  click("Import invitation to receive");
  expect(
    (screen.getByLabelText("Invitation bundle") as HTMLInputElement).value,
  ).toBe("");
  expect(screen.queryByText("Paste a valid invitation bundle.")).toBeNull();
  click("Cancel");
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

it.each([false, true])(
  "shows a refused acceptance with no accept action (expired=%s)",
  async (invitationExpired) => {
    mockConnections(async () => ({
      result: {
        connections: [
          {
            connectionId,
            peer: { cloudId, environmentId },
            direction: "incoming",
            state: "pending",
            phase: "refused",
            invitationExpired,
          },
        ],
      },
    }));

    render(<ConnectionWizard onOpenOperationalLogs={() => {}} />);
    expect(await screen.findByText("Refused")).toBeTruthy();
    expect(
      screen.getByText("Ask the Source Site Admin for a new invitation."),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: /accept/i })).toBeNull();
  },
);

it("shows acceptance in progress and offers safe recovery if it is unconfirmed", async () => {
  const openOperationalLogs = vi.fn();
  let rejectAcceptance = (_error: Error) => {};
  const acceptance = new Promise<never>((_, reject) => {
    rejectAcceptance = reject;
  });
  let attempted = false;
  mockConnections(async (method) => {
    if (method === "connections.accept") {
      attempted = true;
      return acceptance;
    }
    return {
      result: {
        connections: [
          {
            connectionId,
            peer: { cloudId, environmentId },
            direction: "incoming",
            state: "pending",
            phase: attempted ? "acceptance-pending" : "invited",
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

it("offers revoke instead of retry for an exhausted handshake", async () => {
  mockConnections(async () => ({
    result: {
      connections: [
        {
          connectionId,
          peer: { cloudId, environmentId },
          direction: "incoming",
          state: "active",
          phase: "readiness-exhausted",
          readiness: "unconfirmed",
        },
      ],
    },
  }));
  render(<ConnectionWizard onOpenOperationalLogs={() => {}} />);
  expect(await screen.findByText("Readiness exhausted")).toBeTruthy();
  expect(screen.getByText("Revoke and request a new invitation.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /retry/i })).toBeNull();
  click("Revoke");
  expect(screen.getByRole("button", { name: "Confirm revoke" })).toBeTruthy();
});

it("requires confirmation before revoking and reports cleanup separately", async () => {
  let revoked = false;
  mockConnections(async (method) => {
    if (method === "connections.revoke") revoked = true;
    return {
      result: {
        connections: [
          {
            connectionId,
            peer: { cloudId, environmentId },
            direction: "incoming",
            state: revoked ? "revoked" : "active",
            phase: revoked ? "revoked" : "ready",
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
  render(<ConnectionWizard onOpenOperationalLogs={() => {}} />);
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
