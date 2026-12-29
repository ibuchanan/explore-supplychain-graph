# Logs

<!-- cspell:words Supplychain Workdown SSSZ webtrigger -->

**Workdown admin → Logs** has two tabs. Both show only this site's records and
need Jira Site Admin (global **Administer Jira**) permission. SCG Scout's
**Read Operational logs** reads the Operational tab only.

If Jira temporarily cannot verify your account, the admin viewer asks you to
try again later. This does not mean access was denied. A caller Jira cannot
verify as the signed-in user, or who lacks Site Admin permission, is refused.

| Tab             | Contents                                                                                                                                              | Query window              |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- |
| **Audit**       | Command authentication, authorization, attempts, and outcomes; Peer Connection creation; the resource each Command acted on. Can include account IDs. | [90 days](limits.md#logs) |
| **Operational** | Diagnostics: Peer Connection setup, Jira refresh recovery, Publication stages.                                                                        | [7 days](limits.md#logs)  |

The viewer is not a complete audit trail. No record includes Workdown,
invitation bundles, credentials, endpoints, Jira summaries or descriptions,
raw exception text, or request parameters. Some diagnostics are written only
to Forge logs, which only the app maintainer can read; see
[Maintainer-only diagnostics](#maintainer-only-diagnostics).

## Time and order

- `time` is when this site's app observed the event, as a UTC timestamp with
  milliseconds (`YYYY-MM-DDTHH:mm:ss.SSSZ`). It is not the storage or display
  time. Millisecond formatting does not mean millisecond accuracy, and the two
  sites' clocks are not synchronized.
- Results are newest first. Events with the same time are ordered by
  descending event ID, which keeps paging stable but is not causal order. Use
  `correlationId` to connect phases.
- A query uses a fixed window, `from` inclusive and `to` exclusive. Paging
  keeps that window. An empty page can still have more results. Events that
  arrive late or expire while paging may need a fresh query.
- There is no authoritative order across two sites. Compare the same
  Connection ID on each site by hand.

## Audit events

| Event `type`                                 | Meaning                                                                                                                     |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `com.forge-ahead.rpc.authentication`         | The Command's caller was authenticated, or not.                                                                             |
| `com.forge-ahead.rpc.authorization`          | The Command's authorization decision.                                                                                       |
| `com.forge-ahead.rpc.attempt`                | A critical Command is about to run. Its write must succeed before the Command changes anything.                             |
| `com.forge-ahead.rpc.outcome`                | The Command returned or failed its attempt gate.                                                                            |
| `com.workdown.connection.invitation-created` | The Source durably stored a pending outgoing Connection.                                                                    |
| `com.workdown.connection.completed`          | This site committed confirmed readiness for a Connection. Import, acceptance, and unconfirmed readiness are not completion. |
| `com.workdown.resource.resolved`             | The resource a Command acted on; see below. Not an outcome or proof of delivery.                                            |

Generic RPC events carry `method`, `correlationId`, and a `reason` such as
`authenticated`, `invalid-credentials`, `not-admin`, `allowed`, `denied`,
`started`, `succeeded`, or `failed`. Connection events carry the Connection
ID, its local direction, and the site's installation and environment.

A completed Connection can occasionally lack its `completed` record: the
record is written after the state change, and a failed write is retried only
when another readiness or accept request arrives.

### Resources in `com.workdown.resource.resolved`

| Resource          | Recorded by                                          | Details shown                                                                                 |
| ----------------- | ---------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Subject           | `workdown.export`                                    | The local Jira issue ARI, even if export later failed                                         |
| Exchange          | `exchange.start`, `exchange.status`                  | Subject ARI and Connection ID; whether the Destination is a peer or Development loopback      |
| Retained document | `document.get`, `publication.status`                 | Connection ID and document ARI; whether the Source is a peer or Development loopback          |
| Peer Connection   | Invite, import, accept, revoke, and webhook settings | Connection ID and its peer direction. An imported Connection does not attest the remote site. |

Commands without an individual resource, such as `docs.read`, `logs.list`, and
`connections.list`, show `not-applicable`. Events that establish no resource
show `unresolved`. Older events without resource details show **Not
recorded**. These records are written in addition to the generic events and
do not share their event IDs.

## Audit execution context

Audit details show the Forge installation and environment IDs of the site
that wrote the record. The service is Supplychain Graph (`urn:workdown:audit`).
The logical entry point is `web` (Command webtrigger), `resolver` (Jira UI),
`action` (SCG Scout or Automation), or `peer` (Peer Connection webtrigger).
These values come from the app's entry-point wiring and Forge runtime, not the
request. A peer target does not change the recorded local installation.

Older records and recovered completion records whose original entry point is
unknown show **Not recorded**. The app does not record infrastructure host
names, regions, or the actual webtrigger URL.

## Audit authentication and state changes

Audit details show the verified mechanism: a Jira Basic credential for the
Command webtrigger, a Forge session verified against Jira for UI resolvers and
actions, or an authenticated Peer Connection for peer requests. **Unavailable**
means that the record did not establish the mechanism, for example after refused
authentication or when recovering a completion without its original invocation.
The app does not infer a CLI, SDK, browser, MFA, or SSO from these records. It
stores no credentials, fingerprints, or client-supplied attribution headers.
Background jobs currently emit Operational events, not Audit events.

**State change** shows **Not applicable** for read-only Commands such as
`workdown.export`. The dedicated Connection events report **Pending invitation
created** or **Connection readiness confirmed** after the local transition is
committed. A generic mutation record shows **Unavailable**: it does not prove a
change, no change, or rollback. Older records without these fields show **Not
recorded**. State-change summaries never include secrets, Workdown content, or
object snapshots.

## Audit actor and network origin

Audit details distinguish a verified Jira human (account ID) from an
authenticated Peer Connection (Connection ID). A Connection ID is never a
human account ID. Background jobs currently emit Operational events, not
Audit events; the audit format reserves a system actor for future use. The role
reflects evidence from that event, not the actor's current permissions or
roles checked elsewhere in a handler.
**Not established** means no named role was established by that record;
**Not applicable** means no role applies, and **Unavailable** means evidence
could not be obtained or recovered. **Unauthenticated** denotes a refused
identity. Legacy records without attribution show **Not recorded**.

The supported Forge entry points do not supply a trusted caller IP to this app.
Audit reports network origin as **Unavailable** for remote callers and **Not
applicable** for system work. It does not collect source IPs, trust forwarded
headers, or add a proxy for attribution. Account and Connection IDs remain in
installation-local audit storage, readable only by local Site Admins, with the
existing 90-day retention. Credentials, headers and request bodies are not
retained.

## Peer Connection setup events

Event `workdown.connection.setup` traces the Peer Connection wizard and the
peer handshake. Next steps for each reason are in
[Set up a Workdown connection](../how-to/set-up-a-workdown-connection.md#if-a-step-is-unconfirmed).

| `stage`           | Where it runs                                 |
| ----------------- | --------------------------------------------- |
| `invite`          | Source: **Create invitation**                 |
| `import`          | Destination: **Import**                       |
| `accept-outbound` | Destination: sending acceptance to the Source |
| `accept-peer`     | Source: receiving that acceptance             |
| `ready-outbound`  | Destination: sending readiness to the Source  |
| `ready-peer`      | Source: receiving readiness                   |

| `outcome`     | Meaning                                                                                                                         |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `started`     | Local preparation began. Not proof that anything was sent.                                                                      |
| `pending`     | An invitation is recorded. Not a Connection ready for delivery.                                                                 |
| `accepted`    | Intermediate acceptance.                                                                                                        |
| `ready`       | The reporting site confirmed readiness.                                                                                         |
| `refused`     | The step was refused; see `reason` and `detail`.                                                                                |
| `unconfirmed` | The result could not be confirmed, often `peer-unconfirmed`. Never infer that the peer failed or that anything was rolled back. |
| `failed`      | The step failed locally.                                                                                                        |

| `reason`               | Meaning                                                                                                |
| ---------------------- | ------------------------------------------------------------------------------------------------------ |
| `authorization`        | Site Admin or peer authority was missing.                                                              |
| `invitation`           | The invitation or Connection was in the wrong state for this step.                                     |
| `binding`              | This site's installation or endpoint could not be confirmed; see `detail`.                             |
| `storage`, `audit`     | The storage or required audit write failed.                                                            |
| `peer-unconfirmed`     | The other site's reply could not be confirmed, or the local result could not be settled after sending. |
| `same-site`            | The invitation names this site as both ends.                                                           |
| `destination-mismatch` | The invitation was made for another site or environment.                                               |
| `expired`              | The invitation expired.                                                                                |
| `malformed`            | The invitation is incomplete, altered, or from a different app or protocol version.                    |
| `already-recorded`     | The invitation was already imported here.                                                              |
| `connection-limit`     | The Source already has 10 active or unexpired pending outgoing Connections.                            |

`detail` gives a fixed label for why a step failed, was refused, or is
unconfirmed: `send-window-closed`, `invitation-expired`, `secret-unavailable`,
`request-changed`, `request-failed`, `unsigned-reply`, `unexpected-reply`,
`not-acceptable`, `wrong-state`, or one of the `binding` details below.
`peerStatus` is the HTTP status of the other site's reply, when one arrived.

| `binding` detail                                         | Meaning                                                                           |
| -------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `runtime-context-unavailable`                            | This site's Forge context could not be read.                                      |
| `runtime-identity-invalid`                               | This site's IDs were invalid.                                                     |
| `runtime-installation-mismatch`, `runtime-site-mismatch` | The installation or site did not match.                                           |
| `peer-endpoint-lookup-failed`                            | Forge could not return this site's endpoint. Not by itself a permissions problem. |
| `peer-endpoint-invalid`                                  | The returned endpoint failed validation.                                          |

At `invite`, `peerEndpointIssue` refines an invalid endpoint:
`hostname-installation-mismatch`, `unexpected-hostname-format`,
`invalid-path`, or `invalid-endpoint-value`. These labels never contain the
hostname or any part of the URL. An `invite` failure with a binding detail
means the Source stopped before issuing a bundle or contacting the Destination.

`correlationId` is the Connection ID once the invitation or import is
committed, a local lookup finds the Connection, or the peer is authenticated.
Before that, it is the `invocationId`. Refusals of unauthenticated peer
requests carry no Connection ID. Delivery and revocation are not traced here.

## Jira refresh events

Event `workdown.jira-refresh` traces recovery after a Jira update event could
not refresh shared content at once. Each recovery job has its own opaque
`correlationId`, reused on retry. It is not a Jira issue ID. Consumer events
include `attempt`, from 1 to 3.

| `outcome`             | Meaning                                                                                                         |
| --------------------- | --------------------------------------------------------------------------------------------------------------- |
| `queued`              | Forge accepted the recovery job.                                                                                |
| `enqueue-unconfirmed` | Queueing returned an error; the job could still have been accepted.                                             |
| `retry-requested`     | Another attempt was requested. Not proof that it ran.                                                           |
| `completed`           | The refresh returned successfully. Not proof of Publication.                                                    |
| `skipped`             | `reason: no-registration`: no matching Exchange registration was found.                                         |
| `failed`              | This attempt failed. `reason` `exhausted` or `retry-delay-unsupported` says why no further retry was requested. |

## Publication events

| Event                          | `stage`                                                                       | `outcome`                           |
| ------------------------------ | ----------------------------------------------------------------------------- | ----------------------------------- |
| `workdown.publication.summary` | `ingestion`, `notification`                                                   | `succeeded`, `failed`               |
| `workdown.publication`         | `ingestion`, `acknowledgment-storage`, `notification`, `notification-storage` | `recorded`, `conflict`, `exception` |

Use `publication.status` or Scout's **Check Publication status** for the
current state of a document; see
[Publication and Automation](publication-and-automation.md).

## Web Command outcomes

Stored `workdown.command` events use `callPath: web`. They report
`succeeded` at info, `refused` at warn, or `failed` at error. The
`method` is present only for a recognized Command or `rpc.discover`.
A pre-handler rejection can identify a bounded `gate`: `environment`,
`installation`, `identity`, `binding`, `input`, or `authority`.

`statusCode` is the HTTP status; `rpcErrorCode` is recorded separately when
JSON-RPC returns an error, even over HTTP 200. `durationMs` measures the call
through admission and dispatch. Its `correlationId` is the request's
`invocationId`, shared with that request's setup events. It does not match
the RPC audit records' `correlationId`, which the RPC library assigns
separately. This is the HTTP RPC completion record; there is no separate
console-only RPC completion event.

## Capture limits

Operational capture is best effort, within the
[per-invocation limits](limits.md#logs). A missing or dropped event does not
mean that a stage did not run. Requests refused before a setup stage can be
identified do not have a setup event. Required audit is separate and not
affected.

## Maintainer-only diagnostics

These are written only to Forge logs. A Site Admin cannot see them; for a
handoff, give the maintainer the site, UI step, UTC time, safe reason, and
trace ID.

| Forge log event                          | Meaning                                                                                                                                                     |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workdown.scout.denied`                  | A Scout Action was refused before running, with the failed gate number.                                                                                     |
| `workdown.scout.failed`                  | A Scout Action failed, with the Command, error code, and stage.                                                                                             |
| `workdown.logs.read-failed`              | A log read returned `-32014`, with the read stage and whether the deadline expired.                                                                         |
| `workdown.connection.phase-inconsistent` | A stored Connection has a field combination no writer produces. Its `phase` is the one its state alone implies.                                             |
| `workdown.automation.retirement`         | Webhook credential removal after revocation. On `outcome: failed`, call `connections.revoke` again on the Destination with the same Connection ID to retry. |
| `workdown.bug-sharing`                   | More than 10 Connectors were available; some were not offered.                                                                                              |

Each retry job also writes one terminal record with a generated `requestId`,
elapsed time, and `completed`, `failed`, or `retry-requested`.
