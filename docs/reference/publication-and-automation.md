# Publication and Automation

<!-- cspell:words Workdown Frontmatter Rovo -->

After the Destination retains a Workdown, it publishes it to its own Teamwork
Graph and, if configured, notifies a Jira Automation rule. Each step is
recorded separately on the Destination. For delivery and retention, see
[Exchange lifecycle](exchange-lifecycle.md).

| Evidence                                    | What it proves                                                       | What it does not prove                                            |
| ------------------------------------------- | -------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `retainedSequence`                          | The Destination durably holds this version.                          | Ingestion or Search visibility.                                   |
| `publishedSequence`, `ingestion: succeeded` | Teamwork Graph accepted this version through the Workdown connector. | Search visibility, timing, or indexing of structured Frontmatter. |
| `notification: succeeded`                   | The Automation webhook accepted the request.                         | That the rule ran or had its intended effect.                     |
| A Rovo Search result                        | Readers can find the Workdown.                                       | That it is the latest retained version.                           |

## Teamwork Graph projection

- Each retained Workdown is submitted through the site's **Workdown** graph
  connector as an `atlassian:document` with `mimeType: text/plain`. The
  complete canonical text, including Frontmatter, is the content.
- The connector does not replicate permissions. Published Workdown is
  visible to everyone within the Destination site's access boundary.
- Publication advances only when Teamwork Graph accepts the matching object.
  A stale acknowledgment never replaces newer state. A retained version stays
  readable through `document.get` when Publication fails.
- A Peer Connection's object ID is `workdown:v1:` followed by the lowercase
  SHA-256 digest of the UTF-8 JSON array `[connection, document]`. The same
  Subject shared over two Connections is two separate objects.
- **Bug** results link to the Destination's **Received Workdown** viewer.
  **Epic** results link to the source Epic. Bug Publications made before the
  viewer existed keep their source links until a later normal Publication.

Search may not show a result immediately after ingestion succeeds, and no
indexing time is promised. See
[Find a published Workdown in Rovo
Search](../how-to/find-a-published-workdown-in-rovo-search.md).

## Connector replacement

When the Workdown graph connector is connected again or replaced, the app
queues a bounded replay. For each eligible incoming Peer Connection, and for
Development loopback, it re-ingests the current retained version only if that
version was already published. A newer, unpublished version continues on the
normal Publication path, and replay never restores an older version. Replay
does not change `publishedSequence` or send an Automation notification. Search
visibility after replay still needs a separate check.

## Automation webhook notification

A Destination Site Admin can configure one Jira Automation **Incoming webhook**
per active incoming Peer Connection, in **Workdown admin → Connectors → Peer
Connections → View details → Automation webhook**. Setup steps are in
[Configure a Destination Automation
webhook](../how-to/configure-a-destination-automation-webhook.md).

- **When it is sent:** once per new version, after Teamwork Graph acknowledges
  ingestion. Not for unchanged content, stale or duplicate deliveries,
  rejected ingestion, or a version superseded before acknowledgment.
  Development loopback never sends it.
- **Payload:** only identity, never content.

  ```json
  {
    "connection": "77777777-7777-4777-8777-777777777777",
    "document":
    "ari:cloud:jira:00000000-0000-4000-8000-000000000001:issue/10042",
    "updateSequenceNumber": 12
  }
  ```

  In the rule, these are `{{webhookData.connection}}`,
  `{{webhookData.document}}`, and `{{webhookData.updateSequenceNumber}}`.
- **Delivery is at least once.** Deduplicate on `connection`, `document`, and
  `updateSequenceNumber`. The rule owns duplicate and stale handling.
- **Ordering:** a pending older notification holds back acknowledgment of a
  newer Publication, including after the older one fails terminally.
- Notification retries never repeat ingestion. Removing the configuration can
  stop outstanding notifications. Saving or replacing it never replays earlier
  Publications. Revoking the Connection stops notifications and removes the
  stored URL and secret.
- The webhook status shows only **Configured** or **Not configured**. The URL
  and secret are write-only and never displayed, logged, or returned.
- This is a JSON-RPC notification named `publication.published` sent to the
  webhook. It is not a Forge app event or a native Automation trigger.

## Read received Workdown action

The **Read received Workdown** Jira Automation action reads the latest
retained copy into a rule. It works with any trigger.

| Input                           | Value                                                                              |
| ------------------------------- | ---------------------------------------------------------------------------------- |
| **Incoming Peer Connection ID** | The Destination's incoming Connection ID, for example `{{webhookData.connection}}` |
| **Workdown document ID**        | The document ARI, for example `{{webhookData.document}}`                           |

| Output smart value                                                       | Meaning                                                                |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| `{{fetchedJiraWorkdown.workdown}}`                                       | The exact retained Workdown text                                       |
| `{{fetchedJiraWorkdown.updateSequenceNumber}}`                           | The sequence actually read, which can be newer than the notification's |
| `{{fetchedJiraWorkdown.connection}}`, `{{fetchedJiraWorkdown.document}}` | The identity that was read                                             |

The rule's Automation connection must be backed by an active Destination Jira
user who has granted app consent. No Jira API token or Source access is
needed; the site comes from the installation, not the rule. Only real incoming
Peer Connections work. A failure stops the action step and later rule steps;
it produces no Workdown smart values. If identity verification is temporarily
unavailable, the action reports that it should be tried again later. See
[Command errors](command-errors.md).

## Received Workdown viewer

The Destination's **Received Workdown** Jira page shows a received **Bug**
opened from its Rovo Search result. It shows the title, description, source
key, status, priority, and last-updated time, with **Not provided** for absent
fields. **Automation details** shows the Connection ID, document ARI,
**Latest retained sequence**, and the exact text with **Copy Workdown**. The
separate **Open issue on Source site** link opens the original issue on the
Source, which
may need Source Jira access.

The viewer reads the latest retained copy with the reader's Destination
access and never contacts the Source. It renders only Bugs and never shows a
revoked or withdrawn copy. The loaded version can be newer than the one in
Search or the last webhook. See
[Inspect a received Bug Workdown](../how-to/inspect-a-received-bug-workdown.md).
