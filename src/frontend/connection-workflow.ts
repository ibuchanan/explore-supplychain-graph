import type { Commands } from "../rpc/generated/contract";

export type Connection = Commands["connections.import"]["result"];
type Page = Commands["connections.list"]["result"];
type Site = Commands["connections.invite"]["params"]["destination"];
type Invitation = Commands["connections.invite"]["result"];
export type Result<T> = { ok: true; result: T } | { ok: false; code: number };
export type PeerCommands = Pick<
  Commands,
  | "connections.list"
  | "connections.invite"
  | "connections.import"
  | "connections.accept"
  | "connections.revoke"
  | "webhooks.get"
  | "webhooks.set"
> & {
  "connections.overview": {
    params: Record<string, never>;
    result: { site: Result<Site>; page: Result<Page> };
  };
};

export type PeerCall = <M extends keyof PeerCommands>(
  method: M,
  params: PeerCommands[M]["params"],
) => Promise<Result<PeerCommands[M]["result"]>>;

const errors: Record<number, string> = {
  [-32001]: "You need current Jira Site Admin permission.",
  [-32602]: "Check the supplied details and try again.",
  [-32016]: "This invitation was rejected. Check the bundle and its expiry.",
  [-32017]: "This invitation was already recorded. Check the Connections list.",
  [-32018]:
    "Acceptance has not been confirmed. Check the local status before retrying.",
  [-32019]:
    "Delivery readiness has not been confirmed. Check the local status before retrying.",
};

type Direction = "send" | "receive";

/** What the admin is doing when no request is in flight. */
type Settled =
  | { kind: "idle" }
  | { kind: "choosing" }
  | { kind: "sending" }
  | { kind: "receiving" }
  | { kind: "sharing" }
  | { kind: "confirming"; connectionId: string };

/**
 * The wizard's one interaction mode. Accepting a row is its own in-flight
 * mode; other requests are busy and resume the settled mode they started from.
 */
type Mode =
  | Settled
  | { kind: "accepting"; connectionId: string }
  | { kind: "busy"; resume: Settled };

const steps = {
  choosing: "choose",
  sending: "send",
  receiving: "receive",
  sharing: "share",
} as const;

type State = {
  site?: Site | undefined;
  page?: Page | undefined;
  listError: string;
  actionError: string;
  mode: Mode;
  cloudId: string;
  environmentId: string;
  invitation?: Invitation | undefined;
  bundle: string;
  rowError: string;
};

const initial: State = {
  listError: "",
  actionError: "",
  mode: { kind: "idle" },
  cloudId: "",
  environmentId: "",
  bundle: "",
  rowError: "",
};

const settledOf = (mode: Mode) =>
  mode.kind === "busy"
    ? mode.resume
    : mode.kind === "accepting"
      ? undefined
      : mode;

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function idError(label: string, value: string) {
  const trimmed = value.trim();
  if (!trimmed || uuid.test(trimmed)) return "";
  const hint = /^https?:\/\//i.test(trimmed) ? " It looks like a URL,." : "";
  return `${label} must be a UUID such as 00000000-0000-4000-8000-000000000000.${hint}`;
}

function eligibility(state: State) {
  const cloudIdError = idError("Jira cloud ID", state.cloudId);
  const environmentIdError = idError(
    "Forge environment ID",
    state.environmentId,
  );
  const { mode, listError } = state;
  const canActOnRow = mode.kind === "idle" && !listError;
  return {
    cloudIdError,
    environmentIdError,
    canAdd: canActOnRow && !!state.page,
    canActOnRow,
    canConfirm: mode.kind === "confirming" && !listError,
    canAuthorize:
      mode.kind === "sending" &&
      !listError &&
      !!state.cloudId.trim() &&
      !!state.environmentId.trim() &&
      !cloudIdError &&
      !environmentIdError,
    canImport: mode.kind === "receiving" && !listError && !!state.bundle.trim(),
  };
}

/** Where a Peer Connection stands from the admin's point of view. */
export type DisplayPhase =
  | "awaitingAcceptance"
  | "acceptanceUnconfirmed"
  | "acceptanceExhausted"
  | "readinessExhausted"
  | "refused"
  | "invitationExpired"
  | "readinessUnconfirmed"
  | "ready"
  | "revoked";

/** The one place the connection summary fields are decoded for display. */
export function displayPhase(connection: Connection): DisplayPhase {
  const {
    state,
    readiness,
    invitationExpired,
    acceptanceProgress,
    handshakeExhausted,
  } = connection;
  if (state === "revoked") return "revoked";
  if (state === "active") {
    if (readiness === "confirmed") return "ready";
    return handshakeExhausted ? "readinessExhausted" : "readinessUnconfirmed";
  }
  if (acceptanceProgress === "refused") return "refused";
  if (handshakeExhausted) return "acceptanceExhausted";
  if (invitationExpired) return "invitationExpired";
  return acceptanceProgress === "unconfirmed"
    ? "acceptanceUnconfirmed"
    : "awaitingAcceptance";
}

