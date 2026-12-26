# Get started with SCG Scout

<!-- cspell:words Workdown Rovo -->

**SCG Scout** is the primary onboarding guide after the Forge app is installed.
Start in **Rovo Chat**. You do not need to enable the Jira Work item surface or
connect the Workdown graph connector to ask Scout a setup question.

## Find Scout and check Chat

1. Open Jira on the intended Rovo-enabled site. If the Forge app isn't installed,
   ask the app operator to follow [development setup][install].
2. Open **Rovo Chat** and select the agent named **SCG Scout**.
3. Ask **“How do we set up our first Peer Connection?”** Scout should explain
   what the Site Admins do and direct you to **Workdown admin**. A reply
   confirms Chat works on that site for your account, not that a Peer Connection
   or the Workdown graph connector is ready.

For a read-only check, ask Scout to preview an approved work item, for example,
“Preview `DEMO-42` as Workdown.” Give a Jira issue key or the full `/browse/KEY`
URL for the current site. Scout uses your permissions to read the work item and
selects the [profile][profiles] from Jira metadata. The preview does not
store, share, or publish anything. Scout can explain how to share an Epic, but
it cannot start an Exchange from Chat. Never paste credentials, invitation
bundles, or webhook URLs into Chat.

## Read received Workdown

For a newly published peer Bug, start with the [Destination viewer][bug-viewer]
when a Search result links to it. Use Scout when you have the exact receipt
reference or want to ask questions about the retained copy.

On the Destination site, ask Scout to read received Workdown and give the
exact Destination-local incoming Peer Connection ID and Workdown document ARI.
The viewer's **Automation details** show both. A Source Jira link alone is not
enough. Scout uses your access on the
Destination; you do not need access to the Source Jira issue.

Scout reports the latest retained update sequence and can answer questions
about fields in that copy. For a Bug, the description is not the Jira comment
thread: comments are not included. This read does not publish an update or
confirm that the retained copy is searchable.

## Enable Jira issue mentions and assignments

Chat is available by default on a Rovo-enabled installation. To assign Jira
issues to Scout or `@mention` Scout in issue comments, ask an admin who manages
Scout on the site to enable the **Work item** surface. This is optional and is
not required for onboarding in Chat.

On the intended site, the admin opens **Studio → Agents**, selects
**SCG Scout**, then opens **Configuration → Surfaces** and turns on
**Work item**. See [Atlassian's Jira work-item collaboration guide][jira-agents]
for the platform steps. If Scout or the toggle is missing, keep using Chat while
an admin checks the configuration; do not substitute a similarly named agent.

After enabling the surface, verify each workflow you plan to use on an approved
test issue: try a comment `@mention` or assign the issue to Scout, then check
that Scout responds as expected. Seeing the toggle on or Scout in a picker
only verifies configuration or discoverability; it does not tell you what issue
or comment context Scout gets. In Chat, give the explicit local issue key for a
Workdown preview rather than assuming Scout received the issue you have open.

## If you get stuck

- **Scout is missing in Chat:** Confirm the Jira site, the installed app release,
  and Rovo availability with the app operator. If Chat is unavailable, use the
  [static setup and pilot guides][guides].
- **Scout replies but cannot preview a work item:** Check that the item is a
  [supported type][profiles], that it is on the current site, and that your
  account can open it in Jira. If access is denied, ask the relevant Jira admin.
  [Command errors][errors] explains each error code Scout reports.
- **An invitation, import, or accept did not complete:** If you are a Site
  Admin, tell Scout which step failed and roughly when. Scout can list this
  site's Peer Connection rows and read this site's recent Operational setup
  events, then tell you which admin acts next. It reads only this site, cannot
  create, import, accept, or revoke anything, and cannot see the other site. If
  you are not a Site Admin, Scout will ask you to involve one. Don't paste
  invitation bundles into Chat. The [setup events][setup-events] reference
  explains each stage and reason.
- **Chat works but assignment or `@mention` does not:** Use Chat for Scout.
  This is not evidence that the Forge installation, graph connector, or Peer
  Connection is broken.
- **You need to verify the Workdown graph connection or publication:** Follow
  the [connector guide][connector] and [first Workdown tutorial][first-workdown].
  A Chat reply does not verify either step.

[SCG Scout Actions][actions] lists every Action, its inputs, the role it needs,
and what it returns. [Roles and surfaces][roles] shows which site and role each
task needs.

[bug-viewer]: inspect-a-received-bug-workdown.md
[install]: ../../README.md#set-up-a-development-installation
[guides]: ../../README.md#documentation
[jira-agents]: https://support.atlassian.com/jira-software-cloud/docs/collaborate-on-work-items-with-ai-agents/
[connector]: set-up-a-workdown-connection.md#part-1-connect-the-graph-connector-each-site
[first-workdown]: ../tutorials/publish-your-first-workdown.md
[profiles]: ../reference/workdown-profiles.md
[errors]: ../reference/command-errors.md
[setup-events]: ../reference/logs.md#peer-connection-setup-events
[actions]: ../reference/scout-actions.md
[roles]: ../reference/roles-and-surfaces.md
