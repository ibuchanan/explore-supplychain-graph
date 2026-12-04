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
  direction?: Direction | undefined;
  cloudId: string;
  environmentId: string;
  invitation?: Invitation | undefined;
  bundle: string;
  rowError: string;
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

function eligibility(state: State) {
  const canMutateRows = !state.busy && !state.step && !state.listError;
  return {
    canAdd: canMutateRows && !state.confirmId && !!state.page,
    canActOnRow: canMutateRows && !state.confirmId,
    canConfirm: canMutateRows && !!state.confirmId,
    canAuthorize:
      !state.busy &&
      !state.listError &&
      state.step === "send" &&
      !!state.cloudId.trim() &&
      !!state.environmentId.trim(),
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

export function createConnectionWorkflow({
  call,
  writeClipboard,
}: {
  call: PeerCall;
  writeClipboard(value: string): Promise<void>;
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
      direction: undefined,
      cloudId: "",
      environmentId: "",
      invitation: undefined,
      bundle: "",
      actionError: "",
      copyMessage: "",
    });
  const copy = async (value: string) => {
    try {
      await writeClipboard(value);
      update({ copyMessage: "Copied to clipboard." });
    } catch {
      update({ copyMessage: "Could not copy to clipboard. Try again." });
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
      if (state.step === "choose") update({ direction });
    },
    next() {
      if (state.step === "choose" && state.direction)
        update({ step: state.direction });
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
      return value ? copy(value) : undefined;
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
              "Could not confirm the invitation. Check the list before trying again.",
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
        update({ rowError: "" });
        const response = await call("connections.accept", { connectionId });
        if (!response.ok)
          update({
            rowError:
              errors[response.code] ??
              "Could not confirm acceptance. Check the list before trying again.",
          });
        await load();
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
