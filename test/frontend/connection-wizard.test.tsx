// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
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
      onChange,
    }: {
      id: string;
      value: string;
      type?: string;
      onChange: React.ChangeEventHandler<HTMLInputElement>;
    }) => <input id={id} value={value} type={type} onChange={onChange} />,
    DynamicTable: ({
      rows,
    }: {
      rows: { key: string; cells: { key: string; content: ReactNode }[] }[];
    }) => (
      <table>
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
  click("Add connector");
  click("Invite to send");
  click("Next");
  fireEvent.change(screen.getByLabelText("Destination Jira cloud ID"), {
    target: { value: cloudId },
  });
  fireEvent.change(screen.getByLabelText("Destination Forge environment ID"), {
    target: { value: environmentId },
  });
  click("Authorize");
  await screen.findByRole("button", { name: "Copy invitation" });
  expect(invoke).toHaveBeenCalledWith("connections.invite", {
    destination: { cloudId, environmentId },
  });
  expect(screen.queryByText(bundle.bootstrapSecret)).toBeNull();
  click("Copy invitation");
  await waitFor(() =>
    expect(writeText).toHaveBeenCalledWith(JSON.stringify(bundle)),
  );
  click("Done");
  expect(await screen.findByText("Pending")).toBeTruthy();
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
  render(<ConnectionWizard />);
  await screen.findByText("No Peer Connections yet.");
  click("Add connector");
  click("Import invitation to receive");
  click("Next");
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
  click("Accept");
  expect(
    await screen.findByText("Active — readiness unconfirmed"),
  ).toBeTruthy();
  expect(invoke).toHaveBeenCalledWith("connections.accept", { connectionId });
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
  await screen.findByText("Active");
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

it("retains existing rows and retries the same continuation after a failed page", async () => {
  const first = {
    connectionId,
    peer: { cloudId, environmentId },
    direction: "outgoing",
    state: "pending",
  };
  let attempts = 0;
  invoke.mockImplementation(
    async (method: string, params: { cursor?: string }) => {
      if (method === "connections.siteDetails")
        return { ok: true, result: { cloudId, environmentId } };
      if (!params.cursor)
        return {
          ok: true,
          result: { connections: [first], nextCursor: "continuation" },
        };
      if (++attempts === 1) return { ok: false, code: -32603 };
      return {
        ok: true,
        result: {
          connections: [
            { ...first, connectionId: environmentId, state: "revoked" },
          ],
        },
      };
    },
  );
  render(<ConnectionWizard />);
  await screen.findByText("Pending");
  click("Load more");
  await screen.findByText("Could not load Peer Connections. Try refreshing.");
  expect(screen.getByText("Pending")).toBeTruthy();
  click("Load more");
  expect(await screen.findByText("Revoked")).toBeTruthy();
  expect(screen.getByText("Pending")).toBeTruthy();
  expect(invoke.mock.calls.filter(([, params]) => params.cursor)).toEqual([
    ["connections.list", { cursor: "continuation" }],
    ["connections.list", { cursor: "continuation" }],
  ]);
});
