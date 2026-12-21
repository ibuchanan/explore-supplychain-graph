import { err, ok } from "@forge-ahead/errors";
import type { CommandContext } from "../adapters/jira/jira";
import documents from "../generated/docs.json";
import type { HandlerMap } from "./generated/contract";

const bundledDocs = new Map(Object.entries(documents));

export const readDocs: HandlerMap<CommandContext, string>["docs.read"] =
  async ({ path }) => {
    const text = bundledDocs.get(path);
    return text === undefined ? err("docs-not-found") : ok(text);
  };
