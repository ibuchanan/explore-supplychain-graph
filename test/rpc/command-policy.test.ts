import { describe, expect, it } from "vitest";
import {
  appRequiresSiteAdmin,
  isReadOnly,
  requiresSiteAdmin,
  verifiedRole,
} from "../../src/rpc/command-policy";

describe("Command policy", () => {
  it("requires Site Admin for workdown.export everywhere except Scout", () => {
    expect(appRequiresSiteAdmin("workdown.export", "web")).toBe(true);
    expect(appRequiresSiteAdmin("workdown.export", "resolver")).toBe(true);
    expect(appRequiresSiteAdmin("workdown.export", "action")).toBe(false);
    expect(appRequiresSiteAdmin("logs.list", "web")).toBe(false);
  });

  it("adds the contract's jira:administer Authority on every path", () => {
    for (const callPath of ["web", "resolver", "action"] as const)
      expect(requiresSiteAdmin("connections.list", callPath)).toBe(true);
    expect(requiresSiteAdmin("document.get", "web")).toBe(false);
  });

  it.each([
    ["connections.invite", "resolver", "site-admin"],
    ["workdown.export", "web", "site-admin"],
    ["workdown.export", "action", "not-established"],
    ["exchange.start", "event", "project-admin"],
    ["exchange.status", "action", "project-admin"],
    ["document.get", "resolver", "not-established"],
  ] as const)("records %s over %s as %s", (method, callPath, role) => {
    expect(verifiedRole(method, callPath)).toBe(role);
  });

  it("separates read-only Commands from state changes", () => {
    expect(isReadOnly("webhooks.get")).toBe(true);
    expect(isReadOnly("webhooks.set")).toBe(false);
    expect(isReadOnly(undefined)).toBe(false);
  });
});
