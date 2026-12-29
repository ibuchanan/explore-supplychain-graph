# Peer Connections

<!-- cspell:words Workdown -->

A Peer Connection is a one-way trust relationship from a **Source** site to a
**Destination** site. Two Site Admins create it together. It lets Source
Project Admins share Workdown to that Destination without approving each
Exchange on the Destination. To share in the other direction, create a second
Peer Connection; an incoming Connection never grants outbound authority.

Each site administers its own side and sees only its own row. Setup steps are in
[Set up a Workdown connection](../how-to/set-up-a-workdown-connection.md).
[ADR 0003](../../specs/adr/0003-directional-peer-connection-security.md)
records the trust design.

## Status in Workdown admin

**Workdown admin → Connectors → Peer Connections** shows one row per local
Connection. **Send** rows are outgoing and **Receive** rows are incoming.

If Jira temporarily cannot verify your account, Workdown admin asks you to
try again later. If Jira refuses to verify you as the signed-in user, or you
lack Site Admin permission, the request is refused.

| Status                                                       | Meaning                                                                                                          | Next step                                                                                                            |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| **Pending**, Receive                                         | Imported, not yet accepted.                                                                                      | Review the Source, then select **Accept**.                                                                           |
| **Pending**, Send                                            | Invitation created, not yet accepted.                                                                            | Wait for the Destination Site Admin; select **Refresh** to check.                                                    |
| **Acceptance unconfirmed**, Receive                          | This site sent its acceptance but has not verified the Source's reply. The Source may already have committed it. | Select **Retry acceptance**. If it stays unconfirmed, check Operational logs.                                        |
| **Refused**, Receive                                         | The Source refused acceptance. Refused still shows after the invitation expires.                                 | Ask the Source Site Admin for a new invitation.                                                                      |
| **Invitation expired**                                       | The invitation passed its expiry before acceptance.                                                              | Receive: ask the Source for a new invitation. Send: revoke this row and create a new invitation.                     |
| **Readiness unconfirmed**                                    | Locally active, but readiness for the current credential has not been confirmed. Not a working Connection.       | Receive: select **Retry readiness**. Send: select **Refresh**. Check the other site's row before repeating anything. |
| **Acceptance exhausted** or **Readiness exhausted**, Receive | This site cannot send the unconfirmed step again.                                                                | Select **Revoke** and request a new invitation from the Source Site Admin.                                           |
| **Accepting** or **Checking readiness**                      | A request from this page is in progress.                                                                         | Wait for it to finish.                                                                                               |
| **Ready**                                                    | Both sides confirmed readiness. Delivery can use this Connection.                                                | None.                                                                                                                |
| **Revoked**                                                  | Revoked locally or by the peer. Terminal.                                                                        | Create a new invitation to share again.                                                                              |

Only a **Ready** Connection delivers Workdown. There is no installation-level
switch and no fallback to Development loopback when no ready Connection exists.

## Fields returned by `connections.list`

Scout's **List Peer Connections** and `connections.list` return the same
secret-free summary. They never return invitation bundles, credentials, or
endpoints, and they do not contact the other site.

| Field                    | Values and meaning                                                                                                                                                                                                                                                            |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `connectionId`           | The Connection UUID. Both sites use the same ID for the same Connection, so admins can compare rows.                                                                                                                                                                          |
| `direction`              | `outgoing` (this site is the Source) or `incoming` (this site is the Destination).                                                                                                                                                                                            |
| `state`                  | `pending`, `active`, or `revoked`. An expired invitation stays `pending` with `invitationExpired: true`.                                                                                                                                                                      |
| `phase`                  | Where the handshake stands here: `invited`, `invitation-expired`, `refused`, `acceptance-pending`, `acceptance-exhausted`, `readiness-pending`, `readiness-exhausted`, `ready`, or `revoked`. An `-exhausted` step cannot be sent again; revoke and request a new invitation. |
| `peer`                   | The other site's `cloudId` and `environmentId`, plus `installationId` once established. On an incoming row these come from the invitation and are not independently attested.                                                                                                 |
| `invitationExpiresAt`    | Absolute invitation expiry, 24 hours after creation.                                                                                                                                                                                                                          |
| `invitationExpired`      | Pending rows only; `true` at or after `invitationExpiresAt`.                                                                                                                                                                                                                  |
| `credentialGeneration`   | Present after acceptance. A counter, not a credential.                                                                                                                                                                                                                        |
| `acceptanceProgress`     | Pending incoming rows only: `unconfirmed` if acceptance was sent but not verified. Omitted otherwise.                                                                                                                                                                         |
| `readiness`              | Active rows only: `confirmed` or `unconfirmed`. Acceptance alone never authorizes delivery.                                                                                                                                                                                   |
| `revocationNotification` | Revoked rows only; see [below](#revocation).                                                                                                                                                                                                                                  |
| `withdrawal`             | Revoked incoming rows only; see [Withdrawal](exchange-lifecycle.md#withdrawal).                                                                                                                                                                                               |

Rows are ordered by ascending Connection ID. The Development loopback is never
listed. Status is this site's local record, not proof of the other site's
state.

**Open question:** How should the Source surface that readiness was never
confirmed by the Destination? The Source can show **Ready** after committing
readiness even if the Destination could not verify the reply and shows
**Readiness exhausted**. This change only reports what the Destination knows.

## Invitations

- **Create invitation** runs on the Source. It refuses a Destination with the
  same cloud ID and refuses when the Source is at the
  [outgoing limit](limits.md#peer-connections). The bundle is shown once and is
  never returned again. Repeating creation makes a new invitation, not a
  resend.
- **Import** runs on the Destination. The invitation must name this exact site
  and environment, come from the same app and protocol version, and not be
  expired. Import does not contact the Source. Importing the same invitation
  again fails with `already-recorded`.
- **Accept** runs on the Destination and completes the handshake with the
  Source. Once acceptance and readiness are confirmed, further accepts are
  refused. Accepting never creates a reverse Connection.

The invitation bundle carries a bootstrap secret. Exchange it only through an
approved private channel, never in Chat, Jira, or logs.

## Revocation

Either Site Admin can revoke their own row, including a pending, expired, or
unconfirmed one, without the other admin's approval. Revocation takes effect
locally at once: the Destination stops serving reads and accepting new
deliveries before any cleanup runs. Revoking an already revoked Connection
returns its current summary without restarting anything.

The revoking site then notifies its peer for
[10 minutes](limits.md#peer-connections). `revocationNotification` reports:

| Value            | Meaning                                                                                                                                                         |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pending`        | Notification work is outstanding.                                                                                                                               |
| `acknowledged`   | A verified peer reply, read inside the window, confirms that the peer revoked this Connection.                                                                  |
| `failed`         | Notification stopped without verified acknowledgment: a permanent failure, retry exhaustion, or the window closed. A reply after the window never changes this. |
| `not-applicable` | No authenticated peer was bound, for example a pending invitation. This does not prove that no other site imported it.                                          |

An unreachable peer may stay unaware of the revocation; its admin can revoke
their own row. Notification never reports content withdrawal. On the
Destination, revocation also starts [withdrawal](exchange-lifecycle.md#withdrawal)
and stops Automation webhook notifications for that Connection.
