# Charter - Recipient Workdown Discovery

<!-- cspell:words Workdown Rovo -->

**Mission:** Explore a Green Workdown shared to Blue as a Blue user without
Green Jira access to discover what helps or prevents the user from finding,
understanding, and acting on the shared work.

**Created from:** [Two-site pilot, P2, P4, and P7][pilot] and the
[Rovo Search guide][search].

**Target build / SHA:** (tester fills before session)  
**Time-box:** 90 min  
**Tester:** __________ **Date:** __________

**If you get stuck:** Open **SCG Scout** in [Rovo Chat on Blue][scout] and
ask what to try next. Use your own words and stay in the recipient role. If
Scout is unavailable or doesn't get you unstuck, use the
[Rovo Search guide][search].

## Areas

- Discovery in Blue Rovo Search: ordinary words from the parent description
  or an included child title, the **Type: Document** filter, and how the
  Workdown result stands out from Jira issues or unrelated matches.
- Result identity and provenance: whether the title, snippet, or link helps
  the user recognize the Green artifact and tell what was shared.
- Shared content and usefulness: whether the approved parent and child
  details give the user enough context to identify a next action in Blue
  without relying on omitted details or Green Jira access.
- Opening the result as the recipient: what remains useful when the link
  leads to Green Jira and the recipient cannot open the source Epic.
- Freshness and gaps: how a missing or older result looks to the recipient
  when Blue has already retained or published the expected version.

## Suggested tours

- **First-time recipient tour:** Start with a business question and no
  issue key; follow what the result itself gives the user.
- **Freshness tour:** Use a fresh approved artifact or update and note what
  the user sees before and after the matching result appears, if it does.

## Setup and oracles

Use an approved Green-to-Blue delivery, a Blue graph connector, and a
non-admin Blue account with no Green Jira access. Agree on synthetic content,
expected inclusions and exclusions, and a plausible Blue next action. Use
only content approved for the Blue workspace: source Jira permissions are
not copied. If actual remote delivery is unavailable, mark it blocked; a
loopback result is not cross-site evidence.

Compare the recipient's observations with the approved content and the
[disclosure boundary][disclosure]. Have the operator record the version
read through Blue-local `document.get` and Blue's ingestion acknowledgment
separately from what the recipient sees in Search. Acknowledgment is not
Search visibility, and a source link is not a local Workdown viewer.

## Out of scope

- Admin setup, webhook and Jira Automation execution, and cleanup.
- Search performance guarantees and grant changes on either site.

## Deliverables

- PROOF debrief at session end using the `exploratory-testing` debrief template.
  Record query, filter, result, link outcome, and recipient's proposed next
  action. If timing is observed, report the interval from last miss to first
  matching hit; a miss within the session does not prove permanent absence.
- Defects as `BUG-*` via `bug-repro-builder`, with sanitized evidence.
- Coverage notes: areas explored, blocked, or left unvisited.
- If you sought help, note where you got stuck, whether Scout helped you
  continue, and whether you needed the fallback. Keep evidence sanitized.

[scout]: ../../docs/how-to/get-started-with-scg-scout.md#find-scout-and-check-chat
[pilot]: ../../docs/how-to/evaluate-a-two-site-workdown-pilot.md
[search]: ../../docs/how-to/find-a-published-workdown-in-rovo-search.md
[disclosure]: ../../specs/adr/0002-workdown-disclosure-boundary.md
