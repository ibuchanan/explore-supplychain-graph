/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { ReceivedWorkdown } from "../../src/frontend/received-workdown";

const { invoke, createHistory } = vi.hoisted(() => ({
  invoke: vi.fn(),
  createHistory: vi.fn(),
}));
vi.mock("@forge/bridge", () => ({ invoke, view: { createHistory } }));
vi.mock("@forge/react", () => {
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  );
  return {
    default: { render: vi.fn() },
    Heading: Wrapper,
    Text: Wrapper,
    Stack: Wrapper,
    SectionMessage: Wrapper,
    CodeBlock: ({ text }: { text: string }) => <pre>{text}</pre>,
    Spinner: ({ label }: { label: string }) => (
      <div role="status" aria-label={label} />
    ),
    Link: ({ href, children }: { href: string; children: ReactNode }) => (
      <a href={href}>{children}</a>
    ),
    Button: ({
      children,
      onClick,
    }: {
      children: ReactNode;
      onClick: () => void;
    }) => (
      <button type="button" onClick={onClick}>
        {children}
      </button>
    ),
  };
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

it("opens a search reference, retries a transient read, and copies the exact retained snapshot", async () => {
  const workdown = "---\nexact Workdown\n---\n";
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  createHistory.mockResolvedValue({
    location: { search: "?connection=incoming&document=ari%3Aexample%2F123" },
    listen: () => () => {},
  });
  invoke
    .mockResolvedValueOnce({ error: { code: -32002, message: "Retry later" } })
    .mockResolvedValueOnce({
      result: {
        state: "ready",
        connection: "incoming",
        document: "ari:example/123",
        loopback: false,
        title: "Fix checkout",
        description: "Checkout fails",
        workdown,
        updateSequenceNumber: 8,
        sourceUrl: "https://green.example.com/browse/BUG-1",
      },
    });
  render(<ReceivedWorkdown />);
  expect(screen.getByLabelText("Loading received Workdown")).toBeTruthy();
  fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
  expect(await screen.findByText("Fix checkout")).toBeTruthy();
  expect(invoke).toHaveBeenLastCalledWith("document.get", {
    connection: "incoming",
    document: "ari:example/123",
  });
  expect(
    screen
      .getByRole("link", { name: "Open issue on Source site" })
      .getAttribute("href"),
  ).toBe("https://green.example.com/browse/BUG-1");
  expect(screen.queryByText("Latest retained sequence: 8")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Automation details" }));
  expect(screen.getByText("Latest retained sequence: 8")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Copy Workdown" }));
  expect(await screen.findByText("Workdown copied.")).toBeTruthy();
  expect(writeText).toHaveBeenCalledWith(workdown);
});

it.each([
  [-32013, /No received Workdown/, false],
  [-32001, /link is unavailable/, false],
  [-32012, /Could not load received Workdown/, true],
  [-32603, /Could not load received Workdown/, true],
] as const)("presents document error %i safely", async (code, text, retry) => {
  createHistory.mockResolvedValue({
    location: { search: "?connection=incoming&document=ari%3Aexample%2F123" },
    listen: () => () => {},
  });
  invoke.mockResolvedValueOnce({ error: { code, message: "Internal detail" } });
  render(<ReceivedWorkdown />);
  expect(await screen.findByText(text)).toBeTruthy();
  expect(Boolean(screen.queryByRole("button", { name: "Retry" }))).toBe(retry);
  expect(screen.queryByText("Internal detail")).toBeNull();
});
