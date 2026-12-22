# Publication and destination actions

<!-- cspell:words Workdown Frontmatter Rovo -->

[`src/publication/`][source] advances Destination stages, projects retained
Workdown, and dispatches notifications. The [Teamwork Graph adapter][graph]
uses the local graph connector. [Exchange][exchange] owns retention and retry
policy; [Peer Connection][peer] owns who can deliver to the Destination.

## Graph projection and acknowledgment

Submit the canonical Workdown, including Frontmatter, as an
`atlassian:document` with `mimeType: text/plain`. Publication advances only
for a matching accepted object without rejection, and a fenced update prevents
a stale acknowledgment replacing newer state. A retained version stays
readable when Publication fails. Use the same scoped external ID for ingest
and withdrawal; the mapping is implemented in [`publication.ts`][publisher].

Destination workspace visibility is intentionally unrestricted within its
access boundary; there is no Source Jira permission mirroring. New peer Bug
Publications link to the [Destination viewer][viewer]; Epics keep their Source
links. No backfill rewrites existing Bug links. A graph acknowledgment does
not establish Search visibility, exact downstream byte retention, or
structured Frontmatter indexing.
[Installed loopback evidence][evidence] covers acknowledgment and manual Rovo
Search, not all sites or worst-case payloads.

## Connector replacement

A trusted Forge connector callback queues a bounded scan for the active
installation binding. The worker enumerates incoming Peer Connections through
Destination withdrawal inventory and development loopback through Source
registrations. Before re-ingesting, it checks that the binding and Connection
are still eligible and the current retained sequence is already published.
A newer, unacknowledged retained version remains on the normal Publication
path; replay does not restore stale versions.

The retained connector and sequence identify the last acknowledged Graph
projection. Acknowledgment on a previous connector does not suppress replay
into a replacement. Legacy rows with no connector acknowledgment can be
replayed. Replay updates projection metadata only: it does not change the
Publication sequence or send a Publication notification. Search visibility
still requires separate verification.

## Destination Automation

`publication.published` is an internal notification, not a Forge App Event.
A Destination Site Admin can configure a Jira Automation incoming webhook per
active incoming Peer Connection. Loopback never sends it. The payload is only
`connection`, `document`, and `updateSequenceNumber`; an HTTP acknowledgment
is not proof of rule execution or story creation. A rule that needs the content
must separately authenticate a Destination-local `document.get` and check its
actual sequence, which may be newer than the notified one.

Notification retries do not repeat ingestion. Removing the configuration
can disable outstanding notification delivery; replacing it does not replay
old Publications. A pending older notification blocks newer Publication
acknowledgment, including after terminal failure. The rule owns duplicate-effect
handling. See the [webhook configuration guide][automation-setup] and the
[direct smoke-test evidence][automation]; Forge-to-Automation delivery was not
verified by that test.

## Reuse question

A small acknowledgment validator or connector adapter might be reusable for
other graph producers. First compare different producers' object identity,
accepted-object, and deletion rules. Keep the Workdown projection, connector
binding, and recipient rule policy out of a generic adapter. Moving the whole
stage machine would also move Exchange ordering and retry assumptions; keep it
local unless another workflow needs and can test those same guarantees.

[viewer]: received-workdown-viewer/UI_SPEC.md
[source]: ../src/publication/
[graph]: ../src/adapters/twg/
[publisher]: ../src/publication/publication.ts
[exchange]: exchange.md
[peer]: peer-connection.md
[evidence]: evidence/publication.md#publication-and-rovo-search-verified--2026-11-19
[automation-setup]: ../docs/how-to/configure-a-destination-automation-webhook.md
[automation]: evidence/publication.md#destination-automation-webhook--2026-12-03
