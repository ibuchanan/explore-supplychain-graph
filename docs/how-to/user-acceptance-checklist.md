# End-user acceptance checklist: a useful shared work artifact

<!-- cspell:words Workdown workdown Schaeffler Rovo Frontmatter -->

**Status:** Proposed checklist, 2026-11-24. All results start untested.
Copy this document into an approved session record; do not edit it to suggest
that tests have already passed. Use the [demo flow](../tutorials/demo-flow.md)
for presenter instructions and current command parameters.

## What we are testing

Can Green share one useful, governed Epic-shaped work resource with Blue so
that Blue can act without rebuilding Green's tickets? The final customer goal
includes an actual two-site connection and automatic creation of local work.
The current app can demonstrate only the development loopback document path.

- **Mode A — current local rehearsal:** use sections 1–5 and 7. Section 6 stays
  **Blocked**. This cannot pass the full customer minimum viable test.
- **Mode B — future cross-site pilot:** all mandatory checks apply, including
  section 6. Start only after peer transport and automation delivery exist.

A facilitator/operator assists with commands and admin actions. Ordinary
participants should not need API credentials or global admin permissions to
give feedback. Record where assistance was needed instead of counting it as
self-service success.

## Session record

| Field                                                    | Enter before testing |
| -------------------------------------------------------- | -------------------- |
| Date/time (UTC), session ID                              |                      |
| Mode A or B; app version/environment                     |                      |
| Approved source and recipient workspaces                 |                      |
| Source Epic and local receiving project                  |                      |
| Participant names/roles; facilitator; operator           |                      |
| Source content approver; destination process owner       |                      |
| Agreed useful local action                               |                      |
| Expected included content and harmless exclusion markers |                      |
| Setup/session timebox and Search observation window      |                      |
| Approved evidence location/access; cleanup owner         |                      |

Keep credentials, account emails, webtrigger URLs, private customer data, and
sensitive payloads out of this record. Use generic aliases in shared copies.
Record actual generated IDs privately where needed for correlation; never
invent receipts or substitute fixture examples for observations.

### How to record each check

For every ID below, enter **Pass**, **Fail**, **Blocked**, or **Not run** in the
results table. A checked box means the result and evidence were recorded, not
necessarily that the check passed. Use **Not applicable** only for explicitly
optional checks, with a reason. Unsupported mandatory features are **Blocked**.

- **Pass:** observed behavior matches the expected result, with evidence.
- **Fail:** the test ran and contradicted the expectation.
- **Blocked:** a missing feature, permission, setup item, or dependency prevents
  a valid test. Assign an owner.
- **Not run:** intentionally deferred; say why and do not count it as a pass.

A screenshot can support an observation; it does not establish behavior outside
that observation. Label prepared evidence with its original date/version.

## 1. Ready and authorized

- [ ] **R1 — Correct site and version.** Admin confirms the approved development
      installation, deployed version, and required permissions. Log viewer code
      in Git is not evidence that the deployed site has it. Record the site and
      version without secrets.
- [ ] **R2 — Safe fixture.** Source owner approves the exact Epic description,
      allowed fields, and child titles for workspace-visible sharing. All
      scenario data is synthetic. No real confidential content is used to test
      exclusion. Expected: the participant understands that source Jira ACLs are
      not replicated and allowed text is not automatically redacted.
- [ ] **R3 — Minimal scope.** Identify one connection, one representative Epic,
      one receiving workflow, and one planned automation rule. Expected: the
      participant can explain the package, ownership boundary, and intended
      action. Reverse sharing requires its own future authorization/Exchange.
- [ ] **R4 — Real identifiers.** Operator records the actual source key and
      expected child title, not an assumed key from a seed prompt. Expected:
      package AURORA-E48-IF07, revision C, batch S17, and gate 2027-03-19 are
      represented in approved content, if using the supplied fictional story.

## 2. Connection and setup effort

