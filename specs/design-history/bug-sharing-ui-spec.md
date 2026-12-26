# Bug sharing: Project Settings UI spec

<!-- cspell:words Workdown Rovo -->

Status: Implemented. Current behavior is in
[Exchange lifecycle](../../docs/reference/exchange-lifecycle.md#start-sharing)
and [Roles and surfaces](../../docs/reference/roles-and-surfaces.md). This
record keeps the approved design and its constraints.

The API uses `bugSharing.get` and `bugSharing.set` in the
[OpenRPC contract](../../src/rpc/openrpc.json). The API records the route and
queues a backfill for the existing Forge worker. Jira create and update events
queue individual Bugs. In Jira, open **Project settings → Workdown Bug sharing**
to view or change the project's route.

## Strategy and scope

A Jira Project Admin can opt a company-managed project into sharing its
eligible Bugs with one destination. Each Bug arrives as a standalone Workdown
that can be found in destination Rovo Search after indexing. Bugs need no Epic,
Story, or test link. Existing Epic sharing is unchanged. The starting point is
[the SCG Huddle decision](https://www.loom.com/share/50ab69cfd80e4307bc18c5cdef9f101e?t=1534).

## Placement and interaction

Add **Workdown Bug sharing** under Jira **Project settings**, using Forge UI
Kit and its standard Atlassian Design System components. Show the saved setting
and offer a single **Connector** selector: **Off** (default), or one ready
outgoing Peer Connection identified by destination. Do not list incoming,
revoked, or Development loopback connections as options. An explicit **Save**
commits the change; selecting an option alone does not share anything.

Before saving, explain that all eligible Bugs in the project will be shared,
including existing Bugs. Destination readers will not need access to the
source project. Descriptions can contain sensitive text and are not redacted.
Changing or turning off the route stops future sends on the old route; it does
not withdraw copies already delivered. Do not describe a saved route as proof
of delivery or indexing.

## States

| State | Behavior |
| --- | --- |
| Ideal | Show the saved Connector or Off; allow a new selection and explicit save. Confirm that settings were saved, not that Bugs were indexed. |
| Empty | If no ready outgoing Connector exists, explain that a Site Admin must set one up. If the saved Connector becomes unavailable, show that explicitly and allow turning sharing off. Never choose a replacement automatically. |
| Loading | Show loading on entry and disable repeated submissions while saving. |
| Error | Show a retryable load or save error without endpoints, credentials, or raw responses. Keep an unsaved selection available after a failed save. If access is denied, show no Connector details. |

## Edge cases and implementation constraints

- Use the stable Jira project ID and authorize reads and writes in the resolver
  using Jira's Project Admin permission. Recheck that the selected outgoing
  Peer Connection is ready on save and on delivery.
- Use the saving Project Admin as the background sharing principal.
  Recheck project administration and issue readability without falling back
  to app-level Jira access. Stop if that authorization is lost.
- Backfill existing Bugs in bounded pages after activation. Handle subsequent
  creation and updates through Jira events. Recheck that each Bug still belongs
  to the configured project and that queued work still matches the active route.
- Preserve the [Jira Bug profile](../../docs/reference/workdown-profiles.md#bug-profile-jira-bug) allowlist
  and fail-closed eligibility, including confirmed absence of issue-level
  security. This proposal extends approval from caller-scoped export to
  project-authorized background sharing; it does not broaden the content
  fields or enable sharing other types. Update the disclosure decision when
  approved.
- Reuse the peer Exchange and destination Publication path so retries and
  repeated events do not create duplicate destination documents. Do not create
  destination Jira issues or link a Bug to a destination work item.
