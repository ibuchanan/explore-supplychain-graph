import { expect, it } from "vitest";
import {
  createBoundary,
  forgeApi,
  forgeEvents,
  forgeKvs,
  forgeTeamworkGraph,
} from "./forge-boundary";

// The scout tests prove an action is read-only by asserting `write` and
// `remote` stay uncalled. That proof holds only if every mutating or
// egress method actually reaches one of those two spies.

const callEach = (calls: (() => unknown)[]) => {
  for (const call of calls) void call();
};

it("routes every storage and queue mutation to write", () => {
  const boundary = createBoundary();
  const { kvs } = forgeKvs(boundary);
  const mutations = [
    () => kvs.set("key", "value"),
    () => kvs.delete("key"),
    () => kvs.transact(),
    () => kvs.query(),
    () => kvs.setSecret("key", "value"),
    () => kvs.deleteSecret("key"),
    () => new (forgeEvents(boundary).Queue)().push({}),
  ];
  callEach(mutations);
  expect(boundary.write).toHaveBeenCalledTimes(mutations.length);
  expect(boundary.remote).not.toHaveBeenCalled();
});

it("routes every app-identity and network call to remote", () => {
  const boundary = createBoundary();
  const api = forgeApi(boundary).default;
  const egress = [
    () => api.asApp(),
    () => api.fetch("https://example.invalid"),
    () => forgeKvs(boundary).kvs.getSecret("key"),
    () => forgeTeamworkGraph(boundary).default.ingest(),
  ];
  callEach(egress);
  expect(boundary.remote).toHaveBeenCalledTimes(egress.length);
  expect(boundary.write).not.toHaveBeenCalled();
});

it("routes user-scoped Jira reads and entity access to their own spies", () => {
  const boundary = createBoundary();
  void forgeApi(boundary).default.asUser().requestJira("/rest/api/3/myself");
  void forgeKvs(boundary).kvs.entity("exchange-document");
  void forgeKvs(boundary).kvs.get("key");
  expect(boundary.read).toHaveBeenCalledOnce();
  expect(boundary.entity).toHaveBeenCalledOnce();
  expect(boundary.get).toHaveBeenCalledOnce();
  expect(boundary.write).not.toHaveBeenCalled();
  expect(boundary.remote).not.toHaveBeenCalled();
});
