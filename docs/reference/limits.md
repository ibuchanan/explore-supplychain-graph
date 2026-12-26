# Limits and time windows

<!-- cspell:words Workdown Frontmatter KiB -->

These are the fixed limits of the installed release. They are app policy, not
Teamwork Graph or Forge platform limits. Exactly the limit is accepted unless
the row says otherwise.

## Peer Connections

| Limit                                                                                  | Value                                                          | On exceeding                                                                                                         |
| -------------------------------------------------------------------------------------- | -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Outgoing Peer Connections per site that are `active`, or `pending` and not yet expired | 10                                                             | **Create invitation** fails with `invalid-params` (`-32602`) and setup reason `connection-limit`. Nothing is stored. |
| Connectors offered on **Project settings → Workdown Bug sharing**                      | 10                                                             | The first 10 in storage order are offered. A `workdown.bug-sharing` warning appears in Forge logs.                   |
| Invitation lifetime                                                                    | 24 hours after creation                                        | The row shows **Invitation expired**. The Source creates a new invitation.                                           |
| Sends for one handshake step (accept or readiness)                                     | 3 sends within 10 minutes                                      | Detail `send-window-closed`. Retrying does not send again.                                                           |
| Handshake request timeout                                                              | 4 seconds                                                      | Detail `request-failed`.                                                                                             |
| Revocation notification window                                                         | 10 minutes after local revocation, one send plus three retries | The notification reads `failed`. A later peer reply never changes it to `acknowledged`.                              |

Incoming, revoked, and expired Connections do not count toward the outgoing
limit. To invite another Destination, revoke a Connection or let a pending
invitation expire. Concurrent invitations can pass the check together, which is
why the Bug sharing selector is also capped.
[ADR 0004](../../specs/adr/0004-outgoing-peer-connection-limit.md) records the
reason for the limit.

## Workdown content

| Limit                                                                                                 | Value                  | On exceeding                                                                      |
| ----------------------------------------------------------------------------------------------------- | ---------------------- | --------------------------------------------------------------------------------- |
| Complete canonical Workdown size, measured in UTF-8 bytes including Frontmatter and the final newline | 262144 bytes (256 KiB) | `-32008` **Document too large**. The whole candidate fails; nothing is truncated. |
| Eligible direct children of an Epic                                                                   | 100                    | `-32009` **Too many children**. The whole candidate fails.                        |

Children excluded by the profile, such as secured children, do not count. Both
errors repeat until the source content changes. See
[Workdown profiles](workdown-profiles.md).

## Delivery and retries

| Limit                                                              | Value                                                                      | Notes                                                                                                       |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Attempts per stage (delivery, ingestion, notification, withdrawal) | 1 initial attempt and 3 retries                                            | `attempts` in stage status counts these, from 0 to 4. It is not a count of network calls.                   |
| Retry backoff                                                      | 5, 15, then 45 seconds, each multiplied by a random 0.8–1.2 and rounded up | A valid provider `Retry-After` is honored when it is longer.                                                |
| Largest provider delay the app will wait for                       | 900 seconds                                                                | A longer `Retry-After` stops retries with `retry-delay-unsupported`, even on the last attempt.              |
| Jira refresh recovery                                              | 3 recovery attempts after the initial failure                              | Applies to registry lookups and Source reads after a Jira update event.                                     |
| Source delivery window for one operation                           | 24 hours                                                                   | The Source stops sending after this. The Destination keeps operation receipts for 24 hours plus 10 minutes. |

See [Exchange lifecycle](exchange-lifecycle.md#retries-and-stage-status).

## Logs

| Limit                                                | Value                                                    | Notes                                                                         |
| ---------------------------------------------------- | -------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Audit log query window                               | 90 days                                                  | Older events are outside the viewer and `logs.list`.                          |
| Operational log query window                         | 7 days                                                   |                                                                               |
| Events per page in `logs.list`, the viewer, or Scout | 1–20                                                     | Scout's **Read Operational logs** accepts `limit` from 1 to 20.               |
| Continuation cursor lifetime                         | 15 minutes                                               | Repeat the original query after expiry.                                       |
| Operational capture per invocation                   | 5 events, 10 KiB total, 2 KiB per event, 250 ms to flush | Capture is best effort. A missing event does not prove the stage did not run. |

See [Logs](logs.md).

## SCG Scout

| Limit                             | Value |
| --------------------------------- | ----- |
| **List Peer Connections** `limit` | 1–20  |
| **Read Operational logs** `limit` | 1–20  |

See [SCG Scout Actions](scout-actions.md).
