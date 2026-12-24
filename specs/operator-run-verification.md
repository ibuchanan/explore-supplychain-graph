# Operator-run verification of Workdown flows

<!-- cspell:words Workdown readback -->

**Status:** Proposed test approach. This does not authorize deployment, live
operations, or enabling real peer transfer.

## Split the work

- **Arrange and act — human.** Choose approved installations, versions,
  accounts, and disposable content. Perform the actual wizard, delivery,
  admin, or Chat workflow. Record start/end times, the participating
  installations, and safe identifiers already available to the operator.
- **Assert — automation.** Consume sanitized log records through existing
  authorized reads such as `logs.list`, or as operator-supplied exports from
  the approved logging surface. The verifier is read-only: it does not create
  fixtures, operate the browser, take admin actions, or drive either site.
  Start with offline fixtures and a local verifier; add a live reader only if
  manual export is a recurring burden.

## Evidence contract

Bound each read by installation, time, and the strongest available correlation
identifier. For setup, use the Connection ID after it is known and scoped
invocation IDs for earlier events. Deduplicate stable records, allow bounded
readback delay, and assert causal stages independently per installation. Do not
assume synchronized clocks or a global two-site order. Where a signal does not
carry enough context to identify the run, do not match by timestamp alone.

Report each assertion as **Pass** (its expected evidence is present), **Fail**
(contradictory evidence is present), or **Inconclusive** (missing, ambiguous,
out of retention, or inaccessible). `started`, a generic completed invocation,
and silence are not proof of success. Keep required release gates independent
of best-effort Operational capture. Preserve only sanitized outcomes, opaque
IDs, and non-sensitive version metadata. No invitation material, credentials,
endpoint URLs, Jira or Workdown content, raw prompts, or Chat transcripts.

| Human-run flow | What the verifier should establish | Evidence limits |
| --- | --- | --- |
| Authenticated Bug delivery and update | Destination retention of the expected sequence for the same document, plus separate Publication acknowledgement when in scope | [Setup diagnostics](logging.md#peer-connection-setup-diagnostics) do not trace delivery. Inventory existing events first; if needed, propose a bounded completion signal with opaque correlation and sequence. A retained update is not a Publication. |
| Peer wizard | Pending invite and import, then confirmed readiness on both installations for the same Connection | Existing setup-stage events are the starting point. Keyboard copy, masking, and visual direction are human observations; revocation is not covered by the setup stream. |
| Admin diagnostics | The expected setup stage or failure is retrievable from Operational logs for the run | Human checks that the UI lands on Operational, shows the expected diagnostic and unfiltered-log notice, and remains usable at narrow width and by keyboard. Logs alone do not prove this UI behavior. |
| Received Workdown in Scout | An authorized Destination-local retained read of the intended synthetic document and sequence, if a safe success signal can establish that binding | Existing failure diagnostics do not prove a successful read or the rendered answer. Human checks exact-reference response, Source-URL follow-up, and the description/comments distinction; record outcomes without transcripts. |

Keep the verifier independent of the run so it can check evidence from an
already approved pilot. First demonstrate it against sanitized fixture logs:
complete, missing, duplicate, interleaved, contradictory, and out-of-window
records. Then replay a captured run. Do not change authorization or widen log
access to make evidence easier to collect.
