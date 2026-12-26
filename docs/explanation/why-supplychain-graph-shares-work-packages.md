# How Supplychain Graph supports cross-site Bug traceability

<!-- cspell:words Supplychain Workdown Frontmatter Rovo Xray -->

Imagine a supplier's test on **Green** finds a defect that could block a
manufacturer's integration gate on **Blue**. Green needs to keep the original
Bug and its test evidence. Blue needs enough information to assess impact,
assign follow-up, and tell Green what it found. Neither team needs to give the
other access to its Jira projects.

Supplychain Graph gives Blue a **versioned, read-only copy of approved Bug
context**. It lets Blue trace local follow-up to a specific Green Bug and
received version. That is one part of [Test Traceability][requirements]. It
is not an end-to-end Xray trace from requirement to test, run, defect, fix,
and retest, and it is not proof of compliance.

## Follow one Bug from Green to Blue

1. **Authorize the route.** The app is installed independently on both sites.
   Two Site Admins approve a directional [Peer Connection][connection] from
   Green to Blue. It authorizes delivery between those installations, not
   access to Green Jira. The Destination's Teamwork Graph connector is a
   separate, local binding that makes received content discoverable. The
   [connection guide][setup] covers both.
2. **Choose what can leave Green.** A Green Project Admin opts an eligible
   company-managed project into [Workdown Bug sharing][bug-sharing] for one
   ready outgoing connection. Turning it on queues existing eligible Bugs;
   subsequent Jira create and update events can refresh them. Background work
   rechecks the enabling admin's authority and the Bug's eligibility. A Bug
   with issue-level security, uncertain eligibility, or an incomplete required
   read is not shared. This is a project-level decision, not approval of each
   individual Bug as it arrives.
3. **Send a versioned snapshot.** The [Bug profile][bug-profile] produces one
   standalone Workdown document: Markdown with YAML Frontmatter, described in
   the [Workdown format][format]. The app
   sends it through the Exchange, and Blue retains the latest accepted
   version. Changed Workdown advances the sequence; identical content does
   not create a new version. The original issue remains on Green.
4. **Publish and find it on Blue.** Blue publishes the retained Workdown to
   Teamwork Graph, which makes the document eligible for discovery in
   [Rovo Search][search]. New peer Bug publications use a Blue-local viewer
   link. The [viewer][viewer] reads the latest retained copy under Blue
   permissions and keeps **Open issue on Source site**, which opens Green,
   separate. Existing results are not backfilled just to change their links. The
   viewer path is locally tested; live Search click-through remains a pilot
   check.
5. **Decide and act on Blue.** A recipient can inspect the viewer or ask
   [SCG Scout][scout] about a retained copy using the exact incoming connection
   ID and document ARI. Blue can also configure an optional
   [Jira Automation webhook][automation] on the incoming connection. After
   graph acknowledgment, the webhook sends `connection`, `document`, and
   `updateSequenceNumber`, not the Bug body. A rule can read the content using
   the Blue-local **Read received Workdown** action. The rule, not Workdown,
   owns any local issue creation, routing, field mapping, or duplicate handling.

**Disclosure is a separate decision from delivery.** Source authorization
controls what can leave Green. Once shared, the document is visible within
Blue's workspace boundary; Green Jira permissions are not mirrored. The
allowlist limits fields, not what people write in those fields. It does not
redact sensitive descriptions. If only a narrower group on Blue may see the
Bug, this design is not a fit. See the [disclosure][disclosure] and
[visibility][visibility] decisions.

## What the Bug snapshot can and cannot trace

| Traceability need                    | What the app provides today                                                                                                                                                                                                                                          |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Identify the original defect         | `source_id` is the stable Green Jira issue ARI and is also the receipt's `document` value. The current Jira key and browse URL are human-facing references, not the correlation key or a grant of access.                                                            |
| Know which snapshot Blue used        | `connection` and `document` identify the received copy. The retained `updateSequenceNumber` identifies the version read; it can be newer than the notified or indexed version. The source modification time describes the Green Jira issue, not Blue's receipt time. |
| Understand and triage the defect     | The snapshot carries title, description, source status, priority, and source modification time when present. Blue decides what source status or priority means for its own workflow. A source status of Done is not proof of a fix or a passing retest.              |
| Preserve a link from local follow-up | A Blue-owned rule or recipient can record the receipt identifiers and processed sequence on local follow-up. The app does not create that follow-up or preserve a full archive of past versions; a later viewer read returns the latest retained copy.               |
| Reconstruct test evidence            | The Bug does not carry assignee, comments, attachments, custom fields, or relationships to requirements, Xray test runs, execution evidence, or retests. Those links and evidence must be maintained separately.                                                     |

