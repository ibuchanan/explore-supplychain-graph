# Roles and surfaces

<!-- cspell:words Supplychain Workdown Rovo -->

Supplychain Graph installs on each Jira site separately. Every surface reads
and changes only the site it runs on, and checks the caller's role on the
server. A hidden button is never the access control.

| Surface                                          | Where                                                      | Who can use it                                                        | What it does                                                                                                   |
| ------------------------------------------------ | ---------------------------------------------------------- | --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| **Workdown** graph connector                     | Organization admin, **Connected apps**                     | Organization admin                                                    | Connects the app to the site's Teamwork Graph. Needed on any site that receives Workdown.                      |
| **Workdown admin → Connectors**                  | Jira admin apps page                                       | Jira Site Admin                                                       | Shows this site's IDs; creates, imports, accepts, and revokes [Peer Connections](peer-connections.md).         |
| **Peer Connection details → Automation webhook** | **Connectors → View details** on an active **Receive** row | Destination Site Admin                                                | Configures, replaces, or removes the [webhook](publication-and-automation.md#automation-webhook-notification). |
| **Workdown admin → Logs**                        | Jira admin apps page                                       | Jira Site Admin                                                       | Reads this site's Audit and Operational [logs](logs.md).                                                       |
| **Project settings → Workdown Bug sharing**      | Jira project settings                                      | Project Admin of that project                                         | Shares the project's eligible Bugs over one ready outgoing Connection, or **Off**.                             |
| **Received Workdown** page                       | Opened from a Bug Workdown result in Rovo Search           | Any authenticated user on the Destination                             | Shows a received Bug and its exact Workdown.                                                                   |
| **SCG Scout**                                    | Jira Rovo Chat, on Rovo-enabled sites                      | Any user; some Actions need a role                                    | Answers questions and runs read-only [Actions](scout-actions.md).                                              |
| **Read received Workdown**                       | Jira Automation rule action                                | A rule whose Automation connection is an active Destination Jira user | Reads the retained Workdown into a rule.                                                                       |
| Rovo Search                                      | Destination site                                           | Any authenticated user                                                | Finds published Workdown, with **Type: Document**.                                                             |
| Development JSON-RPC endpoint                    | Authenticated web trigger                                  | Developers with deployed-test credentials                             | Runs Commands directly, including `exchange.start` for an Epic. Not an end-user surface.                       |

Task guides: [set up a Workdown connection][setup] (graph connector and Peer
Connections), [configure a Destination Automation webhook][webhook] (webhook
and **Read received Workdown**), [inspect a received Bug][viewer],
[get started with SCG Scout][scout], and
[find a published Workdown in Rovo Search][search].

## Roles

| Role               | Jira permission                         | Responsible for                                                            |
| ------------------ | --------------------------------------- | -------------------------------------------------------------------------- |
| Site Admin         | **Administer Jira** (global)            | Peer Connections, Automation webhooks, and logs on their own site.         |
| Project Admin      | **Administer Projects** for the project | Choosing what to share from that project: Bug sharing, and Epic Exchanges. |
| Destination reader | Can sign in to the Destination site     | Reading shared Workdown. No Source access is needed or granted.            |
| Organization admin | Manages **Connected apps**              | Connecting the Workdown graph connector.                                   |

A Peer Connection needs a Site Admin on each site. After it is ready, Source
Project Admins decide what and when to share without a Destination approval.

## Each site sees only itself

- The Source sees what it prepared and what delivery it recorded. The
  Destination sees what it retained, published, and notified. Checking the
  other side means using Chat or the admin UI on that site.
- A Peer Connection has the same Connection ID on both sites, but each site
  keeps its own status, logs, and clock.
- Source Jira permissions do not carry over. Shared Workdown is visible to
  everyone within the Destination site's access boundary.
- Development loopback lets one site be both Source and Destination for
  testing. It never sends Automation notifications and is never used as a
  fallback for real delivery.

[setup]: ../how-to/set-up-a-workdown-connection.md
[webhook]: ../how-to/configure-a-destination-automation-webhook.md
[viewer]: ../how-to/inspect-a-received-bug-workdown.md
[scout]: ../how-to/get-started-with-scg-scout.md
[search]: ../how-to/find-a-published-workdown-in-rovo-search.md
