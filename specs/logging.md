# Logging and audit

<!-- cspell:words Workdown -->

[`src/logging/`][source] owns the app's stored audit and operational records.
The pinned [`@forge-ahead/logging` dependency][dependency] supplies the Forge
logger and request-local log context. It does not own this app's event schema,
persistence, permissions, retention, or viewer.

## App-owned contracts

| Responsibility | Current owner and boundary |
| --- | --- |
| Operational capture | [`logging.ts`][capture] wraps the dependency logger and captures selected safe event fields for bounded, best-effort writes. Console output is not a stored event or an audit guarantee. |
| Audit | [`audit.ts`][audit] implements the app audit port. Trust-changing Peer Connection Commands use required audit under [ADR 0003][peer-security]; ordinary operational capture cannot substitute for it. |
| Storage and read model | [`log-events.ts`][events] writes validated events to the Forge `log-event` entity. [`logs.ts`][read] applies type and window filters, cursor binding, and 90-day audit / 7-day operational query windows. The viewer is not a complete audit trail. |
| Access and rendering | The [resolver][resolver] verifies trusted install/session context and the read model checks Jira global admin authority. The [UI Kit viewer][viewer] consumes the resolver; a hidden page is not authorization. |

Do not persist raw Workdown, credentials, endpoints, or upstream responses
as a shortcut for diagnostics. Preserve the difference between required audit
for trust changes and bounded operational capture. The [UI record][history]
contains earlier design constraints and dated installed evidence, not proof
that all event classes or denial paths are verified in the cloud.

## Audit target references

`com.workdown.resource.resolved` records one target identified at the authorized
business boundary. A resolved target is not an operation outcome, proof of
remote identity, or proof of delivery. The supplementary write is bounded and
best effort. It does not replace the required audit gate for trust changes.

| Target | Evidence in the local record |
| --- | --- |
| Subject | `workdown.export`: local Jira issue ARI from the caller-authorized Jira response, including if later export processing fails. |
| Exchange | `exchange.start` and `exchange.status`: the Subject ARI and Connection ID; location distinguishes a peer Destination from local development loopback. |
| Retained document | `document.get` and `publication.status`: the Connection ID and the validated retained document's Jira ARI; location distinguishes a peer Source from local development loopback. |
| Peer Connection | Invitation and completion events retain the Connection UUID and direction. Import, local and peer-initiated revocation, and webhook settings record the UUID of the locally established Connection and its peer direction. An imported Connection does not attest the remote installation. |

New generic RPC events say `not-applicable` for authentication and Commands
without an individual target (`rpc.discover`, `docs.read`, `logs.list`,
`connections.list`), or `unresolved` when the event itself establishes no
resource. The pinned RPC port supplies neither target data nor a handler-visible
session correlation ID. Supplementary records therefore have their own event IDs
and are not correlated to generic phases by proximity. Failed authentication or
authorization never causes an extra resource lookup. Bug-sharing project settings
and RPC phases without a domain record have no verified target in this contract.

These are local, bounded metadata, never sent to peers. No record includes
request parameters, issue keys, summaries, descriptions, Workdown, endpoints,
credentials, or resource collections. Legacy RPC events without target metadata
remain readable and display **Not recorded**. Existing Connection lifecycle
records already carry their target and continue to display it without migration.

To reproduce locally:

```sh
npm test -- test/logging/audit.test.ts test/logging/logs.test.ts \
  test/frontend/log-viewer.test.tsx test/peer-connection/peer-publication-rpc.test.ts
```

The fixtures exercise resolution, refusal, storage, authorized readback, and
formatted details. They are not deployed Forge or inter-installation evidence.

## Audit occurrence time and ordering

`time` is the installation's runtime observation of the event, not the time
Forge KVS stores it or the browser displays it. The pinned `@forge-ahead/rpc`
implementation samples `new Date().toISOString()` when emitting each phase:

| Phase | Point observed |
| --- | --- |
| `authentication` | The runtime records the admission authentication decision. |
| `authorization` | The runtime records the Command authorization decision. |
| `attempt` | The critical Command is about to run, subject to the audit write being acknowledged. For a peer-initiated revocation this is sampled before the local mutation. |
| `outcome` | The Command has returned an outcome or failed to pass its attempt gate. For a peer-initiated revocation this is sampled after the local mutation. |
| `invitation-created` | The app observes successful persistence of the pending invitation. |
| `completed` | The app samples the local ready transition and persists that timestamp with the committed state, so retries use the original sample. |

No caller-supplied time overrides these samples. Writes and reads preserve the
original four-digit-year UTC timestamp (`YYYY-MM-DDTHH:mm:ss.SSSZ`). Invalid
calendar values, offsets, and missing or extra fractional digits are rejected
on write or skipped on read, not coerced. Existing valid events need no
migration. Writes also reject times ahead of the writer's clock or already
outside retention. Identical duplicate audit writes do not replace the record
or extend expiry. No separate observed or storage timestamp is exposed.

