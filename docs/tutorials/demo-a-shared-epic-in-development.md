# Demo flow: from a shared Epic to useful local work

<!-- cspell:words Workdown workdown Schaeffler Rovo Frontmatter -->

**Status:** Proposed facilitator runbook. Not an execution record.
Use the [single-site checklist][acceptance-checklist] for Mode A and the
[two-site pilot checklist][pilot-checklist] for Mode B. For a learner-led
first run, see [Publish your first Workdown][tutorial].

## Purpose and success claim

Prove value with one useful work artifact, not a field-sync demonstration.
The customer hypothesis is that two independent systems can connect with
little configuration, exchange a governed coarse-grained resource, and use
resource events to create meaningful local work without manual re-entry.

Apply the customer sequence: **make it work, make it right, make it fast**.
First establish correctness, then review the resource/event model and
responsibilities, then assess setup effort, comprehension, and perceived speed.
A polished walkthrough is not evidence of a working cross-site pilot.

## Choose the session mode before presenting

| Mode                                     | What can be shown                                                                                                                                  | What counts as success                                                                    |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| **A: Current development rehearsal**     | One site's approved Epic export, development loopback retention, graph publication acknowledgment, Rovo Search discovery, and admin log inspection | The local evidence chain is demonstrated; no remote delivery or rule execution is claimed |
| **B: Proposed two-site acceptance test** | Mutually authorized peer connection, actual remote resource delivery, and destination-owned automation                                             | All customer minimum viable test gates pass with evidence from both systems               |

Mode A uses the default development loopback path. Mode B uses implemented
but default-off [peer delivery][peer-delivery] and optional
[Jira Automation webhook delivery][automation]. Live two-site transfer and
live rule execution are not established by local tests or this runbook. Do not
relabel two independent loopback runs as a successful cross-site test.

### Capability boundaries to say aloud

- The **Workdown graph connector** is configured in Atlassian Administration
  and is separate from the directional Peer Connection managed in
  **Workdown admin → Connectors**. Neither alone proves document delivery.
- Mode A uses `development-loopback`. The Peer Connection wizard manages
  connections, not Exchanges. An operator starts and inspects Exchanges using
  authenticated JSON-RPC Commands.
- The unit of sharing is a read-only Workdown document: an Epic description,
  supported Frontmatter, and eligible direct-child title snapshots. Jira
  issues, comments, and fields are not mirrored into the receiving project.
- Graph documents use workspace visibility; source Jira permissions are not
  replicated. An allowlist does not redact sensitive text inside allowed fields.
- Matching publication sequences establish ingestion acknowledgment, not
  Search visibility, remote receipt, comprehension, or a created local story.
- `publication.published` is an internal destination-local JSON-RPC
  notification, not a native Forge App Event. The app can deliver it to a
  configured Jira Automation incoming webhook for an active incoming Peer
  Connection after graph acknowledgment. Loopback does not send the webhook.
  A webhook HTTP success is not proof that the rule ran or created a story.
- There is no destination-local Workdown viewer. Search links open the source
  Jira Epic. A recipient without source access can use authenticated
  Destination-local `document.get` rather than that link.

## The story and the smallest useful fixture

All program details are fictional. Company names identify demo roles only;
this is not a claim of a real partnership or real engineering evidence.

**Green (Schaeffler)** prepares supplier readiness evidence.
**Blue (Mercedes-Benz)** owns vehicle integration and gate acceptance.
The shared business identity is package **AURORA-E48-IF07**, revision **C**,
sample batch **S17**, gate **2027-03-19**. Jira keys remain local identifiers.

For the primary story, Green offers one curated supplier-readiness Epic to
Blue. Blue needs enough context to create a local readiness-review story.
Blue returning vehicle acceptance constraints is a separate, later authorized
Exchange, not implicit bidirectional synchronization.

Use one hero Epic, one representative included child, and one receiving
project/workflow. Existing seed briefs offer richer background; do not walk
through every generated issue. Replace suggested project keys with actual
approved fixture keys in the private session record.

