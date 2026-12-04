import { err } from "@forge-ahead/errors";
import { createDispatcher } from "@forge-ahead/rpc";
import { describe, expect, it } from "vitest";
import { commandErrors } from "../../src/errors/command-errors";

describe("application error catalog", () => {
  it.each([
    ["profile-mismatch", -32002, "Profile mismatch"],
    ["field-unresolved", -32003, "Field unresolved"],
    ["field-unreadable", -32004, "Field unreadable"],
  ] as const)(
    "maps %s to its public JSON-RPC error",
    async (name, code, message) => {
      const dispatch = createDispatcher<undefined>({
        handlers: { "workdown.export": async () => err(name) },
        errorCatalog: commandErrors,
        inputValidators: { "workdown.export": () => true },
        outputValidators: { "workdown.export": () => true },
      });

      await expect(
        dispatch(
          {
            jsonrpc: "2.0",
            id: 1,
            method: "workdown.export",
            params: { profile: "jira-epic", issue: "DEMO-1" },
          },
          undefined,
        ),
      ).resolves.toEqual({
        jsonrpc: "2.0",
        id: 1,
        error: { code, message },
      });
    },
  );
});
