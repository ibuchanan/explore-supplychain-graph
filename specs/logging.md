# Logging and audit

<!-- cspell:words Workdown readback hostnames -->

[`src/logging/`][source] owns the app's stored audit and operational records.
The pinned [`@forge-ahead/logging` dependency][dependency] supplies the Forge
logger and request-local log context. It does not own this app's event schema,
persistence, permissions, retention, or viewer.

The operator-visible behavior is in the [Logs reference][reference]: the Audit
and Operational tabs, time and ordering, audit event types and resource
targets, setup stages, outcomes, reasons, and details, Jira refresh and
Publication events, capture limits, and the maintainer-only Forge log events.
Retention and capture numbers are in [Limits][limits]. This file keeps the
implementation obligations behind them.

## App-owned contracts

| Responsibility | Current owner and boundary |
| --- | --- |
| Operational capture | [`logging.ts`][capture] wraps the dependency logger and captures selected safe event fields for bounded, best-effort writes. Console output is not a stored event or an audit guarantee. |
| Audit | [`audit.ts`][audit] implements the app audit port. Trust-changing Peer Connection Commands use required audit under [ADR 0003][peer-security]; ordinary operational capture cannot substitute for it. |
| Storage and read model | [`log-events.ts`][events] writes validated events to the Forge `log-event` entity. [`logs.ts`][read] applies type and window filters, cursor binding, and the audit and operational query windows. |
| Access and rendering | The [resolver][resolver] verifies trusted install/session context and the read model checks Jira global admin authority. The [UI Kit viewer][viewer] consumes the resolver; a hidden page is not authorization. |

Do not persist raw Workdown, credentials, endpoints, or upstream responses
as a shortcut for diagnostics. Preserve the difference between required audit
for trust changes and bounded operational capture. The [UI record][history]
contains earlier design constraints and dated installed evidence, not proof
that all event classes or denial paths are verified in the cloud.

## Audit target references

`com.workdown.resource.resolved` records one target identified at the
authorized business boundary. The supplementary write is bounded and best
effort and does not replace the required audit gate for trust changes. The
pinned RPC port supplies neither target data nor a handler-visible session
correlation ID, so supplementary records are not correlated to generic phases
by proximity. Failed authentication or authorization never causes an extra
resource lookup. Bug-sharing project settings and RPC phases without a domain
record have no verified target in this contract. Targets are local, bounded
metadata, never sent to peers. Existing Connection lifecycle records already
carry their target and display it without migration.

To reproduce locally:

```sh
npm test -- test/logging/audit.test.ts test/logging/logs.test.ts \
  test/frontend/log-viewer.test.tsx test/peer-connection/peer-publication-rpc.test.ts
```

The fixtures exercise resolution, refusal, storage, authorized readback, and
formatted details. They are not deployed Forge or inter-installation evidence.

## Audit occurrence time

The pinned `@forge-ahead/rpc` implementation samples `new Date().toISOString()`
when emitting each phase:

| Phase | Point observed |
| --- | --- |
| `authentication` | The runtime records the admission authentication decision. |
| `authorization` | The runtime records the Command authorization decision. |
| `attempt` | The critical Command is about to run, subject to the audit write being acknowledged. For a peer-initiated revocation this is sampled before the local mutation. |
| `outcome` | The Command has returned an outcome or failed to pass its attempt gate. For a peer-initiated revocation this is sampled after the local mutation. |
| `invitation-created` | The app observes successful persistence of the pending invitation. |
| `completed` | The app samples the local ready transition and persists that timestamp with the committed state, so retries use the original sample. |

No caller-supplied time overrides these samples. Invalid calendar values,
offsets, and missing or extra fractional digits are rejected on write or
skipped on read, not coerced. Existing valid events need no migration. Writes
also reject times ahead of the writer's clock or already outside retention.
Identical duplicate audit writes do not replace the record or extend expiry.
No separate observed or storage timestamp is exposed.