| Local rehearsal                          | Parent-only phrase                   | Included child-title-only phrase |
| ---------------------------------------- | ------------------------------------ | -------------------------------- |
| Green source                             | `copper lantern validation corridor` | `silver reed endurance review`   |
| Blue source, optional separate rehearsal | `amber bridge readiness window`      | `silent orbit bearing check`     |

Check phrase uniqueness in the actual issues, not merely in these briefs.
Do not paste the child phrase into the parent to make Search work. Put the
package, revision, batch, gate, ownership, and desired recipient action in
allowed parent text; arbitrary semantic custom fields are not exported.

Seed references: [Green brief](../../specs/demo-story-green-schaeffler.txt)
and [Blue brief](../../specs/demo-story-blue-mercedes-benz.txt). These are data
generation prompts, not proof that those projects or records exist. The local
`MOBL-4.workdown` export is not evidence for this scenario unless independently
reviewed and selected. Do not distribute raw site exports by default.

## Roles and preparation

One person may fill several roles; record which permissions were actually used.

| Role                               | Responsibility                                                                              |
| ---------------------------------- | ------------------------------------------------------------------------------------------- |
| Facilitator                        | Declare session mode, keep time, distinguish live evidence from prepared material           |
| Source project admin/content owner | Approve the exact disclosure and start the Epic Exchange                                    |
| Organization/site admin            | Prepare the approved development installation and graph connector; confirm the correct site |
| RPC operator/Jira admin            | Run approved read/export checks and capture sanitized command results                       |
| Destination process owner          | Define the useful local action and own the Destination automation rule                      |
| Jira global admin                  | Inspect **Workdown admin → Logs**; ordinary end users do not have log access                |
| Participant/observer               | Assess usefulness and comprehension; record outcomes and questions                          |

Before the meeting:

- [ ] Obtain approval for the exact development site and synthetic content.
- [ ] Confirm the deployed version includes the log viewer and current scopes;
      committed code alone is not proof of deployment. Use the
      [setup guide](../../DEVELOPMENT.md) and
      [connector guide][connector-setup]; deployment/upgrade needs approval.
- [ ] Confirm one graph connection only; do not create another to bypass errors.
- [ ] Have an approved authenticated RPC client ready without displaying tokens,
      account emails, Authorization headers, or webtrigger URLs on screen.
- [ ] Confirm the source Epic is eligible and the intended children are readable
      by the caller. Stop on an incomplete/denied export; do not hide a failure.
- [ ] Agree the expected content, excluded-field markers, and useful local action
      with the participant. Use harmless synthetic exclusion markers only.
- [ ] Agree a Search observation window and a session timebox. These are meeting
      limits, not product latency guarantees or a statistical experiment.
- [ ] Prepare redacted prior evidence as a labeled fallback, never as a live pass.

## Presenter run of show: Mode A

Suggested agenda: 30–40 minutes including feedback. Timings are planning aids.
Setup can be prepared beforehand; if so, do not claim to have measured it live.

### 1. Frame the problem and boundary — 3 minutes

Say: “Green curates one readiness package. Blue needs to understand it and
create its own local work, without rebuilding Green's Jira hierarchy. Today
we will prove the local document path, then show exactly what is still needed
for the cross-site pilot.”

Ask the participant to name the action the receiving team should take and
the information needed to take it. Record the answer before showing the tool.

### 2. Establish the local connector — 5 minutes

Show the approved site's Workdown connection in Atlassian Administration.
If creating it live, follow the [admin guide][connector-setup], recording
start time, completion time, number of configuration steps, and help required.
If prepared earlier, label it **preconfigured; setup duration not observed**.

Explain: “Connected means the local connector is configured. It does not mean
we have connected two organizations or published this Epic.”

### 3. Inspect and export the smallest useful resource — 5 minutes

Open the approved source Epic. Point out the package, owner role, gate, one
included child title, and the agreed harmless exclusions. Avoid browsing
unrelated issues or private fields on the shared screen.

