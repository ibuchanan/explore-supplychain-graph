# Charter - Admin Peer Connection

<!-- cspell:words Workdown Rovo -->

**Mission:** Explore directional Peer Connection setup in Workdown admin with
one admin on each approved site to discover where the handoff or readiness
signals leave admins unsure what they authorized or who needs to act next.

**Created from:** [Two-site pilot, P1 and P6][pilot] and the
[Peer Connection reference][peer].

**Target build / SHA:** (tester fills before session)  
**Time-box:** 90 min  
**Tester:** __________ **Date:** __________

**If you get stuck:** Open **SCG Scout** in [Rovo Chat][scout] on the site
where you're working and ask what to try next. If a step fails, say which
step and roughly when. If you are a Site Admin, Scout can read this site's
setup logs and Connection rows to explain what happened and who acts next.
Use your own words and don't paste invitation bundles, credentials, or raw
endpoint URLs. If Scout is
unavailable or doesn't get you unstuck, use the [pilot runbook][pilot].

## Before you start

- Open **Workdown admin → Connectors** on each site and select **Show site
  details**. The IDs are read-only fields. There is no copy button, because
  Forge UI Kit cannot write to the clipboard: click in the field, select all
  (Ctrl+A or Cmd+A), and copy with the keyboard. If a paste shows anything
  other than a UUID, note it as a finding.
- Nothing is sent to the Destination automatically, and no email is sent.
  Source selects and copies the text in the **Invitation** box and gives it to
  the Destination admin, who imports it with **Import invitation to receive**.
  Not seeing the invitation on the Destination before that is expected.
- If the UI looks stale, a hard refresh is enough. You don't need to clear
  cookies or site data.

## Areas

- Finding **Workdown admin → Connectors**, identifying the intended sites,
  and distinguishing a Peer Connection from a local graph connector binding.
- Source invitation creation: site identity, direction, and what the Source
  admin expects the Destination admin to do with the invitation.
- Destination review and approval: how clearly the UI identifies the peer,
  the direction of sharing, and the scope of consent.
- Pending and ready states as seen from both sites: whether each admin can
  tell when setup is complete and whether reverse sharing is implied.
- Recovery guidance when the other admin has not acted, an invitation has
  expired, or an admin returns to setup after an interruption.

## Suggested tours

- **First-time admin tour:** Follow the same setup from both admins' points
  of view; note where they need outside help.
- **Interrupted handoff tour:** Return to an approved pending or expired
  invitation and explore what the UI says is safe to do next.

## Setup and oracles

Use the [pilot prerequisites][pilot] with two approved installations, one
admin from each organization, and the agreed aliases Green (Source) and
Blue (Destination). If prerequisites or approvals are missing, mark the
session blocked rather than enabling delivery. Compare both sites' displayed
states with the [Peer Connection reference][peer]. Readiness is not
proof of delivery, retention, or Search visibility.

## Out of scope

- Local graph connector setup, Exchange delivery, and recipient discovery.
- Protocol testing, revocation, and destructive cleanup.

## Deliverables

- PROOF debrief at session end using the `exploratory-testing` debrief template.
  Record where each admin hesitated, which site owned the next action, and
  what showed readiness on each side. Do not retain invitation bundles,
  credentials, or raw endpoint URLs in evidence.
- Defects as `BUG-*` via `bug-repro-builder`, with sanitized evidence.
- Coverage notes: areas explored, blocked, or left unvisited.
- If you sought help, note where you got stuck, whether Scout helped you
  continue, and whether you needed the fallback. Keep evidence sanitized.

[scout]: ../../docs/how-to/get-started-with-scg-scout.md#find-scout-and-check-chat
[pilot]: ../../docs/how-to/evaluate-a-two-site-workdown-pilot.md
[peer]: ../../docs/reference/peer-connections.md
