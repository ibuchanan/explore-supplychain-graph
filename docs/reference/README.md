# Supplychain Graph reference

<!-- cspell:words Supplychain Workdown Frontmatter Rovo -->

These pages describe the installed release's behavior that operators, Site
Admins, Project Admins, and Destination readers can observe. They are facts to
look up, not procedures: for steps, use the
[how-to guides](../how-to/) and [tutorials](../tutorials/). For why the app
works this way, read the
[explanation](../explanation/why-supplychain-graph-shares-work-packages.md).
SCG Scout can read every page here. Terms such as Peer Connection, Exchange,
and Publication are defined in the [glossary](../GLOSSARY.md).

| Page                                                        | Use it to look up                                                                                      |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| [Roles and surfaces](roles-and-surfaces.md)                 | Where each feature is, which site it runs on, and who can use it                                       |
| [Peer Connections](peer-connections.md)                     | Connection statuses, `connections.list` fields, invitations, and revocation                            |
| [Exchange lifecycle](exchange-lifecycle.md)                 | How sharing starts, versions, Jira refresh, retries, stage status, and withdrawal                      |
| [Publication and Automation](publication-and-automation.md) | Teamwork Graph ingestion, the webhook payload, the Automation action, and the Received Workdown viewer |
| [Workdown format](workdown-format.md)                       | Frontmatter fields, body structure, and how Jira rich text is rendered                                 |
| [Workdown profiles](workdown-profiles.md)                   | Which Jira work items can be exported or shared, and which fields each includes                        |
| [Logs](logs.md)                                             | Audit and Operational events, setup reasons and details, and maintainer-only diagnostics               |
| [Command errors](command-errors.md)                         | What each error code means and whether to retry                                                        |
| [SCG Scout Actions](scout-actions.md)                       | Each Scout Action's inputs, role, and result                                                           |
| [Limits](limits.md)                                         | Counts, sizes, retries, and time windows                                                               |

The [OpenRPC contract](../../src/rpc/openrpc.json) is the binding definition of
every Command's parameters and results. Decisions behind this behavior are
recorded as [ADRs](../../specs/adr/).