The operator runs `workdown.export` for the selected Epic and shows the
returned Workdown. Compare the exact artifact with the source and agreed
allowlist; do not infer exclusions from Search misses. The read-only export
does not retain or publish anything. It requires Jira global `ADMINISTER` in
the current RPC implementation; a project admin alone cannot run this check.

Say: “This is a curated resource, not a replicated Jira issue. Text in allowed
fields is shared as written; the app is not a redaction service.”

### 4. Retain and publish in local loopback — 5 minutes

With explicit approval to publish workspace-visible content, the source
project admin/operator starts `exchange.start`. Record the returned document
identifier and sequence rather than inventing either. Read `document.get` to
inspect what was retained. Read `publication.status` separately.

Require a non-null `publishedSequence` equal to the current `retainedSequence`.
If they differ, record a publication failure/pending state and inspect status;
do not call it Search delay. Note `notification` separately: disabled delivery
is not evidence of a webhook or local story creation.

### 5. Discover the document — 5 minutes

Follow the [Search guide][search-guide]. Search parent-only
words with **Type: Document**, identify the expected Workdown result, then
repeat with the child-title-only words. Capture query, filter, result, and UTC
observation time. Finding the source Jira issue alone does not pass this step.

Open the result and verify the source Epic navigation. Explain the
no-source-access limitation. If indexing is not observed within the agreed
window, mark Search **not yet observed**, preserve acknowledgment evidence,
and use labeled prior screenshots only for explanation.

### 6. Show freshness and traceability — 5 minutes

On an approved disposable fixture, optionally edit a child title. Explain
that this alone does not refresh the document. Repeat `exchange.start` or
update the source Epic to regenerate the snapshot; compare retained content
and sequences, then check Search separately. Do not require a specific
sequence increment or immediate indexing. Read-only export is not refresh.

As a Jira global admin, open **Workdown admin → Logs** in the app's Jira administration
navigation. The current UI defaults to **Operational**, newest first, for a
fixed last-hour window. Select **Audit**, open an event's details, then use
**Refresh** to get a new time window. Use **Load more** only if available.
Inspect relevant event metadata without promising complete audit coverage.
An empty page does not establish success or absence of activity.

### 7. Rehearse the receiving action and decide — 5 minutes

Ask the participant to explain the package and desired next action using the
artifact, without source-system coaching. Record missing context and any
manual copying. If useful, manually create one local story from the approved
artifact with a source reference, package identity, and owner role.

Label that action **manual workflow rehearsal, not automated integration**.
No app-created local story, remote receipt, or two-sided audit trail is proven
in Mode A. Close with the checklist results and the specific blockers to Mode B.

## Operator card: current commands, not end-user UI