- [ ] **C1 — Local connector (Mode A).** Admin follows the
      [connection guide](how-to.md) and shows Workdown connected on the intended
      site. Expected: one local graph binding; no claim of two-site mutual auth
      or artifact publication. In Mode B, record this only as a supporting
      prerequisite; peer connection acceptance is P1 below.
- [ ] **C2 — Honest setup evidence.** Record start/end time, steps, role switches,
      assistance, and configuration problems. Expected: observed effort is
      distinguished from preconfigured setup. If prepared earlier, enter
      “setup duration not observed,” not zero minutes.

## 3. Make it work: exchange a useful artifact

Ask the facilitator/operator to perform command steps; no Exchange UI wizard
exists today. Use the named parameters in the
[operator card](../tutorials/demo-flow.md#operator-card-current-commands-not-end-user-ui).

- [ ] **W1 — Source versus export.** Inspect `workdown.export` for the approved
      Epic. Expected: useful parent description, supported Frontmatter, and
      eligible direct-child title snapshots appear. Package, revision, batch,
      and gate are understandable. Arbitrary custom fields are not promised.
      Save a redacted artifact or content comparison as evidence.
- [ ] **W2 — Controlled disclosure.** Compare the agreed source fields and
      harmless exclusion markers with the exact exported artifact. Expected:
      child descriptions, comments, attachments, people fields, and unrelated
      fields are absent; no unrelated Epic is included. Content typed into an
      allowed parent description remains shared. A Search miss does not prove
      exclusion. Record what was actually compared, not “all fields safe.”
- [ ] **W3 — Retained resource.** With sharing approval, start `exchange.start`
      using `development-loopback`, then inspect `document.get`. Expected:
      `loopback` is true, the returned document identifier/sequence is recorded,
      and retained content matches the intended artifact version. This proves
      local retention, not delivery to a second organization.
- [ ] **W4 — Publication acknowledgment.** Inspect `publication.status`.
      Expected: non-null `publishedSequence` equals current `retainedSequence`.
      Record ingestion and notification status independently. HTTP 200 or a
      successful start alone is insufficient. Disabled notification delivery
      does not pass automation acceptance.
- [ ] **W5 — Parent discovery.** Search Rovo using parent-only words and
      **Type: Document**. Expected: the intended Workdown document appears, not
      merely its source Jira issue. Record query, filter, result, and UTC time.
      Use the agreed observation window; mark a window expiry as not observed
      and investigate, not as proof of permanent absence.
- [ ] **W6 — Child-title discovery.** Repeat with words occurring only in an
      included child title, not in parent text. Expected: the same Workdown
      document is discoverable. Use the phrase table below; avoid issue-key
      searches. This does not prove child-description indexing.
- [ ] **W7 — Link and access boundary.** Open the result. Expected today: it
      points to the source Epic, not a destination-local document viewer.
      Record whether the actual participant can open it. A source-access denial
      is a known limitation in Mode A; it must not be described as a usable
      recipient experience or used to pass the Mode B traceability gate.

| Source rehearsal            | Parent-only words                  | Child-title-only words       |
| --------------------------- | ---------------------------------- | ---------------------------- |
| Green                       | copper lantern validation corridor | silver reed endurance review |
| Blue, separate optional run | amber bridge readiness window      | silent orbit bearing check   |

## 4. Make it right: resource boundaries, freshness, and logs

- [ ] **G1 — Resource, not a mirror.** Participant inspects the retained artifact
      and receiving workflow. Expected: one read-only work resource, no claim
      that source issues, field histories, comments, or hierarchy were copied
      into a receiving Jira project. Recipient work is independently owned.
- [ ] **G2 — Freshness contract.** Operator explains and participant confirms:
      only source-Epic updates trigger automatic republishing; child edits,
      creation, deletion, or reparenting alone do not. There is no scheduled
      refresh; read-only export does not republish. Expected: the team can name
      how to refresh and recognizes that a child snapshot can stay stale.
- [ ] **G3 — Explicit refresh (optional, disposable fixture only).** With edit
      approval, change a child title, inspect retained content, then repeat
      `exchange.start` or update the parent Epic. Expected: child-only editing
      does not itself refresh; regeneration reads the new snapshot. Record
      source edit, retained/publication sequences, and Search observations
      separately. Do not require a fixed sequence increment or immediate Search.
- [ ] **G4 — Admin log visibility.** A Jira global admin opens **Workdown admin → Logs**.
      Expected: **Operational** is selected initially; **Audit** is available;
      rows are newest first within the displayed last-hour UTC window. Open an
      event to inspect **Log event details**. Record relevant event IDs,
      timestamps, and correlation IDs if present, with sensitive details removed.
- [ ] **G5 — Log navigation.** Select the other tab and use **Refresh**.
      Expected: each starts a fresh one-hour query, not automatic live streaming.
      Use **Load more** if offered; an empty batch can still have continuation.
      If no additional page exists, record that fact rather than fabricating it.
      The viewer is not a complete audit or system-health report; empty results
      do not prove that nothing happened.
- [ ] **G6 — Access control (optional approved account).** With a prepared
      non-admin account, attempt stored-log access without changing permissions.
      Expected: no log payload is exposed. Page hiding alone does not prove
      server enforcement; the operator should verify an approved denied reader
      request if this acceptance check is claimed. Do not request extra access
      merely to make the test pass.
- [ ] **G7 — Operational responsibility.** Name the first owner for source data,
      connection/auth failures, publication/Search issues, and destination rule
      failures. Expected: an escalation route and follow-up owner are recorded.
      Today each installation has local logs; shared two-sided observability is
      not demonstrated by one site's viewer.

## 5. Make it fast: end-user understanding and perceived effort

These are qualitative session observations, not a performance SLA or evidence
of a statistically significant improvement. Assess only what was actually run.

- [ ] **U1 — Comprehension.** Ask: “What package is this, what changed or is
      needed, who owns the next action, and what would you do next?” Expected:
      participant answers from the artifact without source-system coaching.
      Record missing information and confusing terminology verbatim.
- [ ] **U2 — Effort.** Record steps, help, manual copying, and waiting at setup,
      export, publication, Search, and local-work creation. Expected: prepared
      configuration and manual operator assistance remain visible in the result.
- [ ] **U3 — Confidence.** Ask: “How do you know the right version arrived, and
      what would you do if it did not?” Expected: participant distinguishes
      retention, ingestion acknowledgment, discovery, and actual local action.
- [ ] **U4 — Value.** Ask both teams, when present: “What manual re-entry or
      integration overhead did this remove? What remains? Would this artifact
      let you act?” Record observed benefit separately from expected future
      benefit. If one team is absent, leave that team's feedback uncollected.

Suggested timing record (use UTC; enter “not observed” where appropriate):

| Event                                            | Start/end or observation time | Help, manual work, or caveat |
| ------------------------------------------------ | ----------------------------- | ---------------------------- |
| Connection setup/authorization                   |                               |                              |
| Source export and content review                 |                               |                              |
| Exchange start and retained version              |                               |                              |
| Publication acknowledgment                       |                               |                              |
| First Search miss / first matching result        |                               |                              |
| Recipient understands and identifies next action |                               |                              |
| Local story creation: manual or automatic        |                               |                              |

If Search was checked periodically, report the interval between last miss and
first hit, not an exact indexing latency. Earlier publication attempts or a
reused document make a clean latency claim inappropriate.

## 6. Future cross-site and automation gates — blocked today

These are mandatory for the customer's minimum viable test, not optional
stretch goals. Mark **Blocked: not implemented** for the current app.
A manual story or simulated receipt cannot pass these checks.

- [ ] **P1 — Mutual authorization.** One admin from each organization authorizes
      the actual directional Peer Connection using delivered procedures.
      Expected: both approvals, site identities, and setup effort are recorded;
      one local Workdown graph connection is insufficient.
- [ ] **P2 — Actual recipient artifact.** Blue receives the governed Green
      resource through that connection. Expected: approved required content and
      exclusions verified against the received version, with real recipient-side
      evidence. The recipient can read the resource without source access.
- [ ] **P3 — Destination-owned automation.** Configure one receiving automation
      rule for the delivered coarse-grained resource event. Expected: sanitized
      configuration, actual event receipt, rule execution result, and at least
      one useful Blue-local story are recorded. No manual re-entry is needed.
      Do not substitute an internal notification or a planned webhook.
- [ ] **P4 — Usable traceability.** Open the created story as the receiving user.
      Expected: it identifies the source artifact, version/sequence and business
      package, and offers a reference usable under that user's real permissions.
      Source/destination evidence correlates to the same resource/version.
- [ ] **P5 — Repeated delivery safety.** Repeat the same delivery and an updated
      resource under the agreed rule policy. Expected: destination automation
      handles duplicates/stale versions as specified and does not create
      unintended duplicate work. Record actual behavior, not an exactly-once
      guarantee inferred from one success.
- [ ] **P6 — Two-sided accountability.** Both parties inspect their authorized
      local evidence and common identifiers. Expected: failure ownership and
      escalation are agreed without exposing private internal context.
- [ ] **P7 — Joint value decision.** Both teams confirm the created work is
      actionable and that the exchange reduces manual rebuilding/overhead.
      Expected: feedback and remaining work are recorded; no value claim is
      inferred merely from a successful payload transfer.

## 7. Results, decision, and cleanup

Add one row for **every** check ID in scope. All IDs start Not run; retain
failed/blocked results when rerunning and add a new observation.

| Check ID / attempt | Result  | Expected versus observed; evidence reference | Owner / next action / date |
| ------------------ | ------- | -------------------------------------------- | -------------------------- |
|                    | Not run |                                              |                            |

Record defects with app version, mode/site alias, UTC time, last successful
step, actual versus expected behavior, and sanitized event/document/version
references. Never attach credentials or unreviewed raw exports.

### Decision record

- **Mode A outcome:** Ready / Not ready for further pilot preparation: \_\_\_\_
- **Customer minimum viable test:** Not yet proven / Pass / Fail: \_\_\_\_
- **Mandatory failed, blocked, or unrun checks:** \_\_\_\_
- **Participant feedback and remaining manual steps:** \_\_\_\_
- **Decision owner, rationale, action owners, and review date:** \_\_\_\_

Do not mark the customer minimum viable test Pass unless P1–P7 and all other
mandatory checks pass with evidence. In Mode A it remains **Not yet proven**.
Proceed to a broader pilot only when setup is acceptable to both teams,
required remote content arrives within the agreed sharing boundary, and
useful local work is automatically created with usable traceability and
agreed operational ownership. Otherwise fix the specific gap before expanding.

- [ ] **X1 — Evidence reviewed.** Redact and store only approved evidence with
      agreed access. Record follow-up owners and dates for every gap.
- [ ] **X2 — Cleanup agreed.** Identify synthetic records and retained/published
      artifacts to keep or remove; obtain approval before destructive actions.
      Do not use disconnect/reconnect as a harmless reset. Source deletion does
      not automatically withdraw the graph document; disconnect can delete
      graph-ingested data but does not erase app-retained documents. Record what
      cleanup actually verified, not an assumed instant deletion from Search.

## Supporting instructions

- [Presenter runbook and operator card](../tutorials/demo-flow.md)
- [Admin graph connection setup](how-to.md)
- [Manual Rovo Search procedure and evidence limits](search-workdown.md)
- [Disclosure boundary](../../specs/adr/0002-workdown-disclosure-boundary.md)
- [Developer/operator setup and authenticated commands](../../DEVELOPMENT.md)
- [Current API contract](../../src/rpc/openrpc.json)
