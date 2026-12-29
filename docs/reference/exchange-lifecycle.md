# Exchange lifecycle

<!-- cspell:words Workdown -->

An **Exchange** shares one Jira work item, the **Subject**, from a Source to a
Destination over one [Peer Connection](peer-connections.md). The Source
generates Workdown, delivers it, and records progress. The Destination keeps
the latest copy and publishes it locally; see
[Publication and Automation](publication-and-automation.md). Each site records
only its own progress.

## Start sharing

There are two ways to start sharing:

| Route               | Subject                           | Who                                   | Where                                                                                                        |
| ------------------- | --------------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Epic Exchange       | One `jira-epic` work item         | A Project Admin of the Epic's project | `exchange.start` on the Source's Development JSON-RPC endpoint. There is no admin UI or Scout Action for it. |
| Project Bug sharing | Every eligible Bug in one project | A Project Admin of that project       | **Project settings → Workdown Bug sharing** on the Source                                                    |

Both routes need a **Ready** outgoing Peer Connection. Neither needs approval,
a project, or an Epic on the Destination. Content generation uses the same
caller-scoped reads and [profile rules](workdown-profiles.md) as a preview.

- **Epic Exchange.** `exchange.start` takes `connection`, `issue`, and an
  explicit `profile: jira-epic`, unlike the issue-only preview. The Connection
  and the Epic's identity name one Exchange and one document. Repeating
  `exchange.start` never creates a second Exchange; it regenerates the
  Workdown and tries delivery again. Success
  means the Destination durably holds that version or a newer one. It does
  not mean ingestion, Search visibility, or a notification.
- **Project Bug sharing.** Saving a Connector shares all eligible Bugs in the
  project, including existing ones, in bounded pages. Later Bug creates and
  updates are shared as they happen. The saving Project Admin is the sharing
  principal; their Project Admin authority and issue access are rechecked, and
  sharing stops if they lose it. Changing the Connector or choosing **Off**
  stops future sends on the old route but does not withdraw copies already
  delivered. A saved setting is not proof of delivery or indexing.

A failed generation leaves the last successful version in place. After
generation succeeds, a failed or uncertain delivery may still leave the
Destination holding the new version; an error is not a rollback.

## Versions and retention

- Each document is identified by its Subject's ARI, scoped by Connection. The
  Source and Destination keep separate records.
- A sequence number (`updateSequenceNumber`) increases only when the canonical
  Workdown bytes change. Identical content keeps its sequence. Retries resend
  the original bytes and sequence instead of exporting again.
- The Destination keeps only the latest version. An older delivery is
  acknowledged with the newer sequence it already holds; an identical
  duplicate is safe; the same sequence with different bytes is rejected.
- Acceptance by the Destination means durable retention, not indexing.
- `document.get`, the **Received Workdown** viewer, Scout's **Read Received
  Workdown**, and the Automation **Read received Workdown** action all read
  the retained copy with the Destination's own access. They never contact the
  Source. Shared Workdown is visible to every authenticated user within the
  Destination site's access boundary; Source Jira permissions do not carry
  over.

## Refresh after Jira changes

Jira issue create and update events refresh shared content:

- An update to a registered Epic itself regenerates and redelivers its
  Workdown for each Connection it is shared on.
- **A change only to a child does not refresh the Epic.** The Epic's Children
  table updates the next time the Epic changes or an authorized
  `exchange.start` runs again. A preview never refreshes anything.
- Bug creates and updates in a project with Bug sharing on are queued for that
  project's route.