These parameters are for Mode A only. Use the approved client and credentials
from the [authentication guide](../../DEVELOPMENT.md#understand-authenticated-json-rpc).
The following are named parameter shapes, not shell commands. Replace bracketed
values locally. Never paste credentials into the request body or evidence.
Check the JSON-RPC `result`/`error`; HTTP 200 alone is not success.

| Operation            | Parameters                                                                                  | Effect/evidence                                                                      |
| -------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `workdown.export`    | `{"profile":"jira-epic","issue":"<approved-epic-key>"}`                                     | Read-only conversion; returns document text                                          |
| `exchange.start`     | `{"connection":"development-loopback","profile":"jira-epic","issue":"<approved-epic-key>"}` | Writes retained state and may publish; returns `document` and `updateSequenceNumber` |
| `document.get`       | `{"connection":"development-loopback","document":"<returned-document-id>"}`                 | Reads retained Workdown and sequence                                                 |
| `exchange.status`    | `{"connection":"development-loopback","document":"<returned-document-id>"}`                 | Reads preparation/delivery progress                                                  |
| `publication.status` | `{"connection":"development-loopback","document":"<returned-document-id>"}`                 | Reads retained/published sequences, ingestion, and notification status               |

The [OpenRPC contract](../../src/rpc/openrpc.json) is authoritative. The existing
`npm run test:deployed:publication` is an approved operator alternative using
the Epic configured as `WORKDOWN_TEST_ISSUE` in SecretSpec; it may retain and
publish, so it is not a health check. The uncommitted export helper is optional
operator tooling, not a required end-user product capability.

## Mode B: cross-site acceptance sequence

This is a pilot outline, not approval to enable or run it. Before a live test,
confirm both approved development installations run the intended version, real
peer delivery is enabled only for those installations, and Blue has its own
Workdown graph connector and Destination-owned Automation rule. Agree on the
operator procedure, fixture, and side effects with both teams. Record missing
prerequisites as **Blocked** and deferred checks as **Not run**.

1. Have one authorized admin from each organization approve a directional
   Green-to-Blue Peer Connection. Record both approvals and setup effort, but
   keep the invitation bundle out of the evidence record.
2. Have the Destination Site Admin configure Blue's Jira Automation incoming
   webhook for that active incoming Peer Connection. Use the documented
   [webhook configuration][automation], not a native Forge App Event. Agree
   how the rule handles duplicate notifications and checks the actual version
   returned by its separately authenticated Destination-local read.
3. Have the source project admin start an Exchange for one approved Epic using
   the Peer Connection, not loopback. Verify the exact retained content and
   sequence in Blue with `document.get`, without relying on Green source access.
   Compare included content and exclusions, and check Blue's graph acknowledgment
   separately.
4. Capture the sanitized webhook receipt, rule execution, and at least one
   useful Blue-local story. Its reference must work under the recipient's
   actual permissions; a blocked source URL alone is insufficient.
5. Repeat delivery and test the agreed freshness/idempotency policy. Destination
   automation owns duplicate-effect handling; do not assume exactly-once
   delivery or infer ordering from Search results.
6. Correlate the originating artifact/version with recipient evidence and local
   work. Verify each side sees its authorized logs and common identifiers,
   without exposing the other organization's private operational context.
7. Collect feedback from both teams and decide using the customer gate below.

## Decision, failure ownership, and cleanup

**Mode A gate:** proceed with pilot preparation only if the
local artifact is useful, disclosure is understood, and local evidence is
credible. This is not approval of cross-site or automation acceptance.

**Customer pilot gate:** broaden only after connection setup is acceptable to
both teams, remote content is useful and appropriately bounded, automation
creates useful local work with usable traceability, and responsibilities are
agreed. Any failed or blocked mandatory criterion means address that gap before
expanding. Use the [pilot checklist][pilot-checklist] to record the decision
and owner, not just a demo impression.

| Failure                                    | First owner                               | Immediate response                                                                              |
| ------------------------------------------ | ----------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Setup/authorization                        | Relevant admin                            | Stop and verify site, installation, scope, and permission; do not weaken controls               |
| Wrong or excessive content                 | Source content owner                      | Stop further sharing and follow the approved incident process; record affected artifact/version |
| Retained but not published                 | App operator                              | Capture sequence/status and sanitized correlation evidence; do not recreate the connector       |
| Published but not found                    | App operator with search/platform support | Record queries/times and observation window; separate indexing from ingestion                   |
| Missing/duplicate local work, future pilot | Destination automation owner              | Inspect receipt/rule execution and duplicate handling before replaying                          |
| Missing log evidence                       | App operator                              | Record the visibility gap; do not infer success or fabricate receipts                           |

Before closing, assign investigation owners and a follow-up date. Save only
approved redacted evidence. Agree whether synthetic artifacts should remain.
Do not delete source issues or disconnect as a casual reset: source-Epic
deletion does not trigger withdrawal, disconnect can delete graph-ingested
data, and app-retained documents are not erased by disconnect. Obtain a
separate cleanup approval and verify its actual effects.

[acceptance-checklist]: ../how-to/evaluate-a-shared-workdown-artifact.md
[connector-setup]: ../how-to/create-the-workdown-connector-connection.md
[search-guide]: ../how-to/find-a-published-workdown-in-rovo-search.md
[peer-delivery]: ../../specs/peer-connection.md
[automation]: ../../specs/evidence/publication.md#destination-automation-webhook--2026-12-03
[pilot-checklist]: ../how-to/evaluate-a-two-site-workdown-pilot.md
[tutorial]: publish-your-first-workdown.md
