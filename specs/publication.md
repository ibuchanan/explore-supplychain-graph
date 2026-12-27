# Publication and destination actions

<!-- cspell:words Workdown Frontmatter Rovo -->

[`src/publication/`][source] advances Destination stages, projects retained
Workdown, and dispatches notifications. The [Teamwork Graph adapter][graph]
uses the local graph connector. [Exchange][exchange] owns retention and retry
policy; [Peer Connection][peer] owns who can deliver to the Destination.

The operator-visible behavior is in
[Publication and Automation][reference]: what each piece of evidence proves,
the graph projection and object ID, connector replacement, the webhook
notification and its payload, the **Read received Workdown** action, and the
**Received Workdown** viewer. This file keeps the implementation obligations.

## Graph projection and acknowledgment

Publication advances only for a matching accepted object without rejection,
and a fenced update prevents a stale acknowledgment replacing newer state. Use
the same scoped external ID for ingest and withdrawal; the mapping is
implemented in [`publication.ts`][publisher]. No backfill rewrites existing Bug
links. [Installed loopback evidence][evidence] covers acknowledgment and
manual Rovo Search, not all sites or worst-case payloads.

## Connector replacement

A trusted Forge connector callback queues a bounded scan for the active
installation binding. The worker enumerates incoming Peer Connections through
Destination withdrawal inventory and development loopback through Source
registrations. Before re-ingesting, it checks that the binding and Connection
are still eligible and the current retained sequence is already published.
The retained connector and sequence identify the last acknowledged Graph
projection. Acknowledgment on a previous connector does not suppress replay
into a replacement. Legacy rows with no connector acknowledgment can be
replayed. Replay updates projection metadata only.

## Destination Automation

`publication.published` is an internal notification, not a Forge App Event.
The RPC library builds and validates the notification against the OpenRPC
catalog before dispatch to local handlers. Invalid payloads do not reach
handlers and stop the notification stage as a validation failure. The app
classifies handler failures and owns retries and deduplication; notification
failure does not undo acknowledged ingestion.
A rule that needs the content must separately authenticate a Destination-local
`document.get` and check its actual sequence. The rule owns duplicate-effect
handling. See the [direct smoke-test evidence][automation]; Forge-to-Automation
delivery was not verified by that test. The webhook form's design constraints
are in the [Automation webhook UI record][webhook-ui], and the viewer's in the
[Received Bug viewer UI record][viewer-ui].

## Reuse question

A small acknowledgment validator or connector adapter might be reusable for
other graph producers. First compare different producers' object identity,
accepted-object, and deletion rules. Keep the Workdown projection, connector
binding, and recipient rule policy out of a generic adapter. Moving the whole
stage machine would also move Exchange ordering and retry assumptions; keep it
local unless another workflow needs and can test those same guarantees.

[source]: ../src/publication/
[graph]: ../src/adapters/twg/
[publisher]: ../src/publication/publication.ts
[exchange]: exchange.md
[peer]: peer-connection.md
[reference]: ../docs/reference/publication-and-automation.md
[evidence]: evidence/publication.md#publication-and-rovo-search-verified--2026-11-19
[automation]: evidence/publication.md#destination-automation-webhook--2026-12-03
[webhook-ui]: design-history/automation-webhook-ui-spec.md
[viewer-ui]: design-history/received-workdown-viewer-ui-spec.md
