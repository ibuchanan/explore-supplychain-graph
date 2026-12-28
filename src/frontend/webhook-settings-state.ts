import type { PeerCommands, Result } from "./connection-workflow";

export type WebhookStatus = Result<PeerCommands["webhooks.get"]["result"]>;
type SaveMode = "configure" | "replace" | "remove";

/** Everything the Automation webhook settings show for one Connection. */
export type WebhookView =
  | { phase: "loading" }
  | { phase: "failed"; code: number }
  | { phase: "viewing"; configured: boolean }
  // Only a configured webhook can be replaced or removed.
  | { phase: "editing"; mode: "replace" | "remove" }
  | { phase: "saving"; mode: SaveMode };

type WebhookAction =
  | { type: "reload" }
  | { type: "loaded"; status: WebhookStatus }
  | { type: "edit"; mode: "replace" | "remove" }
  | { type: "cancel" }
  | { type: "save" }
  | { type: "saved"; status: WebhookStatus };

/** The Destination rejected the pasted URL or secret, so the form stays open. */
export const rejectedInput = (status: WebhookStatus) =>
  !status.ok && status.code === -32602;

const latest = (status: WebhookStatus): WebhookView =>
  status.ok
    ? { phase: "viewing", configured: status.result.configured }
    : { phase: "failed", code: status.code };

function saveMode(view: WebhookView): SaveMode | undefined {
  if (view.phase === "editing") return view.mode;
  if (view.phase === "viewing" && !view.configured) return "configure";
  return undefined;
}

function edit(view: WebhookView, mode: "replace" | "remove"): WebhookView {
  return view.phase === "viewing" && view.configured
    ? { phase: "editing", mode }
    : view;
}

function save(view: WebhookView): WebhookView {
  const mode = saveMode(view);
  return mode ? { phase: "saving", mode } : view;
}

function saved(view: WebhookView, status: WebhookStatus): WebhookView {
  if (view.phase !== "saving") return view;
  if (view.mode === "remove" || !rejectedInput(status)) return latest(status);
  return view.mode === "replace"
    ? { phase: "editing", mode: "replace" }
    : { phase: "viewing", configured: false };
}

export function webhookViewReducer(
  view: WebhookView,
  action: WebhookAction,
): WebhookView {
  switch (action.type) {
    case "reload":
      return { phase: "loading" };
    case "loaded":
      return view.phase === "loading" ? latest(action.status) : view;
    case "edit":
      return edit(view, action.mode);
    case "cancel":
      return view.phase === "editing"
        ? { phase: "viewing", configured: true }
        : view;
    case "save":
      return save(view);
    case "saved":
      return saved(view, action.status);
  }
}
