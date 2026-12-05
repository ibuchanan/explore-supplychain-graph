# Why Supplychain Graph shares work packages, not Jira projects

<!-- cspell:words Supplychain supplychain Workdown Frontmatter Rovo -->

Two companies can be accountable for the same delivery without working in the
same Jira site. A manufacturer and a supplier might need to agree on a component
interface before either commits to building it. Each team needs enough context
from the other to act, but neither needs the other's entire backlog, workflow, or
access model. Supplychain Graph explores whether sharing an approved work
package is enough to coordinate that work.

## Why exchange a document instead of synchronizing issues?

Email, spreadsheets, and manual exports are easy to start, but the recipient
has to work out which copy is current and what changed. Field-by-field sync can
be the right choice when both sides need to edit corresponding records. It also
requires the two sides to agree on mappings, permissions, and what to do when
workflows change or updates conflict. Consolidating both teams onto one site
would avoid some sync problems but would change who operates the shared system.

Supplychain Graph takes a different approach: **share the context the partner
needs, not the Jira state the source team uses to manage it.** For example, an
Epic can carry the interface decision in its description, with an approved date
and titles of relevant child work. The recipient can use that context to plan
its own work without matching the source team's statuses, project hierarchy,
or field IDs. In return for that independence, the recipient gets a read-only
snapshot, not a way to update the source or a complete view of its progress.

## Two decisions: which site can receive, and what it receives

One Forge app is installed independently on each site. A **Peer Connection**
lets two Site Admins authorize delivery in one direction. Agreement from both
sides does not grant two-way sharing: sending in reverse needs a separate
Connection. The design has no shared customer-data store or central Forge Remote
coordinator. Each installation keeps its own records and enforces its side of
the relationship. See the [Peer Connection security decision][peer-security]
for how the app binds trust to the selected installations.

A Source Project Admin then decides which Epic to share. An **Exchange** shares
that Epic as one versioned **Workdown** document: Markdown with YAML Frontmatter
and a fixed Jira disclosure profile. The profile includes selected Epic context
and eligible direct-child title snapshots, not arbitrary fields, comments,
attachments, or linked issues. If a required read cannot be completed, the app
fails the candidate rather than sharing a partial result. The Destination
neither approves each Epic separately nor needs to pair it with a local Epic.
This keeps the agreement reusable without making every Source Epic shareable by
default.

**Source access checks and Destination visibility are different controls.**
Source authority governs whether an Epic can be shared. At the Destination,
Teamwork Graph does not replicate Source Jira permissions; the indexed document
is unrestricted within the Destination workspace's access boundary. The field
allowlist limits what leaves the Source but does not redact sensitive text in
allowed fields. If the intended audience is narrower than the Destination
workspace, this Explore design is not a fit. See the [visibility][visibility]
and [disclosure][disclosure] decisions.

## What the receiving team can rely on

Forge handles authorization, Exchange state, delivery, and local retention.
Teamwork Graph makes retained content available for discovery through a local
graph connector; Rovo Search is a way to find the resulting document, not a
query against the Source Jira site. Keeping these roles separate makes it
possible to tell where an update stopped:

| Milestone        | What it establishes                                                                                                                                                                                                                        |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Retention**    | The Destination has accepted and stored a document sequence. An authorized Destination-local `document.get` can read the latest retained version without Source access.                                                                    |
| **Publication**  | Teamwork Graph has acknowledged ingestion for that sequence. A retained update can be ahead of the published sequence.                                                                                                                     |
| **Discovery**    | A recipient can find the published document in Search. A graph acknowledgment does not establish when it will appear. The result links to the Source Epic as provenance, not to a Destination viewer.                                      |
| **Local action** | An optional Destination-owned Jira Automation rule can act on a Publication. A webhook response does not show that the rule ran or created anything. The app does not decide which project receives the work or write a Jira issue itself. |

Only updates to the shared Epic trigger automatic refresh. Child-only changes
can remain stale until the next Epic update or an explicit Exchange start.
Bounded retries help with transient failures; they are not a delivery guarantee
or a periodic reconciliation job. Revocation blocks access and new delivery on
a side once recorded there; withdrawal of app-managed copies is separate. It
cannot recall exports or undo completed Automation actions. See the
[withdrawal design][withdrawal] for what cleanup status actually means.

## What Explore has and hasn't shown

The original design explored one Source Epic paired with a receiving Epic and
presented in a panel. Explore tests a different choice: can a reusable,
one-way Connection and a searchable Workdown give the recipient enough context
without a paired Epic or a shared workflow? The [package specs][spec]
and repository decisions describe this implementation; the earlier design is
useful for understanding how the question changed, not for setting up the app.

- **Observed on one development installation:** loopback Publication and manual
  Rovo Search discovery. This shows the local publication path, not delivery to
  another company.
- **Implemented, not verified end to end:** authenticated peer delivery, off by
  default, and the optional Destination Automation webhook. Local tests do not
  establish live two-site transfer, rule execution, or story creation.
- **Still to learn:** whether the package is useful without full sync; whether
  both sides accept the audience, onboarding effort, and failure handling; and
  whether the workflow saves enough manual reconciliation to repeat it. One
  successful transfer would not establish production support or readiness.

Use the [verification record][verification] for the evidence and its limits,
or the [acceptance checklist][acceptance] to evaluate those questions in an
approved session.

[peer-security]: ../../specs/adr/0003-directional-peer-connection-security.md
[visibility]: ../../specs/adr/0001-unrestricted-destination-visibility.md
[disclosure]: ../../specs/adr/0002-workdown-disclosure-boundary.md
[withdrawal]: ../../specs/exchange.md#withdrawal
[spec]: ../../specs/README.md
[verification]: ../../specs/evidence/publication.md
[acceptance]: ../how-to/evaluate-a-shared-workdown-artifact.md
