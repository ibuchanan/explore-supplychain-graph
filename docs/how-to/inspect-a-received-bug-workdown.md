# Inspect a received Bug Workdown on the destination site

<!-- cspell:words Rovo Workdown -->

Use the viewer to see what the Source site shared and decide what to do on
the Destination. In this guide, **Green** is the Source and **Blue** is the
Destination. You need access to Jira on Blue, not Site Admin access or
permission to open the original Bug on Green.

The viewer is implemented and locally tested. Live Rovo Search navigation to
it is a [two-site pilot check][pilot], not a verified installation result.

## Open the received copy

1. In **Rovo Search on Blue**, search for distinctive words from a newly
   published Bug's title or description, and filter to **Type: Document**.
   A Jira issue result is not the Workdown document.
2. Open the Workdown result. For a new peer Bug publication from the viewer
   version of the app, the result is intended to open **Received Workdown**
   on Blue. The viewer reads the latest retained snapshot; it may be newer
   than the Search result.
3. Read the title, description, source key, status, priority, and last-updated
   time. These describe the Green Bug, not a local Jira issue. **Open issue on
   Source site** is a separate link to Green and may require Green permissions.

A result that was already indexed can still open Green. There is no backfill
or forced re-indexing; a later normal publication can refresh the link. If a
new result is missing, verify graph acknowledgment separately from Search and
allow for indexing delay. If the viewer says the link is unavailable, check
that you are on Blue and ask a Site Admin to confirm the incoming connection
is still active. If you have the incoming connection ID and document ARI, use
[Scout to read the retained copy][scout]. A Green Jira URL alone is not enough.

## Inspect the fields for Automation

Expand **Automation details** to see the exact retained Workdown and select
**Copy Workdown**. Use **Connection ID** and **Document ARI** together to
identify the received copy. **Latest retained sequence** identifies the version
you are inspecting; it may differ from the sequence in an earlier webhook.
The [viewer reference][viewer-ref] lists everything the page shows.

The [Bug profile][profile] includes the source identity and URL, title,
description, source status, priority, and source modification time when
present. It does not include Jira comments, attachments, people fields, or
custom fields. Don't design rules that depend on those fields.

For an automated rule, follow the [webhook setup guide][automation]. The
webhook carries only `connection`, `document`, and `updateSequenceNumber`; see
the [notification reference][notification].
To act on the Bug's contents, add **Read received Workdown** on Blue and use
its returned sequence. Start with a Blue-local triage action that won't
create duplicate work on retries.

Inspecting a Bug or acting on it in Blue does not write back to Green. Agree
separately on which findings Green needs and who sends them. The incoming
[Peer Connection][peer] cannot be reused for reverse sharing. See [how
cross-site Bug traceability works][traceability] for where to record evidence
and what does not travel back automatically.

[pilot]: evaluate-a-two-site-workdown-pilot.md#verify-the-received-bug-viewer
[scout]: get-started-with-scg-scout.md#read-received-workdown
[profile]: ../reference/workdown-profiles.md#bug-profile-jira-bug
[automation]: configure-a-destination-automation-webhook.md
[peer]: ../reference/peer-connections.md
[traceability]: ../explanation/why-supplychain-graph-shares-work-packages.md
[viewer-ref]: ../reference/publication-and-automation.md#received-workdown-viewer
[notification]: ../reference/publication-and-automation.md#automation-webhook-notification