For example, Blue could route the received Bug for integration triage and
record which sequence triggered that action. If Blue reproduces the defect
or verifies a fix, that result should go back to Green through an agreed
handoff so Green can record it against the appropriate test evidence. Blue's
internal assignment changes need not go back. The incoming connection does
not write to the original Green Bug. A separate Blue → Green Peer Connection
can share a separately eligible document, not patch the original issue or
attach a test result to an Xray run.

## What each checkpoint proves

| Checkpoint               | Evidence and limits                                                                                                                                                                            |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Retention**            | Blue accepted and stored a sequence. An authorized `document.get` can read it even if publication has not succeeded.                                                                           |
| **Publication**          | Teamwork Graph acknowledged ingestion of that sequence. This does not prove that Search has indexed it.                                                                                        |
| **Discovery and access** | A real Blue recipient can find the Document in Rovo Search and open it. Finding it and opening the Blue viewer are separate checks.                                                            |
| **Local action**         | Automation run history and the actual Blue effect show what the rule did. Webhook HTTP success alone does not. Use the sequence actually read and design for duplicate or stale notifications. |
| **Return of evidence**   | Green separately records the verification outcome against the relevant test or run. Nothing about receipt, indexing, or a Blue issue proves that this happened.                                |

[Publication and Automation][evidence] lists the status fields behind each
checkpoint, and [Exchange lifecycle][status] shows which site can read them.

[Operational Logs][logs] help diagnose connection setup and publication
stages, but they are not a receipt ledger and do not provide the Bug's document
ARI and sequence. For those, use the viewer, the retained read, or captured
webhook evidence as appropriate. Bounded retries help with transient failures;
there is no scheduled reconciliation. Turning off Bug sharing stops new work
on that route but does not recall copies. Revocation and [withdrawal][withdrawal]
can block access and clean up app-managed copies, but cannot take back exports
or undo Automation effects.

## How the other features fit

- **Epic sharing** answers a broader planning question: a Project Admin
  explicitly shares one Epic with selected direct-child context. It is not a
  prerequisite for a Bug to cross sites. Epic Search links still lead to the
  source Epic, and child-only edits do not trigger Epic refresh. To try it on
  one site, follow [Publish your first Workdown][first-workdown].
- **Standalone exports** let a caller preview eligible Jira Workdown without
  sending anything. The Test, Test Set, Test Plan, and Test Execution profiles
  are [export-only][test-profiles]; they do not carry Xray-specific records,
  traverse traceability relationships, or join the sharing pipeline.
- **Setup and diagnostic tools** serve different roles. Workdown admin manages
  connections and exposes local logs; Scout can guide setup or read authorized
  local information. Neither tool replaces the recipient view, runs Blue's
  rule, or establishes a test trace between sites. See
  [Roles and surfaces][roles] and [SCG Scout Actions][scout-actions].

This explains the choice of a document over issue synchronization. A shared
snapshot lets each team keep its Jira workflow and authority while agreeing
on the defect and version under discussion. Full synchronization might suit
teams that require corresponding editable issues, but it would also require
field mappings, permission rules, and conflict handling. Workdown deliberately
leaves those decisions with the teams.

[Development evidence][verification] covers loopback Publication and manual
Epic discovery. Local tests exercise the peer Bug delivery and viewer paths,
not the entire live workflow. Use the [two-site pilot][pilot] to verify what
Blue can actually find, read, and act on. Evaluate the separate return of
test evidence before making any claim about end-to-end traceability.

[requirements]: ../../specs/test-traceability.md
[connection]: ../reference/peer-connections.md
[bug-sharing]: ../reference/exchange-lifecycle.md#start-sharing
[bug-profile]: ../reference/workdown-profiles.md#bug-profile-jira-bug
[viewer]: ../how-to/inspect-a-received-bug-workdown.md
[scout]: ../how-to/get-started-with-scg-scout.md#read-received-workdown
[automation]: ../how-to/configure-a-destination-automation-webhook.md
[disclosure]: ../../specs/adr/0002-workdown-disclosure-boundary.md
[visibility]: ../../specs/adr/0001-unrestricted-destination-visibility.md
[logs]: ../reference/logs.md
[withdrawal]: ../reference/exchange-lifecycle.md#withdrawal
[test-profiles]: ../reference/workdown-profiles.md#test-work-item-profiles
[verification]: ../../specs/evidence/publication.md
[pilot]: ../how-to/evaluate-a-two-site-workdown-pilot.md
[setup]: ../how-to/set-up-a-workdown-connection.md
[format]: ../reference/workdown-format.md
[search]: ../how-to/find-a-published-workdown-in-rovo-search.md
[evidence]: ../reference/publication-and-automation.md
[status]: ../reference/exchange-lifecycle.md#status-by-site
[first-workdown]: ../tutorials/publish-your-first-workdown.md
[roles]: ../reference/roles-and-surfaces.md
[scout-actions]: ../reference/scout-actions.md
