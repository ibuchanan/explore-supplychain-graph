import type { Commands } from "../rpc/generated/contract";
import type { Result } from "./connection-workflow";

export type BugSharingSettingsResult = Commands["bugSharing.get"]["result"];
type LoadResponse = Result<BugSharingSettingsResult> | undefined;
type SaveResponse = Result<Commands["bugSharing.set"]["result"]> | undefined;

type ReadyView = {
  kind: "ready";
  settings: BugSharingSettingsResult;
  selected: string | null;
  save: "idle" | "saving" | "saved" | "failed";
};

export type BugSharingView =
  { kind: "loading" | "denied" | "error" } | ReadyView;

type Action =
  | { type: "retry" }
  | { type: "loaded"; response: LoadResponse }
  | { type: "selected"; connectionId: string | null }
  | { type: "save" }
  | { type: "saved"; response: SaveResponse };

export const canSaveBugSharing = (view: ReadyView) =>
  view.save !== "saving" && view.selected !== view.settings.connectionId;

function loaded(response: LoadResponse): BugSharingView {
  if (!response?.ok)
    return { kind: response?.code === -32001 ? "denied" : "error" };
  const settings = response.result;
  return {
    kind: "ready",
    settings,
    selected: settings.connectionId,
    save: "idle",
  };
}

function saved(view: ReadyView, response: SaveResponse): BugSharingView {
  if (!response?.ok)
    return response?.code === -32001
      ? { kind: "denied" }
      : { ...view, save: "failed" };
  const { connectionId } = response.result;
  return {
    ...view,
    settings: { ...view.settings, connectionId },
    selected: connectionId,
    save: "saved",
  };
}

export function bugSharingViewReducer(
  view: BugSharingView,
  action: Action,
): BugSharingView {
  switch (action.type) {
    case "retry":
      return view.kind === "error" ? { kind: "loading" } : view;
    case "loaded":
      return view.kind === "loading" ? loaded(action.response) : view;
    case "selected":
      return view.kind === "ready" && view.save !== "saving"
        ? { ...view, selected: action.connectionId, save: "idle" }
        : view;
    case "save":
      return view.kind === "ready" && canSaveBugSharing(view)
        ? { ...view, save: "saving" }
        : view;
    case "saved":
      return view.kind === "ready" && view.save === "saving"
        ? saved(view, action.response)
        : view;
  }
}
