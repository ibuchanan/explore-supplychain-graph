# Peer Connection and authenticated delivery

<!-- cspell:words Workdown -->

[`src/peer-connection/`](../src/peer-connection/) implements Connection
Commands, persistence, cursors, and wire helpers. [`src/peer-handshake.ts`](../src/peer-handshake.ts)
routes inbound peer requests to the handshake, revocation, and
[delivery](../src/exchange/peer-delivery.ts) modules. [ADR 0003](adr/0003-directional-peer-connection-security.md)
is the authority for trust and audit. Each side administers its own lifecycle;
reverse sharing requires a distinct Connection.

## Outgoing Connection limit

A site holds at most 10 outgoing Peer Connections that are active or can still
become active: `active` ones, and `pending` ones whose invitation has not
expired. Incoming, revoked, and expired Connections do not count.
`connections.invite` refuses an eleventh with `invalid-params` and the setup
reason `connection-limit`, and stores nothing. Concurrent invitations can pass
the check together, so `bugSharing.get` also offers at most 10 Connectors and
logs a `workdown.bug-sharing` warning when it drops any. To invite another
Destination, revoke a Connection or let a pending invitation expire.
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
a second ingestion. The Source stops sending after 24 hours; receipt retention
covers that window plus ten minutes. An authenticated definitive refusal stops
retrying; an unverifiable response does not imply refusal or acceptance.

A real Peer Connection uses the existing Destination connector, but its TWG
external ID is `workdown:v1:` followed by the lowercase SHA-256 digest of the
UTF-8 JSON array `[connection, document]`. Use the same mapping for withdrawal;
revoking one Connection must not remove another Connection's copy. The public
document identity and the development-loopback external ID remain unchanged.

## Delivery requires a ready Connection

There is no installation-level switch. Real delivery needs an active,
readiness-confirmed Peer Connection with the expected direction and credential
generation, which two Site Admins created and approved. Without one there is no
delivery and no fallback to Development loopback. The Workdown graph connector
callback is accepted in any environment.

Local tests use synthetic peer identities, Forge adapters, and TWG responses.
They do not establish installed transaction, queue, endpoint binding, or TWG
behavior. Actual remote transfer needs separate approval and a targeted
verification of both installation bindings and the scoped TWG acknowledgment.

## Revocation notification window

The revoking side notifies its peer for ten minutes after local revocation,
the same period it retains the revocation credential. Only a verified reply
read before the window closes settles the notification as `acknowledged`; the
window counts as closed at exactly ten minutes. A reply read later, from the
first send or a queued retry, never settles it. The notification then reads
`failed` everywhere, including the revoke Command's own result, and the next
queued retry stores `failed` without sending again. Verified peer evidence
after the window is not stronger than the timeout: the credential that could
verify it is gone, and an Admin who has seen `failed` must not see it change.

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

The budget is one send plus three retries. `settleNotification` applies the window rule above: evidence read at or after
ten minutes never settles it as `acknowledged`, while `failed` always can.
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