- A transient registry lookup or Jira read failure is retried up to
  [three times](limits.md#delivery-and-retries), honoring Jira `Retry-After`.
  A missing registration, revoked Connection, or lost authorization stops the
  refresh.

There is no scheduled refresh, reconciliation sweep, or handling for a
deleted Source Epic. The
[Search guide](../how-to/find-a-published-workdown-in-rovo-search.md#freshness-of-included-children)
explains how freshness looks to a reader.

## Retries and stage status

Delivery, ingestion, notification, and each withdrawal stage retry
independently. The first delivery attempt runs during `exchange.start`; later
attempts run on a Forge queue. Retry counts and backoff are in
[Limits](limits.md#delivery-and-retries).

- Transient failures and uncertain acknowledgments may retry.
  `authorization` and `validation` failures stop immediately.
- Repeating unchanged content does not reset backoff or restart a finished
  stage, except when Source delivery stopped with `local-authority-lost`.
  That means the registered account no longer had Project Admin authority
  when the queued delivery checked it. A current Project Admin can run
  `exchange.start` again to make a fresh attempt at the same sequence.
  This does not restart a delivery stopped by a peer refusal or lost route.
  Older `authorization` failures cannot be distinguished and are not restarted.
  New content starts a new target and keeps the last success.
- Delivery is at least once. Exactly-once delivery and a hard cap on network
  calls are not guaranteed. If the Destination retains a peer delivery but
  cannot queue ingestion, a redelivery can queue ingestion for the latest
  retained version without changing the receipt. This preserves backoff and
  does not restart a stopped stage. Without a redelivery, work can still remain
  `pending`.

Failure categories are `authorization`, `validation`, `rate-limited`,
`unavailable`, `timeout`, and `unknown`. Only Source delivery can report
`local-authority-lost`.

Each stage reports a status with these fields:

| Field                    | Meaning                                                               |
| ------------------------ | --------------------------------------------------------------------- |
| `state`                  | See the table below.                                                  |
| `sequence`               | The sequence this stage is working on, or `null`.                     |
| `lastSuccessfulSequence` | The last sequence this stage completed. It survives a later failure.  |
| `attempts`               | 0 to 4: the policy attempt number, not a count of network calls.      |
| `lastFailure`            | A safe failure category, or `null` when the stage has not failed.     |
| `nextAttemptAt`          | Earliest planned retry, UTC, or `null`. Not a guarantee that it runs. |

| `state`                   | Meaning                                                                                               |
| ------------------------- | ----------------------------------------------------------------------------------------------------- |
| `idle`                    | Listed in the contract; this release does not report it.                                              |
| `pending`                 | Work is recorded and waiting.                                                                         |
| `running`                 | An attempt was recorded as in progress. Not proof that a worker is alive.                             |
| `retrying`                | An attempt failed and another is planned.                                                             |
| `succeeded`               | The stage completed for `sequence`.                                                                   |
| `failed`                  | A permanent failure stopped the stage.                                                                |
| `exhausted`               | All attempts were used.                                                                               |
| `retry-delay-unsupported` | The provider asked for a delay above 900 seconds, so automatic retry stopped.                         |
| `disabled`                | The stage is turned off rather than failed, for example a notification when no webhook is configured. |
| `unknown`                 | Progress recorded by an older version cannot be determined.                                           |

Status reads are local snapshots. They never probe the other site or a
worker, and they expose safe categories, not raw errors or endpoints.

### Status by site

| Read                                                     | Site and role                                                                    | Returns                                                                                                                                     |
| -------------------------------------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `exchange.status`, Scout **Check Exchange status**       | Source, Project Admin of the Subject's project, on an active outgoing Connection | `preparedSequence` (latest generated version) and `delivery` stage status                                                                   |
| `publication.status`, Scout **Check Publication status** | Destination, any authenticated Jira user, on an active incoming Connection       | `retainedSequence`, `publishedSequence` (last version Teamwork Graph acknowledged, or `null`), `ingestion`, and `notification` stage status |

Neither read proves Search visibility or that an Automation rule ran. To move
from Source evidence to Destination evidence, someone on the Destination
checks Publication there.

## Withdrawal

Revoking an incoming Connection on the Destination starts withdrawal of that
Connection's content. Revocation blocks reads and new deliveries at once;
cleanup follows. A Source-side revocation reaches the Destination through
revocation notification, which can fail if the Destination is unreachable.

`connections.list` reports withdrawal on revoked incoming rows as two stages,
`storage` (retained Workdown in app storage) and `twg` (Teamwork Graph
objects). Each has `state`, `lastFailure`, and `nextAttemptAt`:

| `state`                                          | Meaning                                                                                                                                  |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `pending`, `retrying`                            | Cleanup is outstanding. A run that was interrupted stays here.                                                                           |
| `succeeded`                                      | `storage`: retained content was removed. `twg`: Teamwork Graph acknowledged deletion and no in-flight ingestion can recreate the object. |
| `not-required`                                   | There was provably nothing to remove for this stage.                                                                                     |
| `failed`, `exhausted`, `retry-delay-unsupported` | Cleanup stopped without positive evidence. Treat the content as possibly still present.                                                  |
| `unknown`                                        | The Connection was revoked before withdrawal was tracked, or coverage cannot be established. Known targets are still cleaned.            |

Withdrawal never reports `running`. It removes content from this
Destination's app storage and Teamwork Graph only. It cannot recall exports or
copies people already made, undo Automation actions, or promise how quickly
Search results disappear. Revoking one Connection never removes another
Connection's copy of the same Subject.
