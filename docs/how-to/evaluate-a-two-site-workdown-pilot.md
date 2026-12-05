# Evaluate a two-site Workdown pilot

<!-- cspell:words Workdown -->

**Status:** Proposed acceptance gates, not an execution record. Use these
checks to decide whether an approved two-site pilot has demonstrated useful
remote delivery and Destination-owned Automation. A loopback run, synthetic
peer, manual story, or simulated receipt cannot pass these gates.

## Before the session

- Use the [pilot prerequisites][pilot-prerequisites] to confirm both approved
  installations, the directional Peer Connection setup, and the receiving
  graph connector and Automation rule. Peer delivery is off by default; this
  checklist does not authorize enabling it or running a pilot.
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
      Connection. Expected: both approvals, connection readiness on both
      installations, and setup effort are recorded without invitation bundles.
      One local Workdown graph connection is insufficient.
- [ ] **P2 — Actual recipient artifact.** Blue receives the governed Green
      resource through that connection. Expected: approved required content and
      exclusions verified against the received version, with real recipient-side
      evidence. An authorized recipient reads the retained content in Blue
      through Destination-local `document.get` without source access. Record
      Blue's graph acknowledgment separately.
- [ ] **P3 — Destination-owned Automation.** Configure a Jira Automation
      incoming webhook for Blue's active incoming Peer Connection. Use the
      [documented webhook configuration][automation], not a native Forge App
      Event. Expected: actual webhook receipt after graph acknowledgment, rule
      execution, and at least one useful Blue-local story without manual
      re-entry. Keep configuration evidence sanitized. An HTTP success alone
      does not prove rule execution or story creation.
- [ ] **P4 — Usable traceability.** Open the created story as the receiving user.
      Expected: it identifies the source artifact, version/sequence and business
      package, and offers a reference usable under that user's real permissions.
      Source/destination evidence correlates to the same resource/version.
- [ ] **P5 — Repeated delivery safety.** Repeat the same delivery and an updated
      resource under the agreed rule policy. Expected: destination automation
      handles duplicate or stale notifications and does not create unintended
      duplicate work. If the rule reads Workdown, check the version that
      `document.get` actually returns; it may be newer than the notified
      sequence. Record actual behavior, not an exactly-once guarantee inferred
      from one success.
- [ ] **P6 — Two-sided accountability.** Both parties inspect their authorized
      local evidence and common identifiers. Expected: failure ownership and
      escalation are agreed without exposing private internal context.
- [ ] **P7 — Joint value decision.** Both teams confirm the created work is
      actionable and that the exchange reduces manual rebuilding/overhead.
      Expected: feedback and remaining work are recorded; no value claim is
      inferred merely from a successful payload transfer.

## Decide whether to expand

Record **Pass**, **Fail**, or **Not yet proven** for the pilot, along with the
failed, blocked, or deferred checks, next owners, and a review date. Do not mark
the pilot **Pass** unless P1–P7 and the agreed mandatory content and usability
checks pass on the actual two-site run. Broaden the pilot only if both teams
agree the setup is acceptable, the received artifact respects the agreed
sharing boundary, and the receiving rule creates useful local work with a
usable reference. Assign any cleanup separately and verify what it removed.

[local]: evaluate-a-shared-workdown-artifact.md
[pilot-prerequisites]: ../tutorials/demo-a-shared-epic-in-development.md#mode-b-cross-site-acceptance-sequence
[automation]: ../../specs/evidence/publication.md#destination-automation-webhook--2026-12-03