The evidence is the pinned runtime code and controlled-clock local tests; no
installed Forge clock or write-delay characterization has been run.

## Peer Connection creation audit

New creation flows omit generic success records; failed RPC attempts still
have generic outcomes. The pre-mutation critical attempt audit,
authentication and authorization audits, and reads of legacy events are
unchanged. A post-commit audit failure does not roll back readiness. An
eligible duplicate readiness request at the Source or another authorized
accept at the already-ready Destination can retry the same immutable log
record, using a stable key and create-only storage. There is no background
replay guarantee. Local fault-injection tests cover both installations'
simulated behavior; installed cross-site completion behavior has not been
verified.

## Audit change-summary coverage

| Audited operation | State-change evidence |
| --- | --- |
| `workdown.export`, `docs.read`, `document.get`, `exchange.status`, `publication.status`, `logs.list`, `connections.list`, `webhooks.get`, `bugSharing.get`, and `rpc.discover` | Read-only: `not-applicable`. |
| `connections.invite` | The dedicated post-commit event records creation of a pending invitation. A generic phase does not establish a transition. |
| `connections.accept` (local and peer) | The dedicated completion event records confirmed local readiness, not intermediate steps or remote state. A recovered event can attest committed readiness without knowing the original authentication mechanism. |
| `connections.import` | No dedicated change summary: the generic record does not attest whether an import created or reused pending state. |
| `connections.revoke` (local and peer) | No dedicated change summary: the generic record does not attest local revocation, peer acknowledgment, or withdrawal progress. |
| `exchange.start` | No dedicated change summary: a generic outcome does not establish the committed Exchange or delivery steps. |
| `webhooks.set` and `bugSharing.set` | No dedicated change summary: generic phases do not establish which settings, if any, were committed. Settings values are not copied into audit. |
| Phases without an identified Command | State change is `unavailable`, with no claim about a transition. |

Mechanism labels rely on verified identity plus trusted entry-point wiring,
never on client metadata. Missing legacy fields are not backfilled. The new
fields do not change acknowledgment or fail-closed behavior.

## Peer Connection setup diagnostics

The Operational viewer reads `workdown.connection.setup` events from wizard
Commands, the development JSON-RPC endpoint, and the peer handler. The
Destination records success only after validating the peer reply and storing
its local outcome. A signed refusal reported by the Source may still be
unconfirmed on the Destination if the Destination cannot settle that phase.
Failure reasons and details are allowlisted labels, never exception messages,
invitation content, hostnames, or URL components. If the runtime identity
cannot be read, the warning may only be available in Forge logs.

Library Command observation supplies the `workdown.command` terminal record
for webtriggers, resolvers, and actions. It distinguishes `succeeded`,
`refused`, and `failed`, with HTTP status only when the web path produced a
response and a separate JSON-RPC error code when available. The library's
`correlationId` joins the Command record to its RPC audit session;
`invocationId` joins other records from the same invocation. App-owned
admission refusals use the same event with a bounded gate and no audit
session. Unrecognized Command errors become the library's generic
`command-failed` error. Older `workdown.rpc.*` records retain their meaning.

The retry consumer emits a terminal record in Forge logs, subject to log level
and sink availability. The consumer records
`retry-requested` when returning a native Forge retry directive and `failed`
when it throws; `completed` means it returned normally without requesting a
retry, not that every job step succeeded. A thrown failure can include a fixed
`exceptionKind` label in Development and Staging, based only on the Forge
runtime environment type. Production and unknown environments never include
it, regardless of `LOG_LEVEL`. These records exclude payloads, retry data, raw
exception text, and stacks in every environment.

