import { createHash } from "node:crypto";
import { kvs } from "@forge/kvs";

export type Stored = {
  version: string;
  publication?: string;
  revision?: string;
  payload: unknown;
};
export const entityName = "exchange-document";
export const baseKey = (key: string) =>
  createHash("sha256").update(key).digest("hex");
export const entity = () => kvs.entity<Stored>(entityName);
