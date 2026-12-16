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
> & {
  "connections.siteDetails": { params: Record<string, never>; result: Site };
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
type State = {
  site?: Site | undefined;
  page?: Page | undefined;
  listError: string;
  actionError: string;
  copyMessage: string;
  busy: boolean;
  step?: "choose" | Direction | "copy" | undefined;
  cloudId: string;
  environmentId: string;
  invitation?: Invitation | undefined;
  bundle: string;
  rowError: string;
  acceptingId?: string | undefined;
  confirmId?: string | undefined;
};

const initial = {
  listError: "",
  actionError: "",
  copyMessage: "",
  busy: false,
  cloudId: "",
  environmentId: "",
  bundle: "",
  rowError: "",
} satisfies State;

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function idError(label: string, value: string) {
  const trimmed = value.trim();
  if (!trimmed || uuid.test(trimmed)) return "";
  const hint = /^https?:\/\//i.test(trimmed)
    ? " It looks like a URL, so the copy may not have worked."
    : "";
  return `${label} must be a UUID such as 00000000-0000-4000-8000-000000000000.${hint}`;
}

function eligibility(state: State) {
  const cloudIdError = idError("Jira cloud ID", state.cloudId);
  const environmentIdError = idError(
    "Forge environment ID",
    state.environmentId,
  );
  const canMutateRows = !state.busy && !state.step && !state.listError;
  return {
    cloudIdError,
    environmentIdError,
    canAdd: canMutateRows && !state.confirmId && !!state.page,
    canActOnRow: canMutateRows && !state.confirmId,
    canConfirm: canMutateRows && !!state.confirmId,
    canAuthorize:
      !state.busy &&
      !state.listError &&
      state.step === "send" &&
      !!state.cloudId.trim() &&
      !!state.environmentId.trim() &&
      !cloudIdError &&
      !environmentIdError,
    canImport:
      !state.busy &&
      !state.listError &&
      state.step === "receive" &&
      !!state.bundle.trim(),
  };
}

export function canAccept(connection: Connection) {
  return (
    connection.direction === "incoming" &&
    ((connection.state === "pending" && !connection.invitationExpired) ||
      (connection.state === "active" && connection.readiness === "unconfirmed"))
  );
}

/** One sentence on who acts next to finish connecting, or "" when nothing is needed. */
export function nextStep(connection: Connection) {
  const { direction, state, invitationExpired, readiness } = connection;
  if (state === "revoked") return "";
  if (state === "active")
    return readiness === "confirmed"
      ? ""
      : direction === "incoming"
        ? "Select Retry readiness. If it stays unconfirmed, check Operational logs."
        : "Select Refresh to check readiness. If it stays unconfirmed, check Operational logs.";
  if (direction === "outgoing")
    return invitationExpired
      ? "The invitation expired. Revoke this row and create a new invitation."
      : "Waiting for the Destination Site Admin to import and accept the invitation you gave them. Select Refresh to check.";
  return invitationExpired
    ? "The invitation expired. Ask the Source Site Admin for a new invitation."
    : "Review the Source, then select Accept to finish connecting.";
}

export function createConnectionWorkflow({
  call,
  writeClipboard,
}: {
  call: PeerCall;
  /** Resolves `false` when the copy could not be verified. */
  writeClipboard(value: string): Promise<boolean | undefined>;
}) {
  let state: State = initial;
  const view = ({ invitation: _, ...visible }: State) => ({
    ...visible,
    ...eligibility(visible),
  });
  let snapshot = view(state);
  const listeners = new Set<() => void>();
  const update = (patch: Partial<State>) => {
    state = { ...state, ...patch };
    snapshot = view(state);
    for (const listener of listeners) listener();
  };
  const run = async (action: () => Promise<void>) => {
    if (state.busy) return;
    update({ busy: true });
    try {
      await action();
    } finally {
      update({ busy: false });
    }
  };
  const load = async (cursor?: string) => {
    update({ listError: "" });
    const response = await call("connections.list", cursor ? { cursor } : {});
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
  const reset = () =>
    update({
      step: undefined,
      cloudId: "",
      environmentId: "",
      invitation: undefined,
      bundle: "",
      actionError: "",
      copyMessage: "",
    });
  const copy = async (value: string, selectable = false) => {
    try {
      const verified = await writeClipboard(value);
      update({
        copyMessage:
          verified === false
            ? "Copy could not be verified. Select the value in the field and copy it manually."
            : "Copied to clipboard.",
      });
    } catch {
      update({
        copyMessage: selectable
          ? "Could not copy to clipboard. Select the value in the field and copy it manually."
          : "Could not copy to clipboard. Try again.",
      });
    }
  };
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
        await Promise.all([
          load(),
          call("connections.siteDetails", {}).then((response) => {
            update({ site: response.ok ? response.result : undefined });
          }),
        ]);
      }),
    loadMore: () =>
      run(async () => {
        if (state.page?.nextCursor) await load(state.page.nextCursor);
      }),
    add() {
      if (snapshot.canAdd) update({ step: "choose" });
    },
    choose(direction: Direction) {
      if (state.step === "choose") update({ step: direction });
    },
    setCloudId(cloudId: string) {
      if (state.step === "send") update({ cloudId });
    },
    setEnvironmentId(environmentId: string) {
      if (state.step === "send") update({ environmentId });
    },
    setBundle(bundle: string) {
      if (state.step === "receive") update({ bundle });
    },
    close() {
      if (!state.busy) reset();
    },
    copySite(field: keyof Pick<Site, "cloudId" | "environmentId">) {
      const value = state.site?.[field];
      return value ? copy(value, true) : undefined;
    },
    copyInvitation() {
      return state.step === "copy" && state.invitation
        ? copy(JSON.stringify(state.invitation))
        : undefined;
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
        if (response.ok) update({ invitation: response.result, step: "copy" });
        else
          update({
            actionError:
              errors[response.code] ??
              "The invitation may not have been created. Check the Connections list for a pending outgoing row. If there is none, try again.",
          });
        await load();
      });
    },
    importInvitation() {
      if (!snapshot.canImport) return;
      return run(async () => {
        const { bundle } = state;
        update({ actionError: "", bundle: "" });
        let invitation: Invitation;
        try {
          invitation = JSON.parse(bundle);
        } catch {
          update({ actionError: "Paste a valid invitation bundle." });
          return;
        }
        const response = await call("connections.import", { invitation });
        if (response.ok) reset();
        else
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
      return run(async () => {
        update({ rowError: "", acceptingId: connectionId });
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
          update({ acceptingId: undefined });
        }
      });
    },
    requestRevoke(connectionId: string) {
      const row = find(connectionId);
      if (snapshot.canActOnRow && row && row.state !== "revoked")
        update({ confirmId: connectionId });
    },
    cancelRevoke() {
      update({ confirmId: undefined });
    },
    confirmRevoke() {
      const connectionId = state.confirmId;
      if (!snapshot.canConfirm || !connectionId) return;
      return run(async () => {
        update({ confirmId: undefined, rowError: "" });
        const response = await call("connections.revoke", { connectionId });
        if (!response.ok)
          update({
            rowError:
              errors[response.code] ??
              "Could not confirm revocation. Check the list before trying again.",
          });
        await load();
      });
    },
  };
}
