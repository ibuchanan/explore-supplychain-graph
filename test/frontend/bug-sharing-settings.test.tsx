/** @vitest-environment jsdom */
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { BugSharingSettings } from "../../src/frontend/bug-sharing-settings";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@forge/bridge", () => ({ invoke }));
vi.mock("@forge/react", () => ({
  default: { render: vi.fn() },
  Stack: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Text: ({ children }: { children: ReactNode }) => <p>{children}</p>,
  SectionMessage: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
  Label: ({
    children,
    labelFor,
  }: {
    children: ReactNode;
    labelFor: string;
  }) => <label htmlFor={labelFor}>{children}</label>,
  Select: ({
    inputId,
    options,
    value,
    onChange,
    isDisabled,
  }: {
    inputId: string;
    options: { label: string; value: string }[];
    value: { value: string };
    onChange: (choice: { value: string }) => void;
    isDisabled?: boolean;
  }) => (
    <select
      id={inputId}
      value={value.value}
      onChange={(event) => onChange({ value: event.target.value })}
      disabled={isDisabled}
    >
      {options.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  ),
  Button: ({
    children,
    onClick,
    isDisabled,
  }: {
    children: ReactNode;
    onClick: () => void;
    isDisabled?: boolean;
  }) => (
    <button type="button" onClick={onClick} disabled={isDisabled}>
      {children}
    </button>
  ),
}));
afterEach(() => {
  cleanup();
  invoke.mockReset();
});

const connectionId = "00000000-0000-4000-8000-000000000002";
const destinationCloudId = "00000000-0000-4000-8000-000000000003";
const projectId = "10001";
const loaded = {
  ok: true,
  result: {
    projectId,
    connectionId: null,
    connections: [{ connectionId, destinationCloudId }],
  },
};

it("retries a failed load and keeps the selected Connector after a failed save", async () => {
  invoke
    .mockRejectedValueOnce(new Error("private load error"))
    .mockResolvedValueOnce(loaded)
    .mockRejectedValueOnce(new Error("private save error"));
  render(<BugSharingSettings />);
  expect(
    await screen.findByText("Bug sharing settings couldn’t be loaded."),
  ).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  const select = await screen.findByLabelText<HTMLSelectElement>("Connector");
  fireEvent.change(select, { target: { value: connectionId } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(await screen.findByText(/couldn’t be saved/)).toBeTruthy();
  expect(select.value).toBe(connectionId);
  expect(screen.queryByText(/private .* error/)).toBeNull();
});

it("shows no Connector choices when access is denied", async () => {
  invoke.mockResolvedValueOnce({ ok: false, code: -32001 });
  render(<BugSharingSettings />);
  expect(await screen.findByText(/Only a Jira Project Admin/)).toBeTruthy();
  expect(screen.queryByLabelText("Connector")).toBeNull();
});

it("lets the admin turn off an unavailable saved Connector", async () => {
  invoke
    .mockResolvedValueOnce({
      ok: true,
      result: { projectId, connectionId, connections: [] },
    })
    .mockResolvedValueOnce({
      ok: true,
      result: { projectId, connectionId: null },
    });
  render(<BugSharingSettings />);
  expect(
    await screen.findByText(/saved Connector is no longer available/),
  ).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Connector"), {
    target: { value: "off" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(screen.getByText(/No outgoing Connectors are ready/)).toBeTruthy();
  expect(await screen.findByText("Saved setting: Off")).toBeTruthy();
  expect(
    screen.queryByText(/saved Connector is no longer available/),
  ).toBeNull();
  expect(screen.getByText(/No outgoing Connectors are ready/)).toBeTruthy();
  expect(invoke).toHaveBeenLastCalledWith("bugSharing.set", {
    connectionId: null,
  });
});

it("selects a Connector without writing until Save, then says the settings were saved", async () => {
  let resolveSave: (response: unknown) => void = () => {};
  const pendingSave = new Promise((resolve) => {
    resolveSave = resolve;
  });
  invoke.mockResolvedValueOnce(loaded).mockReturnValueOnce(pendingSave);
  render(<BugSharingSettings />);
  const select = await screen.findByLabelText<HTMLSelectElement>("Connector");
  const button = screen.getByRole<HTMLButtonElement>("button", {
    name: "Save",
  });
  expect(button.disabled).toBe(true);
  expect(screen.getByText(/including existing Bugs/)).toBeTruthy();
  expect(screen.queryByText(/No outgoing Connectors are ready/)).toBeNull();
  fireEvent.change(select, { target: { value: connectionId } });
  expect(button.disabled).toBe(false);
  expect(invoke).toHaveBeenCalledTimes(1);
  fireEvent.click(button);
  expect(screen.getByRole("button", { name: "Saving…" })).toBe(button);
  expect(button.disabled).toBe(true);
  expect(select.disabled).toBe(true);
  fireEvent.click(button);
  expect(invoke).toHaveBeenCalledTimes(2);
  resolveSave({ ok: true, result: { projectId, connectionId } });
  await waitFor(() =>
    expect(invoke).toHaveBeenLastCalledWith("bugSharing.set", { connectionId }),
  );
  expect(await screen.findByText("Bug sharing settings saved.")).toBeTruthy();
});