`logs.list` uses a fixed occurrence-time window **`from` inclusive, `to`
exclusive**. It reads newest first, breaking equal-time ties by descending
indexed event ID. The viewer keeps the returned order and displays the same
UTC milliseconds in rows and details. A continuation uses the same bounds
and next Forge index position, even when a filtered batch shows no events.
For an unchanged visible result set this visits each matching event once. A
fixed window is not a storage snapshot: expiry or events that become visible
after their position has been passed can require a refresh to see the current
results. Use the existing correlation ID where available to connect phases;
the ID tie-breaker is for stable paging, not causal order.

The evidence is the pinned runtime code and controlled-clock local tests; no
installed Forge clock or write-delay characterization has been run. Millisecond
formatting does not establish millisecond accuracy, a monotonic wall clock,
synchronization between invocations or sites, or tamper-proof chronology.

## Peer Connection creation audit

The Audit viewer shows two installation-local domain outcomes:

- `com.workdown.connection.invitation-created`: the Source has durably stored
  the pending outgoing Connection and its protected bootstrap credential.
- `com.workdown.connection.completed`: this installation has committed
  confirmed readiness. The Source commits on the authenticated readiness
  request; the Destination commits only after validating the Source's reply.
  Import, intermediate acceptance, and unconfirmed readiness are not completion.

Each record contains the local installation and environment, Connection ID,
local direction, and a timestamp. Credentials, endpoints, and peer payloads
are excluded. The pre-mutation critical attempt audit, authentication and
authorization audits, and reads of legacy events are unchanged. New creation
flows omit generic success records; failed RPC attempts still have generic
outcomes.

Completion time is persisted with the state transition. A post-commit audit
failure does not roll back readiness. An eligible duplicate readiness request
at the Source or another authorized accept at the already-ready Destination
can retry the same immutable log record, using a stable key and create-only
storage. There is no background replay guarantee; if projection fails and no
retry arrives, the log can be missing even though the Connection is ready.
Logs use the existing 90-day audit read window.

Local fault-injection tests cover both installations' simulated behavior;
installed cross-site completion behavior has not been verified.

## Peer Connection setup diagnostics

The existing Operational viewer reads `workdown.connection.setup` events from
wizard Commands, the development JSON-RPC endpoint, and the peer handler. The
closed schema distinguishes `invite`, `import`, `accept-outbound`,
`accept-peer`, `ready-outbound`, and `ready-peer`. An invitation at `pending`
is not a Connection ready for delivery. `accepted` is intermediate; `ready`
means the reporting installation confirmed readiness. A `started` outbound
phase includes local preparation and is not proof of network delivery. The
Destination records success only after validating the peer reply and storing its
local outcome. A signed refusal reported by the Source may still be unconfirmed
on the Destination if the Destination cannot settle that phase.

Failure reasons are allowlisted categories, not exception messages. `invitation`
means review the invitation or Connection state; `binding` means check the
installation pairing; `authorization` means check Site Admin or peer authority;
`storage` and `audit` mean investigate the corresponding service. Invitation
refusals a Site Admin can act on have their own reasons: `same-site` (the
invitation names this site as both ends), `destination-mismatch` (made for
another site or environment), `expired`, `malformed` (incomplete, altered, or
from a different app or protocol version), and `already-recorded` (already
imported here). `connection-limit` refuses an invitation when the Source already
holds 10 outgoing Peer Connections that are active or pending
([ADR 0004](adr/0004-outgoing-peer-connection-limit.md)). `invitation` is still used by the peer handshake stages and for
other invitation or Connection state problems. These reasons never include
invitation content. An outbound `peer-unconfirmed` means inspect both
installations and use the supported retry
flow if available; it can also mean the local result could not be settled after
sending. Never infer that the peer failed or that a mutation was rolled back.

For `binding` during local setup, `detail` distinguishes unreadable Forge
context (`runtime-context-unavailable`), invalid IDs (`runtime-identity-invalid`),
installation or site mismatch (`runtime-installation-mismatch` or
`runtime-site-mismatch`), a failed Forge URL lookup (`peer-endpoint-lookup-failed`),
and a returned value that did not pass validation (`peer-endpoint-invalid`).
For invitation creation, `peerEndpointIssue` distinguishes a Forge hostname
whose ID differs from the runtime installation (`hostname-installation-mismatch`),
an unexpected HTTPS origin (`unexpected-hostname-format`), an invalid path or
suffix (`invalid-path`), and an invalid value (`invalid-endpoint-value`). These
labels record the check result, not the hostname or any URL component. A lookup
failure alone does not establish a permissions problem. If the runtime
identity cannot be read, the warning may only be available in Forge logs.

`invocationId` is generated locally. `correlationId` is the Connection ID after
committed invite/import, an authorized local lookup, or peer authentication;
before that boundary it is the invocation ID. Use the existing correlation filter
in `logs.list`, or inspect the fields on the Operational tab. The same Connection
ID can be compared manually across sites; access, clocks, and writes are local,
so there is no authoritative cross-site event order. Invitation contents,
credentials, endpoints, payloads, and exception text are excluded.

