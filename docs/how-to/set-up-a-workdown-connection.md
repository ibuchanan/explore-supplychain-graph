# Set up a Workdown connection between two sites

<!-- cspell:words Workdown workdown supplychain Rovo -->

Use this guide to set up Workdown sharing from one Jira site (the **Source**)
to another (the **Destination**). Setup has two parts, and sharing needs both:

1. **Graph connection**: each site's admin connects the Workdown Teamwork Graph
   connector to the app. This is local to one site.
2. **Peer Connection**: the two Site Admins complete a handshake that makes
   the Source's one-way trust of the Destination. Sharing is one-way; for the
   other direction, make a second Peer Connection.

Neither part publishes an Epic. A Peer Connection delivers Workdown to the
Destination, which ingests it through its own graph connection.

**Single site (development or loopback):** you only need Part 1.

The two sites are called **Blue** and **Green**. Either can be the Source: the
direction is chosen when the invitation is created. The pilot and demo guides
share from Green to Blue. The setup walkthrough video goes the other way, from
Blue to Green, so its Blue admin creates the invitation and its Green admin
sends the IDs and accepts.

## Before you start

- Confirm the `explore-supplychain-graph` Forge app is installed on each Jira
  development site, with its current permissions. If not, ask the app operator
  to follow [development setup](../../README.md#set-up-a-development-installation).
- You need an organization admin who can manage the site's **Connected apps**
  settings for Part 1, and a Jira Site Admin for Part 2. On each site these
  can be the same person. See [Roles and surfaces][roles].
- Use only content approved for visibility to users in the Destination. The
  connector does not copy source Jira permissions. See the
  [disclosure warning](../../specs/adr/0002-workdown-disclosure-boundary.md).
- A Source site can have up to 10 outgoing Peer Connections, counting pending
  invitations that have not expired. If the Source is at the limit, revoke a
  connection it no longer needs before you create the invitation. See
  [Limits](../reference/limits.md#peer-connections).

## Part 1: Connect the graph connector (each site)

The Destination needs this to ingest what it receives, so do it there before
you share. The Peer Connection handshake does not check for it: a Peer
Connection can be ready on a site that cannot yet ingest. The docs do not say
the Source needs it, so connect it there only if your admins want one pass.

1. In [Atlassian Administration](https://admin.atlassian.com/), select the
   organization and Jira site where the app is installed.
2. Open **Apps → Connected apps**, find `explore-supplychain-graph`, then select
   **View app details**. Check that you have the right app and site.
3. Open **Connections**. Under **Teamwork Graph connectors**, find **Workdown**
   and select **Connect**.
4. If asked for a nickname, enter a descriptive, non-secret label, such as
   **Workdown development**. Do not enter a token, URL, Epic key, or connection
   ID; the app has no connector-specific fields to fill in.
5. Review the displayed details and confirm **Connect**. Confirm that the
   connection appears for the intended site.

### What “connected” means

The connection lets this app use the Workdown graph connector on this site.
It does **not** publish an Epic, prove that Teamwork Graph accepted a document,
or connect to another site. Creating it saves the local binding.

The app learns about the connection only from the callback Atlassian makes when
it is created, updated, or deleted, and saves the connection ID. It has no way
to ask Atlassian whether the connection is still there or whether documents
appear in Rovo Search. Confirm that by checking Search with the
[Rovo Search guide](find-a-published-workdown-in-rovo-search.md).

If setup reports an error, stop rather than creating another connection. Ask
the app operator to check **Forge development runtime logs** for
`workdown.graph.connection` with outcome `bound`. Use Forge logs for this
connection callback, not **Workdown admin → Logs**, which shows the app's stored
audit and selected operational events. `bound` means the app saved the local
binding; it does not prove document ingestion. See the
[developer troubleshooting steps](../../DEVELOPMENT.md#troubleshoot-retained-but-unpublished-documents).

### Disconnecting is destructive

Do not disconnect and reconnect as a diagnostic reset. Atlassian deletes data
ingested through this connector when it is disconnected. If disconnection is
needed, agree on the impact and preserve any required evidence first. After a
reconnect, the app replays only versions that were already published; see
[connector replacement][replay].

## Part 2: Establish the Peer Connection (two admins)

Both admins use **Workdown admin → Connectors** on their own site.

### What passes between the admins

| Step | From        | To          | What                                                       |
| ---- | ----------- | ----------- | ---------------------------------------------------------- |
| 1    | Destination | Source      | Destination **Jira cloud ID** and **Forge environment ID** |
| 2    | Source      | Destination | The **Invitation** text (the invitation bundle)            |

Use Teams, Slack, email, or any channel both admins trust. The app does not
deliver either item. It cannot: until the handshake is done, the two sites have
no safe way to talk to each other, so the app sends no webhook, HTTP request, or
email on your behalf. Creating an invitation only creates it locally.

Keep invitation bundles out of tickets, shared evidence, and Rovo Chat.

### Steps

1. **Destination admin:** open **Workdown admin → Connectors** and copy your
   **Jira cloud ID** and **Forge environment ID**. Send both to the Source
   admin.
2. **Source admin:** open **Workdown admin → Connectors**, choose
   **Create connection**, then **Invite to send**. Paste the Destination's
   cloud ID and environment ID, then choose **Create invitation**.
3. **Source admin:** select and copy the text in the **Invitation** box (there
   is no copy button) and send it to the Destination admin.
4. **Destination admin:** on **Connectors**, choose **Create connection**, then
   **Import invitation to receive**. Paste the bundle and choose **Import**.
   Nothing appears on the Destination until this step.
5. **Destination admin:** the imported connection shows as **Pending**. Check
   the Source and Destination identities, the direction, and the expiry, then
   choose **Accept**.
6. **Both admins:** refresh and check your own row. Wait for the connection to
   become ready.

### Reading the result

A **Pending** row, **Accepting**, **Invitation expired**, **Acceptance
unconfirmed**, or **Readiness unconfirmed** is not a working connection.
**Readiness unconfirmed** means this site accepted but has not heard
confirmation from the other, so check the other site's row before repeating
anything. If the Destination shows **Retry readiness**, use it; do not create a
new invitation. [Peer Connections][statuses] lists every status and the
fields SCG Scout reports for each row.

### If a step is unconfirmed

Open **Workdown admin → Logs → Operational** on the site where you clicked and
find the `workdown.connection.setup` event, for example stage `accept-outbound`,
outcome `unconfirmed`, reason `peer-unconfirmed`. Its `detail` and `peerStatus`
say why. The [setup events reference][setup-events] lists every stage,
outcome, reason, and detail:

| `detail`             | `peerStatus` | Meaning and next step                                                                                                                                         |
| -------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `request-failed`     | none         | No usable reply: a timeout (4 seconds), blocked or redirected request. Retry once; if it repeats, ask the app operator to check egress and Forge logs.        |
| `unsigned-reply`     | 404          | The other site refused or did not recognize the request, and does not say why. Ask its admin to read their log, below.                                        |
| `unsigned-reply`     | 503          | The other site hit an error. Ask its operator to check Forge logs.                                                                                            |
| `unsigned-reply`     | other        | The platform did not reach the app, for example an uninstalled or different app version. Ask the operator.                                                    |
| `unexpected-reply`   | any          | A signed but unexpected answer. Check that both sites run the same app version.                                                                               |
| `send-window-closed` | none         | The three sends or ten minutes for this step are used. Retrying will not send. Revoke the Destination row and ask the Source Site Admin for a new invitation. |
| `invitation-expired` | none         | The invitation expired. The Source creates a new one.                                                                                                         |

On the other site, look for `accept-peer` or `ready-peer` events with outcome
`refused` and reason `invitation`. Detail `wrong-state` means the connection is
not an open outgoing one there, or was revoked. Detail `not-acceptable` means
the request did not match the invitation, or the invitation had expired. These
events deliberately carry no Connection ID, because the caller was not yet
authenticated.

### Other setup errors

- `authorization`: Ask a Site Admin to perform the step on the intended site.
- `same-site` or `destination-mismatch`: Confirm the intended Destination's
  cloud ID and environment ID with its admin before recreating the invitation.
- `expired`: Ask the Source admin to create a fresh invitation.
- `malformed`: Re-copy the full Invitation box through the approved private
  channel. Do not edit the text or paste it into Chat.
- `already-recorded`: Check the existing row before creating another invitation.
- `connection-limit`: This site already has 10 outgoing Peer Connections,
  counting pending invitations that have not expired. Revoke one you no longer
  need, or let a pending invitation expire, then create the invitation again.
- `storage` or `audit`: Check the local row before repeating the step.
- `secret-unavailable` or `request-changed`: Ask the maintainer to review the
  saved setup state before retrying.
- `binding`: Ask the app maintainer to check the local installation or endpoint.
  If `peer-endpoint-lookup-failed` or `peer-endpoint-invalid` occurs at `invite`,
  the Source stopped before issuing a bundle or contacting the Destination.
  This does not indicate a bad Destination ID. Share the site, UI step, UTC
  time, safe reason, detail, and trace ID privately, not the full endpoint or
  raw logs. Include the `peerEndpointIssue` label if present.

SCG Scout can list this site's connections and read these logs for a Site
Admin, but not create, import, or accept an invitation. For the error codes
these steps can return, see [Peer Connection errors][errors].

## Next steps

To end a connection later, either admin revokes their own row; see
[revocation][revocation] for what the other site and the Destination's content
go through.

To verify publication, use the approved
[deployed Publication check](../../DEVELOPMENT.md#run-approved-cloud-checks),
then check Search separately with the
[Rovo Search guide](find-a-published-workdown-in-rovo-search.md). Those checks
may publish content; they are not part of connecting.

[roles]: ../reference/roles-and-surfaces.md
[replay]: ../reference/publication-and-automation.md#connector-replacement
[statuses]: ../reference/peer-connections.md#status-in-workdown-admin
[setup-events]: ../reference/logs.md#peer-connection-setup-events
[errors]: ../reference/command-errors.md#peer-connection-errors
[revocation]: ../reference/peer-connections.md#revocation
