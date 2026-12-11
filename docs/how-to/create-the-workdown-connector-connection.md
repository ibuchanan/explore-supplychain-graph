# Connect the Workdown graph connector

<!-- cspell:words Workdown workdown supplychain Rovo -->

Use this guide if you are an organization admin connecting the Workdown
Teamwork Graph connector to an installed **development** site. This configures
one site's graph connection; it does not share an Epic or connect two sites.

## Before you start

- Confirm the `explore-supplychain-graph` Forge app is installed on the intended
  Jira development site, with its current permissions. If not, ask the app
  operator to follow [development setup](../../README.md#set-up-a-development-installation).
- Sign in with an organization admin account that can manage the site's
  **Connected apps** settings.
- Use only content approved for visibility to users in the destination
  workspace. The connector does not copy source Jira permissions. See the
  [disclosure warning](../../specs/adr/0002-workdown-disclosure-boundary.md).

## Connect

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

## What “connected” means

The connection lets this app use the Workdown graph connector on this site.
It does **not** publish an Epic, prove that Teamwork Graph accepted a document,
or make a connection to another site. Creating the connection saves the local
binding; a separate Exchange is needed to publish content.

If setup reports an error, stop rather than creating another connection. Ask
the app operator to check **Forge development runtime logs** for
`workdown.graph.connection` with outcome `bound`. Use Forge logs for this
connection callback—not **Workdown admin → Logs**, which shows the app's stored
audit and selected operational events. `bound` means the app saved the local
binding; it does not prove document ingestion. See the
[developer troubleshooting steps](../../DEVELOPMENT.md#troubleshoot-retained-but-unpublished-documents).

To verify publication, use the approved
[deployed Publication check](../../DEVELOPMENT.md#run-approved-cloud-checks),
then check Search separately with the
[Rovo Search guide](find-a-published-workdown-in-rovo-search.md). Those checks
may publish content; they are not part of connecting the app.

## Disconnecting is destructive

Do not disconnect and reconnect as a diagnostic reset. Atlassian deletes data
ingested through this connector when it is disconnected. If disconnection is
needed, agree on the impact and preserve any required evidence first.
