# ADR 0004: Outgoing Peer Connection limit

Status: Decided and implemented (ticket 31).

<!-- cspell:words workdown -->

## Context

The `@forge-ahead/rpc` generator profile requires every array in a Command
contract to declare `maxItems`. `bugSharing.get` returns every active outgoing
Peer Connection as a Connector choice, and nothing bounded that count. A bound
on the result alone would turn a site with too many Connections into an
internal error on the Bug-sharing settings page. So the bound must be a domain
rule, enforced where Connections are created.

Each Peer Connection needs both sites' Site Admins to authorize it, and each one
is a separate trust relationship to review and revoke. Realistic counts are
small.

## Decision

A site holds at most **10 outgoing Peer Connections** that are active or can
still become active. The count includes:

- outgoing Connections in the `active` state, whatever their readiness
- outgoing `pending` invitations whose 24-hour expiry has not passed

It excludes incoming Connections, revoked Connections, and expired pending
invitations, because an expired invitation can no longer be accepted.

- `connections.invite` refuses an eleventh with `invalid-params` (-32602), the
  same error as a same-site Destination. It records the setup log entry
  `invite / refused / connection-limit` and stores nothing.
- The connection wizard states the limit on the invitation step.
- The `BugSharingSettings.connections` result declares `maxItems: 10`.

The check is best effort. Concurrent invitations can each pass it before either
is stored, so a site can briefly exceed the limit. As a defense in depth,
`bugSharing.get` offers the first 10 Connectors in storage order. It logs the
Forge warning `workdown.bug-sharing` with reason `connection-limit` when it
drops any. Serializing invitations through a storage lock was rejected: it
costs extra writes and a recovery path for stranded claims, to guard a rare
Site Admin action.

## Consequences

- To add an eleventh Destination, a Source Site Admin revokes a Connection or
  lets a pending invitation expire.
- The limit lives in `outgoingConnectionLimit`
  ([`src/peer-connection/connection-storage.ts`](../../src/peer-connection/connection-storage.ts)),
  in the OpenRPC `maxItems`, and in the wizard copy. Change all three together.
- Raising the limit is a contract change for `bugSharing.get`.