type Presentation = {
  label: string;
  appearance: "success" | "neutral" | "warning";
  /** One sentence on who acts next to finish connecting, or "" when nothing is needed. */
  nextStep: string;
  /** The label of the accept action, when this row offers one. */
  accept?: "Accept" | "Retry acceptance" | "Retry readiness";
};

const presentations: Record<
  DisplayPhase,
  (direction: Connection["direction"]) => Presentation
> = {
  awaitingAcceptance: (direction) =>
    direction === "incoming"
      ? {
          label: "Pending",
          appearance: "warning",
          nextStep:
            "Review the Source, then select Accept to finish connecting.",
          accept: "Accept",
        }
      : {
          label: "Pending",
          appearance: "warning",
          nextStep:
            "Waiting for the Destination Site Admin to import and accept the invitation you gave them. Select Refresh to check.",
        },
  acceptanceUnconfirmed: (direction) =>
    direction === "incoming"
      ? {
          label: "Acceptance unconfirmed",
          appearance: "warning",
          nextStep:
            "Select Retry acceptance. If it stays unconfirmed, check Operational logs.",
          accept: "Retry acceptance",
        }
      : {
          label: "Acceptance unconfirmed",
          appearance: "warning",
          nextStep:
            "Waiting for the Destination Site Admin to import and accept the invitation you gave them. Select Refresh to check.",
        },
  refused: () => ({
    label: "Refused",
    appearance: "warning",
    nextStep: "Ask the Source Site Admin for a new invitation.",
  }),
  invitationExpired: (direction) => ({
    label: "Invitation expired",
    appearance: "warning",
    nextStep:
      direction === "incoming"
        ? "The invitation expired. Ask the Source Site Admin for a new invitation."
        : "The invitation expired. Revoke this row and create a new invitation.",
  }),
  readinessUnconfirmed: (direction) =>
    direction === "incoming"
      ? {
          label: "Readiness unconfirmed",
          appearance: "warning",
          nextStep:
            "Select Retry readiness. If it stays unconfirmed, check Operational logs.",
          accept: "Retry readiness",
        }
      : {
          label: "Readiness unconfirmed",
          appearance: "warning",
          nextStep:
            "Select Refresh to check readiness. If it stays unconfirmed, check Operational logs.",
        },
  acceptanceExhausted: () => ({
    label: "Acceptance exhausted",
    appearance: "warning",
    nextStep: "Revoke and request a new invitation.",
  }),
  readinessExhausted: () => ({
    label: "Readiness exhausted",
    appearance: "warning",
    nextStep: "Revoke and request a new invitation.",
  }),
  ready: () => ({ label: "Ready", appearance: "success", nextStep: "" }),
  revoked: () => ({ label: "Revoked", appearance: "neutral", nextStep: "" }),
};

/**
 * The status label, next step, and accept action for a row, all from its
 * display phase. While its acceptance is in flight the row shows only progress.
 */
export function presentConnection(
  connection: Connection,
  accepting: boolean,
): Presentation {
  const phase = displayPhase(connection);
  if (accepting)
    return {
      label:
        phase === "readinessUnconfirmed" || phase === "readinessExhausted"
          ? "Checking readiness"
          : "Accepting",
      appearance: "warning",
      nextStep: "",
    };
  return presentations[phase](connection.direction);
}

export function canAccept(connection: Connection) {
  return !!presentConnection(connection, false).accept;
}

export function nextStep(connection: Connection) {
  return presentConnection(connection, false).nextStep;
}