The RPC webtriggers and retry consumer emit one terminal record in Forge logs
per invocation (subject to log level and sink availability). They use a generated
`requestId` and record elapsed time. RPC records distinguish `completed`,
`refused` (HTTP 4xx or known JSON-RPC refusals), and `failed` (including
unexpected JSON-RPC errors over HTTP 200). They include the HTTP status and,
when recognized, the JSON-RPC error code. The consumer records
`retry-requested` when returning a native Forge retry directive and `failed`
when it throws; `completed` means it returned normally without requesting a
retry, not that every job step succeeded. Existing job-specific diagnostics
still describe recovery and stage outcomes.

A thrown failure can include a fixed `exceptionKind` label in Development and
Staging, based only on the Forge runtime environment type. Production and
unknown environments never include it, regardless of `LOG_LEVEL`. These
terminal records are not
captured in Site Admin Operational logs. They exclude request and response
payloads, retry data, raw exception text and stacks in every environment.

Forge logs record Scout access refusals as `workdown.scout.denied` with the
failed gate, and other Action failures as `workdown.scout.failed` with the
Command, error code, and stage. For `-32014`, look for
`workdown.logs.read-failed` with the same generated request ID. It shows the
read stage and whether the deadline expired. These diagnostics are console-only;
they do not include Action inputs, user or site IDs, or raw exception text.

Forge logs record a stored Peer Connection whose fields no writer produces as
`workdown.connection.phase-inconsistent`, with the Connection ID and a fixed
reason from the [lifecycle phase](peer-connection.md#lifecycle-phase). It is
console-only, and the Connection summary is unchanged.

A Site Admin can also ask **SCG Scout** to read these Operational events through
the **Read Operational logs** Action, which is fixed to Operational and never
exposes Audit events. See
[Scout Site Admin diagnostic Actions](forge-entry-points.md#scout-site-admin-diagnostic-actions).

Capture is best-effort: at most five events and 10 KiB per invocation, 2 KiB per
event, and 250 ms waiting for flush. The standard seven-day Operational window
applies. Missing or dropped diagnostics do not imply that a stage did not run.
Requests rejected before a setup phase can be identified, and delivery or
revocation, are not traced here. Required audit remains independent.

For a safe demonstration, run
`npm test -- test/peer-connection/connection-operational.test.ts`.
The two simulated installations show pending import, intermediate acceptance,
and confirmed readiness, including a lost reply that leaves the Destination
unconfirmed. The wizard test reads the resulting invitation trace through the
Site Admin resolver and checks denial for a non-admin. No installed two-site
behavior is verified by these tests.

## Jira refresh recovery diagnostics

Site Admins can inspect `workdown.jira-refresh` events in the Operational
viewer's event details. Match the `correlationId` between the producer and
consumer, or filter by that ID using the **Read Operational logs** Action or
`logs.list`. Each newly queued recovery job carries its own opaque correlation
ID, reused on retry. It is not a Jira issue identifier or an authorization
input. Older jobs still run but have no correlated events.

- `queued`: Forge acknowledged the enqueue. `enqueue-unconfirmed`: the push
  returned an error; the job could still have been accepted.
- `retry-requested`: the consumer requested another Forge attempt; delivery
  of that attempt is not confirmed.
- `completed`: the refresh returned successfully; this does not confirm a
  Publication. `skipped` with `no-registration`: the lookup found no
  applicable Exchange registration.
- `failed`: this attempt did not complete successfully. Where known,
  `exhausted` or `retry-delay-unsupported` explains why no further retry was
  requested for this job. A Subject lookup recovery can fan out to individual
  registrations; separately queued recovery jobs have their own IDs.

Consumer events include a one-based attempt number. No Jira issue IDs,
job payloads, or raw errors are stored in these events. The same Operational
access controls, retention, and capture limits apply; a missing event does not
establish that a job was not queued or run. Required audit is unchanged.

Run `npm test -- test/adapters/jira/jira-budget-integration.test.ts` to
demonstrate the trace through the local Site Admin resolver. This does not
verify installed Forge queue behavior.

## Reuse question

- **Keep it local** if only Workdown needs these events. This keeps policy near
  the Command that knows the event and avoids a cross-repository release.
- **Evaluate an upstream capture hook** if another Forge app needs request-local
  buffering. A hook could accept a caller-supplied filter and sink; compare it
  with the pinned logger's existing destination support before adding an API.
  The logger must not have to import Workdown schemas, know Jira admin policy,
  or assume Forge storage keys. Check bounded flush behavior under sink failure,
  async context isolation, and sensitive-field filtering.
- **Evaluate a companion store or reader** only if a second app shares query,
  retention, and pagination requirements. Keep classification, authorization,
  required audit semantics, and entity registration app-owned unless the new
  interface can preserve their independent guarantees. Moving the UI is a
  separate choice from moving capture or storage.

[source]: ../src/logging/
[dependency]: ../package.json
[capture]: ../src/logging/logging.ts
[audit]: ../src/logging/audit.ts
[events]: ../src/logging/log-events.ts
[read]: ../src/logging/logs.ts
[resolver]: ../src/logging/log-resolver.ts
[viewer]: ../src/frontend/log-viewer.tsx
[peer-security]: adr/0003-directional-peer-connection-security.md
[history]: design-history/admin-ui-design.md
