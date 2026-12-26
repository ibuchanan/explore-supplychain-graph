# UI specification: Received Bug Workdown viewer

<!-- cspell:words Rovo Workdown -->

**Status:** Implemented v1 design. Installed click-through remains a pilot
check. Current behavior is in
[Publication and Automation](../../docs/reference/publication-and-automation.md#received-workdown-viewer).

## 1. Strategy and scope

- **User goal:** Inspect what Blue actually received so a recipient can triage
  a Bug or decide which fields to use in a Blue Automation rule.
- **Posture:** Transient, read-only inspection. The viewer is not a Jira issue
  editor or an Automation rule builder.
- **Placement:** A Blue-local Jira app page opened directly from a Bug Workdown
  result in Blue's Rovo Search. A Blue recipient does not need Site Admin
  permissions, Green Jira access, or identifiers copied from logs.
- **Rollout:** Apply the viewer link to new normal Bug Publications. Do not
  backfill or force republishing; unchanged indexed results keep their Green
  links unless a later normal Publication refreshes them. Do not replay
  Automation to change links. Epic navigation is unchanged.
- **Out of scope:** Inbox or catalog, version history, Jira issue creation or
  edits, and feedback or write-back to Green.

## 2. Structure and skeleton

1. In Blue's Rovo Search, open a newly published Bug Workdown result. The
   link opens the viewer on Blue with the exact incoming connection and
   document reference; recipients do not enter either manually.
2. Read the **Received Bug** snapshot: title and description first, with the
   source key, source status, priority, and source last-updated time. Show
   absent fields as **Not provided**, not inferred values or local Jira state.
3. Expand **Automation details** to inspect the exact retained Workdown text
   and copy it with **Copy Workdown**. Show the incoming connection ID,
   document ARI, and **Latest retained sequence**. These describe the loaded
   snapshot, not necessarily the version indexed in Search or announced by a
   webhook. Show the original text rather than rebuilding it from fields.
4. **Open source issue on Green** is a separate, optional link. It may require
   Green Jira access. Never redirect there on viewer failure.

Use the existing Blue-local [`document.get`][exchange] read semantics. Check
trusted local installation and reader access server-side; the link identifies
content, but grants no access. Read the latest retained copy without a Green
request. A revoked connection must not expose the snapshot. Render received
content as data, not executable markup. Keep the source link separate from
content rendering, and keep raw Workdown and credentials out of diagnostics.

## 3. State matrix

| State | Recipient experience |
| --- | --- |
| **Ideal** | Show the readable snapshot and collapsed Automation details. The source link is optional. |
| **Loading** | Show a labeled loading indicator. Do not show the previous document's content or enable copying while loading. |
| **Empty** | For an authorized read with no retained snapshot, show **No received Workdown is available for this link**. Do not send the user to Green. |
| **Error** | For a temporary failure, offer **Retry**. For invalid or inaccessible references, show a generic unavailable message without confirming that a restricted document exists. |

## 4. Edge cases and pilot checks

- Long titles, descriptions, URLs, and ARIs wrap or remain contained at narrow
  widths. The expandable details and copy action are keyboard accessible.
- A stale search result may open a newer snapshot; keep identity and sequence
  consistent with the displayed content. A withdrawn or revoked reference
  never falls back to cached content or a Green lookup.
- In a two-site pilot, a Blue recipient without Green or admin access opens a
  newly indexed Bug result and verifies the view stays on Blue. Compare the raw
  text and sequence to Blue's retained read. Confirm the separate source link
  still targets Green and a result not republished retains its old URL.
- Treat acceptance by Teamwork Graph, Search indexing, and click-through as
  separate checks. Verify that the connector accepts the proposed Blue-local
  URL and that Rovo opens it before treating direct navigation as supported.

[exchange]: ../exchange.md#start-retain-and-read