export function createConnectionWorkflow({ call }: { call: PeerCall }) {
  let state: State = initial;
  // Forge UI Kit cannot write to the clipboard, so the admin copies the
  // invitation by hand from a read-only field. It is exposed only while the
  // share step is open and is cleared with the wizard.
  const view = ({ invitation, ...visible }: State) => {
    const { mode } = visible;
    const settled = settledOf(mode);
    const step =
      settled && settled.kind in steps
        ? steps[settled.kind as keyof typeof steps]
        : undefined;
    return {
      ...visible,
      ...eligibility(visible),
      busy: mode.kind === "busy" || mode.kind === "accepting",
      step,
      acceptingId: mode.kind === "accepting" ? mode.connectionId : undefined,
      confirmId:
        settled?.kind === "confirming" ? settled.connectionId : undefined,
      invitationText:
        step === "share" && invitation ? JSON.stringify(invitation) : "",
    };
  };
  let snapshot = view(state);
  const listeners = new Set<() => void>();
  const update = (patch: Partial<State>) => {
    state = { ...state, ...patch };
    snapshot = view(state);
    for (const listener of listeners) listener();
  };
  /** Changes the settled mode, keeping any request in flight. */
  const settle = (next: Settled) =>
    update({
      mode: state.mode.kind === "busy" ? { kind: "busy", resume: next } : next,
    });
  /** Runs one request, then resumes the settled mode it leaves behind. */
  const run = async (
    action: () => Promise<void>,
    from = settledOf(state.mode),
  ) => {
    if (state.mode.kind === "busy" || !from) return;
    update({ mode: { kind: "busy", resume: from } });
    try {
      await action();
    } finally {
      update({ mode: settledOf(state.mode) ?? from });
    }
  };
  const applyPage = (response: Result<Page>, cursor?: string) => {
    if (!response.ok) {
      update({
        listError:
          errors[response.code] ??
          "Could not load Peer Connections. Try refreshing.",
      });
      return;
    }
    const page = response.result;
    update({
      page:
        cursor && state.page
          ? {
              ...page,
              connections: [...state.page.connections, ...page.connections],
            }
          : page,
    });
  };
  const load = async (cursor?: string) => {
    update({ listError: "" });
    applyPage(await call("connections.list", cursor ? { cursor } : {}), cursor);
  };
  const clearSetup = () =>
    update({
      cloudId: "",
      environmentId: "",
      invitation: undefined,
      bundle: "",
      actionError: "",
    });
  const find = (connectionId: string) =>
    state.page?.connections.find((row) => row.connectionId === connectionId);
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    refresh: () =>
      run(async () => {
        update({ listError: "" });
        const response = await call("connections.overview", {});
        const site = response.ok ? response.result.site : response;
        update({ site: site.ok ? site.result : undefined });
        applyPage(response.ok ? response.result.page : response);
      }),
    loadMore: () =>
      run(async () => {
        if (state.page?.nextCursor) await load(state.page.nextCursor);
      }),
    add() {
      if (snapshot.canAdd) update({ mode: { kind: "choosing" } });
    },
    choose(direction: Direction) {
      if (state.mode.kind === "choosing")
        update({
          mode: { kind: direction === "send" ? "sending" : "receiving" },
        });
    },
    setCloudId(cloudId: string) {
      if (snapshot.step === "send") update({ cloudId });
    },
    setEnvironmentId(environmentId: string) {
      if (snapshot.step === "send") update({ environmentId });
    },
    setBundle(bundle: string) {
      if (snapshot.step === "receive") update({ bundle });
    },
    close() {
      const { kind } = state.mode;
      if (kind in steps) {
        clearSetup();
        update({ mode: { kind: "idle" } });
      }
    },
    authorize() {
      if (!snapshot.canAuthorize) return;
      return run(async () => {
        update({ actionError: "" });
        const response = await call("connections.invite", {
          destination: {
            cloudId: state.cloudId.trim(),
            environmentId: state.environmentId.trim(),
          },
        });
        if (response.ok) {
          update({ invitation: response.result });
          settle({ kind: "sharing" });
        } else
          update({
            actionError:
              response.code === -32015
                ? "The invitation was not created. Workdown could not verify this site's Forge installation or peer endpoint. Check Operational logs before retrying."
                : (errors[response.code] ??
                  "Workdown could not confirm whether the invitation was saved. Check the Connections list for a pending outgoing row before retrying. If a row exists but you did not receive the bundle, revoke that row before creating another."),
          });
        await load();
      });
    },
    importInvitation() {
      if (!snapshot.canImport) return;
      return run(async () => {
        update({ actionError: "" });
        let invitation: Invitation;
        try {
          invitation = JSON.parse(state.bundle);
        } catch {
          update({ actionError: "Paste a valid invitation bundle." });
          return;
        }
        const response = await call("connections.import", { invitation });
        if (response.ok) {
          clearSetup();
          settle({ kind: "idle" });
        } else
          update({
            actionError:
              errors[response.code] ??
              "Could not confirm the import. Check the list before trying again.",
          });
        await load();
      });
    },
    accept(connectionId: string) {
      const row = find(connectionId);
      if (!snapshot.canActOnRow || !row || !canAccept(row)) return;
      return (async () => {
        update({ rowError: "", mode: { kind: "accepting", connectionId } });
        try {
          const response = await call("connections.accept", { connectionId });
          if (!response.ok)
            update({
              rowError:
                errors[response.code] ??
                "Could not confirm acceptance. Check the list before trying again.",
            });
          await load();
        } finally {
          update({ mode: { kind: "idle" } });
        }
      })();
    },
    requestRevoke(connectionId: string) {
      const row = find(connectionId);
      if (snapshot.canActOnRow && row && row.state !== "revoked")
        update({ mode: { kind: "confirming", connectionId } });
    },
    cancelRevoke() {
      if (settledOf(state.mode)?.kind === "confirming")
        settle({ kind: "idle" });
    },
    confirmRevoke() {
      const { mode } = state;
      if (!snapshot.canConfirm || mode.kind !== "confirming") return;
      const { connectionId } = mode;
      return run(
        async () => {
          update({ rowError: "" });
          const response = await call("connections.revoke", { connectionId });
          if (!response.ok)
            update({
              rowError:
                errors[response.code] ??
                "Could not confirm revocation. Check the list before trying again.",
            });
          await load();
        },
        { kind: "idle" },
      );
    },
  };
}
