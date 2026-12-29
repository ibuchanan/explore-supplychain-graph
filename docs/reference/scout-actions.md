# SCG Scout Actions

<!-- cspell:words Workdown Rovo -->

SCG Scout is the app's Rovo agent in Jira Rovo Chat. Its Actions are
read-only: they never start an Exchange, change a Peer Connection, configure a
webhook, or read Audit logs. Each Action runs the same Command as the rest of
the app, with the caller's own Jira identity from Forge, so the Command's role
check applies. Chat text and model-supplied inputs never confer identity,
site, or authority. Actions only read the current site and never contact the
other Peer Site. To find and enable Scout, see
[Get started with SCG Scout](../how-to/get-started-with-scg-scout.md).

| Action                       | Command                                 | Site and role                                  | Inputs                                                                        |
| ---------------------------- | --------------------------------------- | ---------------------------------------------- | ----------------------------------------------------------------------------- |
| **Read Documentation**       | `docs.read`                             | Any user                                       | `path`: an exact bundled `docs/` path, not a URL                              |
| **Export Workdown**          | `workdown.export`                       | Any user who can read the work item            | `issue`: a local key, numeric ID, or canonical `/browse/KEY` URL on this site |
| **Check Exchange status**    | `exchange.status`                       | Source; Project Admin of the Subject's project | `connection`: outgoing Connection ID; `document`: Subject ARI                 |
| **Check Publication status** | `publication.status`                    | Destination; any authenticated user            | `connection`: incoming Connection ID; `document`: document ARI                |
| **Read Received Workdown**   | `document.get`                          | Destination; any authenticated user            | `connection`: incoming Connection ID; `document`: document ARI                |
| **List Peer Connections**    | `connections.list`                      | This site; Site Admin                          | Optional `limit`, 1–20                                                        |
| **Read Operational logs**    | `logs.list`, always `kind: operational` | This site; Site Admin                          | Optional `correlationId` (Connection ID or trace ID); optional `limit`, 1–20  |

## Results

Every Action returns `{ "ok": false, "code": <number> }` on failure, with codes
from [Command errors](command-errors.md). Success returns:

| Action                       | Success result                                                                                                                                   |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Read Documentation**       | `{ "ok": true, "text": "..." }`: the complete guide text                                                                                         |
| **Export Workdown**          | `{ "ok": true, "workdown": "..." }`: a fresh preview                                                                                             |
| **Check Exchange status**    | `{ "ok": true, "status": { ... } }`: `preparedSequence` and `delivery`                                                                           |
| **Check Publication status** | `{ "ok": true, "status": { ... } }`: `retainedSequence`, `publishedSequence`, `ingestion`, and `notification`                                    |
| **Read Received Workdown**   | `{ "ok": true, ... }` with `connection`, `document`, `updateSequenceNumber`, and the exact retained `workdown` text                              |
| **List Peer Connections**    | `{ "ok": true, "status": { "connections": [...] } }`: summaries as in [Peer Connections](peer-connections.md#fields-returned-by-connectionslist) |
| **Read Operational logs**    | `{ "ok": true, "status": { "events": [...] } }`: recent Operational events, newest first, as in [Logs](logs.md)                                  |

Stage status fields are described in
[Exchange lifecycle](exchange-lifecycle.md#retries-and-stage-status).

## What each Action does and does not show

- **Read Documentation** returns guidance bundled with the installed release.
  It is not evidence of site state. Unknown paths return `-32020`.
- **Export Workdown** takes only `issue`, just like the Development JSON-RPC
  Command. The Command checks that a canonical `/browse/KEY` URL belongs to this
  site before reading the issue, then selects the profile from issue type
  metadata read as the verified caller. A preview is not stored, shared, or
  published, and it is not the copy a Destination received. An error can include
  a `remediation` object; if caller identity verification is temporarily
  unavailable, Scout returns `-32002` with `retry_later`. A denial never confirms
  that the issue exists.
- **Check Exchange status** accepts only an active outgoing Connection. It
  reports what the Source prepared and its recorded delivery, not Publication
  or Search.
- **Check Publication status** reports Destination retention, Teamwork Graph
  ingestion, and notification. It does not prove Search visibility or that an
  Automation rule ran.
- **Read Received Workdown** returns the latest retained copy, which may be
  newer than a Search result or webhook. Received Bugs do not include Jira
  comments. It needs the Destination's own incoming Connection ID and the
  document ARI, not a Source Jira link.
- **List Peer Connections** and **Read Operational logs** never return
  invitation bundles, secrets, or endpoints. A filtered log read scans a
  bounded recent window, so an empty result means "not seen recently", not
  "never happened".

Scout cannot look up a Connection ID or document ARI from a Destination name
or Jira key. Ask the user for the exact reference, or use the IDs shown in
**Workdown admin** or the **Received Workdown** viewer.

## Starting an Exchange

**Start Exchange** is not a Scout Action. Forge does not document a trusted
human-approval signal bound to the exact Epic and Destination, so a Chat reply
cannot authorize sharing. A Source Project Admin starts an Epic Exchange
outside Chat after reviewing the exact selection and the Destination audience.
See [Exchange lifecycle](exchange-lifecycle.md#start-sharing).
