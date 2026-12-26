# Exchange lifecycle

<!-- cspell:words Workdown Jira Command -->

[`src/exchange/exchange-commands.ts`][orchestration],
[`src/exchange/exchange-storage.ts`][storage],
and [`src/exchange/`][lifecycle] own candidate generation, retention,
registration, and withdrawal. [`src/exchange/retry.ts`][retry] and the Forge consumer
implement stage retries. [OpenRPC][rpc] defines Command shapes;
[Peer Connection][peer] defines remote trust and [Publication][publication]
defines downstream acknowledgment.

The operator-visible behavior is in the
[Exchange lifecycle reference][reference]: how sharing starts, versions and
retention, Jira refresh, retry and stage status values, and withdrawal states.
Retry counts and windows are in [Limits][limits]. This file keeps the
implementation obligations behind them.

## Start, retain, and read

- Start requires current Source Project Admin authority and caller-scoped
  export. Loopback is Development-only; an unavailable real peer never falls
  back to loopback.
- The document identity is the stable source ARI, scoped by Connection and
  installation. Changed bytes advance the sequence under conditional storage.
- Chunked storage and validation prevent mixed versions being returned.
- `document.get` reads the retained snapshot under Destination-local authority,
  without consulting Source Jira. See [destination visibility][visibility].

## Refresh

A Jira issue-update event selects only a registered Epic whose identity matches
that event. It checks the loopback and outgoing Connection inventory for that
exact Subject, without querying other Subjects' registrations. Existing
registration keys remain valid; no backfill is required. Event selection still
scales with the number of Connections, not the number of registered Subjects.
Recovery uses the existing Forge queue. Registry recovery repeats the Subject
lookup; Source read recovery looks up only the affected Connection and Subject.
Recovery and terminal outcomes appear in sanitized Forge logs. Delivery,
ingestion, and notification keep their own retry paths. Both refresh and
delivery retry use the current sharing principal; Exchange rechecks that
principal's Subject authority. See the [installed Jira event record][events]
for the tested scenario and limits.

## Retries and status

- Exchange stage events carry references, not bytes or credentials.
- Sequence and revision fences protect commits, not external calls already
  sent.
- Unknown legacy progress stays unknown. Expose safe failure categories, not
  raw response bodies, credentials, endpoints, or exceptions.
- Storage and enqueue are not atomic. A gap or event expiry can strand work.
  Duplicate attempts must remain safe. Installed fault and retry timing were
  not verified; see [retry evidence][retry-evidence].

## Withdrawal

Local revocation of an incoming Connection commits a tombstone and cleanup
obligation together. A peer acknowledgment establishes revocation, not cleanup.
The Destination records the inventory with retention and journals the actual
connector before ingestion, so withdrawal targets its own content chunks and
each recorded connector/object pair. Older inventories may be incomplete; clean
known targets but report `unknown` when coverage cannot be established. A
delete acknowledgment is insufficient if an in-flight ingestion might still
recreate the object. Retry deletion within policy and report exhaustion rather
than declaring success when uncertain. One queued worker runs per Connection
and persists only its outcome, so an interrupted run stays `pending` or
`retrying` and withdrawal never reports `running`. The
[historical deletion experiment][evidence] does not verify installed
withdrawal.

## Reuse question

Could another snapshot producer reuse sequence allocation or retry policy
without taking on Jira principals, Forge queues, custom entities, or the peer
lifecycle fence? Compare a shared pure policy plus storage contract tests with
keeping this orchestration app-local. A storage abstraction must preserve
version consistency, repeat-safe receipts, and revocation races; sharing the
whole lifecycle before a second use case exists would also share those
application policies.

[orchestration]: ../src/exchange/exchange-commands.ts
[storage]: ../src/exchange/exchange-storage.ts
[lifecycle]: ../src/exchange/
[retry]: ../src/exchange/retry.ts
[rpc]: ../src/rpc/openrpc.json
[peer]: peer-connection.md
[publication]: publication.md
[reference]: ../docs/reference/exchange-lifecycle.md
[limits]: ../docs/reference/limits.md#delivery-and-retries
[visibility]: adr/0001-unrestricted-destination-visibility.md
[events]: evidence/jira-events.md
[retry-evidence]: evidence/publication.md#native-retry-implementation--2026-11-20
[evidence]: evidence/publication.md#ticket-42-disposable-object-deletion-probe
