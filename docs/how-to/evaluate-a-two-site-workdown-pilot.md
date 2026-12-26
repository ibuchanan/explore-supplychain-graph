# Evaluate a two-site Workdown pilot

<!-- cspell:words Workdown -->

**Status:** Proposed acceptance gates, not an execution record. Use these
checks to decide whether an approved two-site pilot has demonstrated useful
remote delivery and Destination-owned Automation. A loopback run, synthetic
peer, manual story, or simulated receipt cannot pass these gates. For what a
cross-site exchange is meant to provide, and what it cannot, read the
[explanation][why].

## Before the session

- Confirm both organizations approve the two actual Jira sites and Forge
  installations, app versions, content, audience, and planned side effects.
  Identify a Site Admin on each site and an authorized Destination reader;
  [Roles and surfaces][roles] lists who does what.
  Real delivery needs only a ready Peer Connection, so creating one is the
  approval to share. This runbook is not approval to deploy, install, or make
  live changes.
- If using Scout for onboarding, run the [Chat check][scout-setup] on both
  sites with the participating accounts. Record Chat availability separately
  from graph connector binding and Peer Connection readiness. If Chat isn't
  available on either site, use the static guides for that site.
- Confirm Blue has its own [Workdown graph connection][connector] and a
  Destination-owned Jira Automation rule ready to configure. The graph
  connection is separate from the directional Peer Connection established in
  P1. Complete [webhook setup][automation] after P1 and before the first
  publication in P2 so its notification can be observed in P3.
- Label the Source **Green** and the Destination **Blue**. Agree on one safe
  Epic, the expected content and exclusions, an evidence location, and the
  intended action in Blue. Keep invitation bundles, webhook URLs, credentials,
  and content that has not been reviewed out of the evidence record.
- Reuse the [local checklist][local] for recording results and for applicable
  content, Publication, Search, and usability checks. For this pilot, run
  those observations against the actual recipient in Blue rather than
  carrying over prior loopback results. Use the actual Peer Connection for
  delivery and read the retained artifact in Blue.

## Run the acceptance checks

Use **Blocked** for a missing prerequisite and **Not run** for a deferred
check. Record the observed result and evidence for each check ID.

- [ ] **P1 — Mutual authorization.** One admin from each organization uses
      **Workdown admin → Connectors** to set up the actual directional Peer
      Connection, following [the handshake guide][handshake]. Expected: both
      approvals, connection readiness on both installations, and setup effort
      are recorded without invitation bundles. Readiness means **Ready** on
      both rows; see [Peer Connection statuses][statuses].
      One local Workdown graph connection is insufficient.
- [ ] **P2 — Actual recipient artifact.** After configuring the webhook, have
      the authorized Source Project Admin start the Exchange for the approved
      Epic over the outgoing Peer Connection. Expected: required content and
      exclusions verified against the received version, with real recipient-side
      evidence. An authorized recipient reads the retained content in Blue
      through Destination-local `document.get` without source access. Record
      Blue's graph acknowledgment separately, using the
      [status available on each site][status-by-site].
- [ ] **P3 — Destination-owned Automation.** Inspect the configured Blue rule.
      Expected: actual webhook receipt after graph acknowledgment, rule
      execution, and at least one useful Blue-local story without manual
      re-entry. Keep configuration evidence sanitized. An HTTP success alone
      does not prove rule execution or story creation. The
      [notification reference][notification] says when a webhook is sent.
- [ ] **P4 — Usable traceability.** Open the created story as the receiving user.
      Expected: it identifies the source artifact, version/sequence and business
      package, and offers a reference usable under that user's real permissions.
      Source/destination evidence correlates to the same resource/version.
- [ ] **P5a — App suppression.** After the first delivery and notification
      have settled, repeat the authorized Exchange for the same Epic and
      Connection with unchanged Workdown. Expected: the retained and
      published sequences stay the same and the app sends no new notification.
      Record the before and after sequences, the repeat attempt, and the
      Destination notification evidence over the agreed observation window.
- [ ] **P5b — Automation idempotency.** Separately, use an approved test of the
      actual Blue rule to deliver a duplicate or stale notification for the
      pilot document. For a duplicate, use an already processed sequence;
      for a stale notification, first process a newer Publication. Record the
      matching Automation run history as evidence of receipt (connection,
      document, and notified sequence), the rule's decision, and the actual
      Blue-local effects. Expected: no unintended duplicate work or stale
      update. If the rule reads `document.get`, record the actual sequence it
      returns, which can be newer than the notified sequence. If no qualifying
      notification was exercised or receipt is not evidenced, mark P5b
      **Unverified**. App suppression, HTTP success alone, and simulated
      receipt do not pass P5b. This check is not an exactly-once guarantee.
- [ ] **P6 — Two-sided accountability.** Both parties inspect their authorized
      local evidence and common identifiers. Expected: failure ownership and
      escalation are agreed without exposing private internal context. The
      [Logs reference][logs] explains which identifiers each site records.
- [ ] **P7 — Joint value decision.** Both teams confirm the created work is
      actionable and that the exchange reduces manual rebuilding/overhead.
      Expected: feedback and remaining work are recorded; no value claim is
      inferred merely from a successful payload transfer.

## Verify the received Bug viewer

If the pilot includes the [received Bug viewer][bug-viewer], agree on approved
Bug content and review the Source project sharing scope first: enabling Bug
sharing can send existing eligible Bugs as well as future updates. This check
is separate from P1–P7 for the Epic.

- [ ] **B1 — Search opens on Blue.** Record graph acknowledgment, then find a
      newly published Bug as a Blue recipient with neither Site Admin nor
      Green Jira access. Open the **Document** result. Expected: the viewer
      stays on Blue and shows the retained Bug without an admin handoff.
- [ ] **B2 — Inspect the receipt.** Compare Automation details with an
      authorized Blue-local retained read. Expected: exact Workdown text and
      retained sequence match; the separate source link still targets Green.
      Do not record credentials, webhook URLs, or unapproved content.

Record indexing and click-through separately. Graph acknowledgment alone
cannot pass B1. Mark either check **Not run** or **Blocked** when applicable.

## Decide whether to expand

Record **Pass**, **Fail**, or **Not yet proven** for the pilot, along with the
failed, blocked, or deferred checks, next owners, and a review date. Do not mark
the pilot **Pass** unless P1–P7 and the agreed mandatory content and usability
checks pass on the actual two-site run. P5a and P5b must both pass; an
unverified P5b leaves the pilot **Not yet proven** unless another check fails.
Broaden the pilot only if both teams agree the setup is acceptable, the
received artifact respects the agreed sharing boundary, and the receiving rule
creates useful local work with a usable reference. Assign any cleanup
separately and verify what it removed.

[bug-viewer]: inspect-a-received-bug-workdown.md
[scout-setup]: get-started-with-scg-scout.md#find-scout-and-check-chat
[local]: evaluate-a-shared-workdown-artifact.md
[connector]: set-up-a-workdown-connection.md#part-1-connect-the-graph-connector-each-site
[automation]: configure-a-destination-automation-webhook.md
[handshake]: set-up-a-workdown-connection.md#part-2-establish-the-peer-connection-two-admins
[why]: ../explanation/why-supplychain-graph-shares-work-packages.md
[roles]: ../reference/roles-and-surfaces.md
[statuses]: ../reference/peer-connections.md#status-in-workdown-admin
[status-by-site]: ../reference/exchange-lifecycle.md#status-by-site
[notification]: ../reference/publication-and-automation.md#automation-webhook-notification
[logs]: ../reference/logs.md
