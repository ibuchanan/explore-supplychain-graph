# Peer Connection and authenticated delivery

<!-- cspell:words Workdown -->

[`src/peer-connection/`](../src/peer-connection/) implements Connection
Commands, persistence, cursors, and wire helpers. [`src/peer-handshake.ts`](../src/peer-handshake.ts)
routes inbound peer requests to the handshake, revocation, and
[delivery](../src/exchange/peer-delivery.ts) modules. [ADR 0003](adr/0003-directional-peer-connection-security.md)
is the authority for trust and audit. Each side administers its own lifecycle;
reverse sharing requires a distinct Connection.

Operator-visible behavior is in the reference documentation:
[Peer Connections](../docs/reference/peer-connections.md) for statuses,
`connections.list` fields, invitations, and revocation;
[Limits](../docs/reference/limits.md#peer-connections) for the outgoing
Connection limit and handshake and revocation windows; and
[Publication and Automation](../docs/reference/publication-and-automation.md#teamwork-graph-projection)
for the scoped graph object ID. This file keeps the implementation obligations.

## Outgoing Connection limit

`connections.invite` stores nothing when it refuses an invitation over the
limit. Concurrent invitations can pass the check together, so
`bugSharing.get` also caps the Connectors it offers.
[ADR 0004](adr/0004-outgoing-peer-connection-limit.md) records why.

## Delivery

A real Exchange sends initial and updated Workdown from the Source to a ready
Destination using the pinned Forge peer trigger and the operational credential
for that Peer Connection. The public Command shapes are unchanged. Destination
readers use local Jira authentication and never contact the Source. A local
revocation blocks reads immediately; removal from app storage and TWG is
separate [withdrawal](exchange.md#withdrawal).

## Retention and Publication

The signed acceptance response acknowledges the retained sequence, not a
Publication. The Destination atomically fences retention against its lifecycle
revision and commits the operation receipt with the retained record. It queues
TWG ingestion separately. As with other retry stages, a failure between storage
commit and enqueue can strand pending work. Exact operation retries use the
same ID and bytes and a new nonce; they neither retain a second copy nor enqueue
a second ingestion. An authenticated definitive refusal stops retrying; an
unverifiable response does not imply refusal or acceptance.

Use the same scoped TWG external ID mapping for ingestion and withdrawal, so
revoking one Connection never removes another Connection's copy. The public
document identity and the development-loopback external ID remain unchanged.

## Delivery requires a ready Connection

Real delivery needs an active, readiness-confirmed Peer Connection with the
expected direction and credential generation. The Workdown graph connector
callback is accepted in any environment.

Local tests use synthetic peer identities, Forge adapters, and TWG responses.
They do not establish installed transaction, queue, endpoint binding, or TWG
behavior. Actual remote transfer needs separate approval and a targeted
verification of both installation bindings and the scoped TWG acknowledgment.

## Revocation notification window

Only a verified reply read before the ten-minute window closes settles the
notification as `acknowledged`; the window counts as closed at exactly ten
minutes. A reply read later, from the first send or a queued retry, never
settles it, and the next queued retry stores `failed` without sending again.
Verified peer evidence after the window is not stronger than the timeout: the
credential that could verify it is gone, and an Admin who has seen `failed`
must not see it change.

## Lifecycle phase

Every reader asks one pure function,
`connectionPhase(lifecycle, now)` in
`src/peer-connection/connection-phase.ts`, what phase a stored Connection is
in. The Command summary and inspection read through it. It covers both
directions:

- `invited` and `invitation-expired`. The invitation expires at exactly
  `invitationExpiresAt`.
- `refused`.
- `acceptance-sending`: an attempt is recorded and can still be confirmed
  inside its send window and three-send budget.
- `acceptance-unconfirmed`: the window, the budget, or the invitation ran out.
- `readiness-unconfirmed` and `ready`.
- `revoked`, with the notification after the window rule above, and Destination
  withdrawal `in-progress`, `settled`, `unknown` (revoked before withdrawal was
  tracked), or `not-applicable` (Source).

A stored combination that no writer produces maps to `inconsistent` with a
fixed reason. Readers log it and fall back to the facts it carries, so stored
data and the contract are unchanged.

### Handshake transitions

The handshake changes a Connection only through the named, pure transitions in
`src/peer-connection/handshake-transitions.ts`. Each transition checks its
direction and the phase it starts from, and rejects any other phase. It never
writes to storage. The handshake sends and writes:

| Side        | Transition            | Starts from                                     |
| ----------- | --------------------- | ----------------------------------------------- |
| Destination | `recordAcceptAttempt` | `invited`, `acceptance-sending`                 |
| Destination | `accept`, `refuse`    | `acceptance-sending`, `acceptance-unconfirmed`  |
| Destination | `recordReadyAttempt`  | `readiness-unconfirmed`                         |
| Destination | `ready`               | `readiness-unconfirmed`                         |
| Source      | `commitAcceptance`    | `invited`                                       |
| Source      | `commitReadiness`     | `readiness-unconfirmed`                         |

`refused` is reachable only through `refuse`. The stored flag is unchanged, so
older records still read as refused. A reply to the last allowed send arrives
after the budget closes, so `accept` and `refuse` also start from
`acceptance-unconfirmed`. Two `inconsistent` shapes that the handshake already
tolerated are still allowed:

- An active record without readiness, for both readiness transitions.
- An accept attempt without acceptance progress, for `recordAcceptAttempt`.

The send window and budget checks stay with the sender.

### Revocation and withdrawal transitions

Revocation, the peer notification, and Destination withdrawal change a
Connection only through the pure transitions in
`src/peer-connection/revocation-transitions.ts`, built the same way:

| Side        | Transition               | Starts from                              |
| ----------- | ------------------------ | ---------------------------------------- |
| Either      | `revoke`                 | any unrevoked phase, even inconsistent   |
| Either      | `recordNotificationSend` | `revoked`, pending, in window and budget |
| Either      | `settleNotification`     | `revoked`, pending or first peer receipt |
| Destination | `advanceWithdrawal`      | `revoked`, withdrawal `in-progress`      |

The budget is one send plus three retries. `settleNotification` applies the
window rule above: evidence read at or after ten minutes never settles it as
`acknowledged`, while `failed` always can.
`advanceWithdrawal` is given the checkpoints its worker started from, and
refuses if another worker has advanced them since. Otherwise it keeps any
notification change made meanwhile. Each stage's outcome comes from
`withdrawalStageOutcome` in `src/exchange/withdrawal-stage.ts`, which uses the
shared retry stage transitions for failures and never yields `running`. A
revoked Destination stored without a notification (`notification-missing`)
still withdraws.

## Reuse question

A signing, claim, or receipt helper is not a reusable trust policy by itself.
Keep the current protocol local unless a second caller needs the same trust
and versioning model. Any proposed primitive needs independent tests for
installation/endpoint binding, replay rejection, credential separation,
revocation races, and receipt semantics. A Forge-specific transport or
storage adapter could be evaluated separately from lifecycle authority.
