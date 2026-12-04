import { expect, it } from "vitest";
import { checkImports } from "../../scripts/check-frontend-imports.mjs";

it.each([
  [
    "frontend/connection-wizard.tsx",
    'import type { Commands } from "../rpc/generated/contract";',
  ],
  ["frontend/connection-wizard.tsx", 'import { Button } from "@forge/react";'],
  ["frontend/bridge.ts", 'export { invoke } from "@forge/bridge";'],
  ["index.ts", 'import api from "@forge/api";'],
])("permits %s: %s", (file, source) => {
  expect(checkImports(file, source)).toEqual([]);
});

it.each([
  [
    "frontend/connection-wizard.tsx",
    'import { Commands } from "../rpc/generated/contract";',
  ],
  ["frontend/connection-wizard.tsx", 'import api from "@forge/api";'],
  ["frontend/connection-wizard.tsx", 'import { invoke } from "@forge/bridge";'],
  ["frontend/connection-workflow.ts", 'import { callPeer } from "./bridge";'],
  ["frontend/connection-workflow.ts", 'import { useState } from "react";'],
  ["frontend/connection-wizard.tsx", 'export * from "../rpc";'],
  ["frontend/connection-wizard.tsx", 'void import("../exchange.js");'],
  ["frontend/connection-wizard.tsx", "void import(location.hash);"],
  ["index.ts", 'import "./frontend/index";'],
  [
    "index.ts",
    'import type { Connection } from "./frontend/connection-workflow";',
  ],
  ["index.ts", 'require("@forge/bridge");'],
])("rejects %s: %s", (file, source) => {
  expect(checkImports(file, source)).toHaveLength(1);
});
