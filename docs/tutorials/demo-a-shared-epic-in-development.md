# Demo flow: from a shared Epic to useful local work

<!-- cspell:words Supplychain Workdown workdown Schaeffler Rovo Frontmatter -->
<!-- cspell:words webtrigger timebox -->

**Status:** Proposed facilitator runbook, not an execution record.

Use this page to lead the conversation. Use the
[single-site checklist][acceptance-checklist] to record Mode A evidence and
make its decision. Use the [two-site pilot checklist][pilot-checklist] for
Mode B gates. For a learner-led first run, follow
[Publish your first Workdown][tutorial].

## Choose the session mode

| Mode                         | Show                                                                                 | Claim only if…                                                                                      |
| ---------------------------- | ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| **A: Development rehearsal** | One site's Epic export, loopback publication, Search, and admin logs                 | The local evidence is observed and recorded. This says nothing about remote delivery or Automation. |
| **B: Two-site pilot**        | Directional Peer Connection, actual remote receipt, and Destination-owned Automation | The two-site checklist passes using evidence from both installations.                               |

Mode A uses `development-loopback`. Mode B uses peer delivery, which needs a
**Ready** Peer Connection; live two-site delivery and rule execution are not
established by this runbook. Do not present two separate loopback runs
as a cross-site test.

## Keep these boundaries clear

- The **Workdown graph connection** in Atlassian Administration is not a
  directional [Peer Connection][peer] in **Workdown admin → Connectors**.
- A Workdown is a read-only document, not a Jira project mirror. Its content
  uses destination-workspace visibility; source Jira permissions are not
  copied. Do not share content that has not been approved for that audience.
- Matching retained and published sequences show app-recorded ingestion
  acknowledgment. They do not prove Search visibility, remote receipt, or
  useful recipient work. See [what each piece of evidence proves][evidence].
- In this Epic demo, the Search result opens the source Epic. A recipient
  without source access needs an authorized destination-local read.
- Destination Automation is separate from the connector. A webhook receipt
  does not prove a rule ran or created useful work.

## Prepare the session

Use one approved development site, one eligible Epic, one representative direct
child if available, and one participant who can describe the receiving team's
next action. Do not tour every generated issue.

The fictional demo story uses Green (Schaeffler) as the source and Blue
(Mercedes-Benz) as the recipient, with package **AURORA-E48-IF07**, revision
**C**, sample batch **S17**, and gate **2027-03-19**. These are demo roles and
sample data, not evidence of a real partnership. The [Green][green-brief] and
[Blue][blue-brief] briefs are data-generation prompts; they do not prove those
projects or issues exist.

Before the session:

- Confirm approval for the site, Epic, and destination audience.
- If showing Scout, run the [Chat check][scout-setup] on the demo site with
  the presenter's account. Record Chat availability separately from connector
  binding. Use the static guides if Chat isn't available.
- Confirm the deployed app and one Workdown graph connection. For setup, use the
  [admin connection guide][connector-setup].
- Prepare the approved Epic, distinctive search phrase, and agreed content
  exclusions. Check phrase uniqueness in the actual issue.
- Have the approved operator and sanitized evidence method ready. Never show
  credentials, authorization headers, webtrigger URLs, or private content.
- Use prior screenshots only as clearly labeled fallback material, never as
  evidence of a live pass.

## Presenter flow: Mode A

Suggested timebox: 30–40 minutes. Prepare setup beforehand if needed; do not
claim setup effort was measured live when it was not.

1. **Frame the need (3 min).** Ask what the receiving team needs to know and
   what action they should take. State that this session demonstrates the local
   document path, not a cross-site integration.
2. **Show the connection (5 min).** Show the intended site's Workdown
   connection. If it was prepared earlier, say so. Explain that connection
   setup does not publish an Epic.
3. **Inspect the resource (5 min).** Open the approved Epic, point out its
   package identity and one included child, then have the operator export it.
   Compare the returned Workdown with the agreed content and exclusions; the
   [Epic profile][epic-profile] lists what it includes. Export is read-only
   and does not publish. Allowed text is shared as written; this
   app is not a redaction service.
4. **Publish and search (10 min).** With explicit approval, have the operator
   start the loopback Exchange and check Publication status. Require a
   non-null `publishedSequence` matching the current `retainedSequence` before
   calling ingestion acknowledged. Then search distinctive Epic-description
   words with **Type: Document** and identify the Workdown, not just the Jira
   issue. Follow the [Search guide][search-guide] for the manual check. If not
   found, record Search as **not yet observed**.
5. **Discuss what happens next (5–10 min).** Explain that child-only edits do
   not trigger [refresh][refresh]; the snapshot updates on an Epic update or
   explicit Exchange. As a Jira global admin, you may show
   **Workdown admin → Logs**; these stored [events][logs] are not a complete
   health report. Ask the participant to describe the package and next action
   using the artifact. Any manually created local story is a workflow
   rehearsal, not an app-created integration result.

Record observed results and make the Mode A decision in the
[single-site checklist][acceptance-checklist]. Use its checks rather than
repeating them here.

## Mode B: hand off to the pilot runbook

Use the [two-site pilot checklist][pilot-checklist] for prerequisites,
execution, and the pass decision. This demo does not authorize or verify
an actual pilot.

## Close and clean up

Use the relevant checklist to record **Pass**, **Fail**, **Blocked**, or **Not
yet proven**, assign owners, and agree on follow-up. Keep evidence approved and
redacted. Agree whether synthetic artifacts should remain; do not delete source
issues or disconnect casually. Disconnecting can delete graph-ingested data,
while deleting a source Epic does not automatically withdraw its Workdown.

## Background for presenters

- [How Supplychain Graph supports cross-site traceability][why] explains the
  trade-offs to state when participants ask why the app does not synchronize
  projects.
- [Roles and surfaces][roles] shows who can do what on each site.
- [Workdown format][format] helps you walk through the exported document.
- [Limits][limits] lists the size, child, and retry limits participants often
  ask about.

[acceptance-checklist]: ../how-to/evaluate-a-shared-workdown-artifact.md
[scout-setup]: ../how-to/get-started-with-scg-scout.md#find-scout-and-check-chat
[connector-setup]: ../how-to/set-up-a-workdown-connection.md#part-1-connect-the-graph-connector-each-site
[search-guide]: ../how-to/find-a-published-workdown-in-rovo-search.md
[pilot-checklist]: ../how-to/evaluate-a-two-site-workdown-pilot.md
[tutorial]: publish-your-first-workdown.md
[peer]: ../reference/peer-connections.md
[evidence]: ../reference/publication-and-automation.md
[epic-profile]: ../reference/workdown-profiles.md#epic-profile-jira-epic
[refresh]: ../reference/exchange-lifecycle.md#refresh-after-jira-changes
[logs]: ../reference/logs.md
[why]: ../explanation/why-supplychain-graph-shares-work-packages.md
[roles]: ../reference/roles-and-surfaces.md
[format]: ../reference/workdown-format.md
[limits]: ../reference/limits.md
[green-brief]: ../../specs/demo-story-green-schaeffler.txt
[blue-brief]: ../../specs/demo-story-blue-mercedes-benz.txt