Scout diagnostics (`workdown.scout.failed`, `workdown.logs.read-failed`)
and `workdown.connection.phase-inconsistent`
(see [lifecycle phase](peer-connection.md#lifecycle-phase)) are console-only.
They do not include Action inputs, user or site IDs, or raw exception text.
The Scout **Read Operational logs** Action is fixed to Operational; see
[Scout Site Admin diagnostic Actions](forge-entry-points.md#scout-site-admin-diagnostic-actions).

For a safe demonstration, run
`npm test -- test/peer-connection/connection-operational.test.ts`.
The two simulated installations show pending import, intermediate acceptance,
and confirmed readiness, including a lost reply that leaves the Destination
unconfirmed. The wizard test reads the resulting invitation trace through the
Site Admin resolver and checks denial for a non-admin. No installed two-site
behavior is verified by these tests.

## Jira refresh recovery diagnostics

Each newly queued recovery job carries its own opaque correlation ID, reused on
retry; it is not an authorization input. Older jobs still run but have no
correlated events. A Subject lookup recovery can fan out to individual
registrations, each with its own ID. No Jira issue IDs, job payloads, or raw
errors are stored. Required audit is unchanged.

Run `npm test -- test/adapters/jira/jira-budget-integration.test.ts` to
demonstrate the trace through the local Site Admin resolver. This does not
verify installed Forge queue behavior.

## Background diagnostics

Before this extension, the stored allowlist covered publication detail and
summary, connection setup, and Jira refresh. Delivery disposition and most
retry-consumer decisions were never emitted; general Jira invocation summaries,
retry invocation summaries, and adapter Graph diagnostics went only to Forge
console. Publication summaries collapsed retry, failure, and storage outcomes
into success/failure, and first-come capture could drop a later failure. Readback
continues to validate the stored schema and discard invalid or expired rows.

`workdown.background` records the stage, outcome, and when known an attempt,
fixed reason, or numeric dependency HTTP status. For exchange stages,
`acknowledged` means the remote operation reported acceptance; `succeeded`,
`retrying`, `failed`, `disabled`, `exhausted`, and `retry-delay-unsupported`
describe persisted stage state. `storage-conflict` and `storage-failed` mean
that a state write was not confirmed, not that remote effects did not occur.
Graph acknowledgement is not proof of Search visibility or Automation completion.
`queued` means Forge acknowledged the push; `enqueue-unconfirmed` does not prove
that no job exists. `retry-requested` means the consumer returned a native retry
request. Neither scheduling result guarantees execution. Ordinary skipped work
is informational; transient degradation is a warning, and terminal or unexpected
failures are errors. Capture is still bounded to five records, 2 KiB per record
and 10 KiB total. When full, higher-priority records replace the oldest
lowest-priority record: errors, warnings, terminal/queued milestones, then
routine progress. Equal priorities do not displace each other.

Invocation IDs are opaque app-generated UUIDs. Exchange queue acknowledgements
and resulting invocations share an app-minted per-job correlation UUID, separate
from the invocation ID. Jira refresh retains its existing correlated recovery
records. Missing or invalid job correlation does not affect execution. Neither
ID is an authority, resource identifier, or stable work key; separate jobs and
unsupported handoffs cannot necessarily be joined. No new resource identity,
provider trace ID, credential fingerprint, payload, or raw exception is stored.
Unknown causes remain unknown. Generic command-completion events, other queue
families without a causal token, and detailed maintainer diagnostics are not
covered by this stored trace. Console remains available as a separate fallback,
not a substitute for missing records. The seven-day best-effort log still has
no delivery guarantee and does not change required audit.

To reproduce the exchange trace locally, run
`npm test -- test/adapters/jira/jira-budget-integration.test.ts`.
The Site Admin fixture sees a transient ingestion failure turn into durable
retry intent. On one path enqueue is unconfirmed; on another the queue record
and execution join by correlation and the second attempt succeeds. Query the
same correlation in the existing Operational reader and open event details to
inspect the attempt and invocation ID. This is local evidence only; it does not
verify deployment, remote side effects, queue delivery, or Search visibility.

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
[reference]: ../docs/reference/logs.md
[limits]: ../docs/reference/limits.md#logs
