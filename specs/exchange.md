# Exchange lifecycle

<!-- cspell:words Workdown Jira Command -->

[`src/exchange/exchange-commands.ts`][orchestration],
[`src/exchange/exchange-storage.ts`][storage],
and [`src/exchange/`][lifecycle] own candidate generation, retention,
registration, and withdrawal. [`src/exchange/retry.ts`][retry] and the Forge consumer
implement stage retries. [OpenRPC][rpc] defines Command shapes;
[Peer Connection][peer] defines remote trust and [Publication][publication]
defines downstream acknowledgment.

## Start, retain, and read

- Start requires current Source Project Admin authority and caller-scoped
  export. Failed generation leaves the last successful candidate intact.
  Loopback is Development-only; an unavailable real peer never falls back to
  loopback.
- The document identity is the stable source ARI, scoped by Connection and
  installation. Source and Destination records are distinct. Exact byte equality
  reuses its sequence; changed bytes advance it under conditional storage.
  Retries reuse the original bytes and sequence, rather than exporting again.
- Destination retention is latest-only. Stale input acknowledges the newer
  retained sequence; identical duplicates are safe; same sequence with
  different bytes is rejected. Chunked storage and validation prevent mixed
  versions being returned. Acceptance means durable retention, not indexing.
- `document.get` reads the retained snapshot under Destination-local authority,
  without consulting Source Jira. See [destination visibility][visibility].

## Refresh

A Jira issue-update event selects only a registered Epic whose identity matches
that event. It checks the loopback and outgoing Connection inventory for that
exact Subject, without querying other Subjects' registrations. Existing
registration keys remain valid; no backfill is required. Event selection still
scales with the number of Connections, not the number of registered Subjects.
A transient registry lookup or Jira Source read failure can schedule recovery
on the existing Forge queue. Registry recovery repeats the Subject lookup;
Source read recovery looks up only the affected Connection and Subject. Each has
up to three recovery attempts after the initial failure. Source read recovery
honors supported Jira `Retry-After` guidance. Recovery and terminal outcomes
appear in sanitized Forge logs. A missing registration, revoked Connection,
or authorization denial stops the affected refresh. Delivery, ingestion, and
notification keep their own retry paths. Both refresh and delivery retry use
the current sharing principal; Exchange rechecks that principal's Subject
authority.
Child-only changes do not trigger refresh. An explicit authorized start also
regenerates the snapshot; export alone does not. No scheduled refresh,
source-Epic deletion handling, or reconciliation sweep is provided. See the
[installed Jira event record][events] for the tested scenario and limits.

## Retries and status

- The first delivery attempt is synchronous on `exchange.start`. Ingestion and
  notification have independent progress. Later attempts use the Forge-native
  consumer; Exchange stage events carry references, not bytes or credentials.
- One initial attempt and three intended retries per stage or target. Backoff
  uses 5, 15, and 45 seconds with independent 0.8–1.2 jitter, rounded up.
  Transient failures or uncertain acknowledgments may retry; authorization
  and validation failures stop. Honor valid provider `Retry-After` guidance
  at least as long as computed backoff. A delay above 900 seconds records
  `retry-delay-unsupported`, even on the last attempt; do not retry early.
- Repeating unchanged content does not reset backoff or terminal stages. New
  canonical bytes create a new target and preserve prior success information.
  Sequence and revision fences protect commits, not external calls already sent.
- Status reads are read-only local snapshots, not peer probes or worker liveness
  checks. Unknown legacy progress stays unknown. Expose safe failure categories,
  not raw response bodies, credentials, endpoints, or exceptions.
- Storage and enqueue are not atomic. A gap or event expiry can strand work.
  Duplicate attempts must remain safe; neither exactly-once delivery nor a
  hard cap on actual network calls is guaranteed. Installed fault and retry
  timing were not verified; see [retry evidence][retry-evidence].

## Withdrawal

Local revocation of an incoming Connection commits a tombstone and cleanup
obligation together. It blocks reads and new receipts there before cleanup;
a peer acknowledgment establishes revocation, not cleanup. An unreachable
peer may remain unaware. Withdrawal reports storage and graph stages
separately. A stage is `not-required` only when its inventory is complete and
it has no targets. The Destination records the inventory with retention
and journals the actual connector before ingestion, so withdrawal targets its
own content chunks and each recorded connector/object pair. Older inventories
may be incomplete; clean known targets but report `unknown` when coverage
cannot be established. A delete acknowledgment is insufficient if an
in-flight ingestion might still recreate the object. Retry deletion within
policy and report exhaustion rather than declaring success when uncertain.
Withdrawal never reports `running`: one queued worker runs per Connection and
persists only its outcome, so an interrupted run stays `pending` or `retrying`.
Withdrawal cannot recall exports, undo Automation, or promise instant Search
removal. The [historical deletion experiment][evidence] does not verify
installed withdrawal.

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
[visibility]: adr/0001-unrestricted-destination-visibility.md
[events]: evidence/jira-events.md
[retry-evidence]: evidence/publication.md#native-retry-implementation--2026-11-20
[evidence]: evidence/publication.md#ticket-42-disposable-object-deletion-probe
