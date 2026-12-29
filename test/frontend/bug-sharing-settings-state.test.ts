import { expect, it } from "vitest";
import {
  type BugSharingView,
  bugSharingViewReducer as reduce,
} from "../../src/frontend/bug-sharing-settings-state";

const loading: BugSharingView = { kind: "loading" };
const connectionId = "connector-a";
const settings = {
  projectId: "10001",
  connectionId: null,
  connections: [{ connectionId, destinationCloudId: "destination" }],
};

it("selects the saved Connector when settings load", () => {
  const savedSettings = { ...settings, connectionId };
  expect(
    reduce(loading, {
      type: "loaded",
      response: { ok: true, result: savedSettings },
    }),
  ).toEqual({
    kind: "ready",
    settings: savedSettings,
    selected: connectionId,
    save: "idle",
  });
});

it("distinguishes a denied load from a load that can be retried", () => {
  const denied = reduce(loading, {
    type: "loaded",
    response: { ok: false, code: -32001 },
  });
  expect(denied).toEqual({ kind: "denied" });
  expect(reduce(denied, { type: "retry" })).toBe(denied);

  const error = reduce(loading, {
    type: "loaded",
    response: { ok: false, code: -32603 },
  });
  expect(error).toEqual({ kind: "error" });
  expect(reduce(error, { type: "retry" })).toEqual(loading);
});

const ready = () =>
  reduce(loading, { type: "loaded", response: { ok: true, result: settings } });

const saving = () =>
  reduce(reduce(ready(), { type: "selected", connectionId }), { type: "save" });

it("starts one save only when the selected Connector has changed", () => {
  const unchanged = ready();
  expect(reduce(unchanged, { type: "save" })).toBe(unchanged);
  expect(reduce(loading, { type: "save" })).toBe(loading);

  const pending = saving();
  expect(pending).toMatchObject({
    kind: "ready",
    settings,
    selected: connectionId,
    save: "saving",
  });
  expect(reduce(pending, { type: "save" })).toBe(pending);
  expect(reduce(pending, { type: "selected", connectionId: null })).toBe(
    pending,
  );
});

it("uses the saved Connector from the response and clears confirmation on selection", () => {
  const saved = reduce(saving(), {
    type: "saved",
    response: {
      ok: true,
      result: { projectId: settings.projectId, connectionId },
    },
  });
  expect(saved).toEqual({
    kind: "ready",
    settings: { ...settings, connectionId },
    selected: connectionId,
    save: "saved",
  });
  expect(reduce(saved, { type: "save" })).toBe(saved);
  expect(reduce(saved, { type: "selected", connectionId: null })).toMatchObject(
    {
      settings: { connectionId },
      selected: null,
      save: "idle",
    },
  );
});

it("keeps the unsaved selection after a failed save and clears the error on selection", () => {
  const failed = reduce(saving(), {
    type: "saved",
    response: { ok: false, code: -32603 },
  });
  expect(failed).toEqual({
    kind: "ready",
    settings,
    selected: connectionId,
    save: "failed",
  });
  expect(reduce(failed, { type: "save" })).toEqual(saving());
  expect(reduce(failed, { type: "selected", connectionId: null })).toEqual(
    ready(),
  );
});

it("discards editable settings when the save is denied", () => {
  const denied = reduce(saving(), {
    type: "saved",
    response: { ok: false, code: -32001 },
  });
  expect(denied).toEqual({ kind: "denied" });
  expect(reduce(denied, { type: "save" })).toBe(denied);
});
