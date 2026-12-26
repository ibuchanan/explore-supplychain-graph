# Package specifications

<!-- cspell:words Workdown -->

Use these specs to understand what each source package owns today and evaluate
where reuse would help. The rows follow code ownership, not proposed npm
packages. No extraction, upstream change, or dependency swap is approved here.

Behavior an operator can observe, such as statuses, limits, log reasons,
error codes, Workdown fields, and webhook payloads, lives in the
[reference documentation](../docs/reference/), where SCG Scout can read it.
Update the reference page with any change to that behavior. The specs keep the
implementation obligations, evidence, and reuse questions behind it.

| Area | Source | Current spec | Reference |
| --- | --- | --- | --- |
| Workdown format and Jira profile | [`src/workdown/`][workdown-src], [Jira adapter][jira-src] | [Workdown][workdown] | [Format][ref-format], [Profiles][ref-profiles] |
| Exchange lifecycle | [`src/exchange/`][exchange-src], [`src/exchange/exchange-commands.ts`][exchange-entry] | [Exchange][exchange] | [Exchange lifecycle][ref-exchange] |
| Peer trust and delivery | [`src/peer-connection/`][peer-src], [`src/peer-handshake.ts`][peer-entry] | [Peer Connection][peer] | [Peer Connections][ref-peer] |
| Graph and Automation | [`src/publication/`][publication-src], [Teamwork Graph adapter][graph-src] | [Publication][publication] | [Publication and Automation][ref-publication] |
| Logs and admin UI | [`src/logging/`][logging-src], [`src/frontend/`][frontend-src] | [Logging][logging], [Forge entry points][forge] | [Logs][ref-logs], [Roles and surfaces][ref-roles] |
| Runtime and API composition | [`src/index.ts`][index-src], [`src/rpc/`][rpc-src], [manifest][manifest] | [Forge entry points][forge] | [Scout Actions][ref-scout], [Command errors][ref-errors] |

## Proposed development and verification tooling

- [Jira sample-data utility](jira-sample-data.md)
- [Operator-run Workdown verification](operator-run-verification.md)

## Proposed upstream changes

- Command runtime extensions for `@forge-ahead/rpc`: proposed in the
  `forge-ahead-rpc` repository as `specs/rpc-upstream-extensions.md`. It
  absorbs the earlier proposal for RPC error data before handler execution.

## Product specifications

- [SCG Scout](scg-scout.md)
- [Test traceability mapping](test-traceability.md)

Implemented UI specifications for Bug sharing, the Received Workdown viewer,
and Automation webhook settings are kept in [design history](design-history/).

## How to evaluate a move

Compare keeping the code in the app, extracting a library, and contributing an
extension to an existing dependency. For each option, identify a real second
consumer, the smallest useful interface, the policy that must stay with this
app, and who would own compatibility and releases. Reuse an interface or a test
fixture first if that meets the need without creating a package. A shared module
must preserve the behavior and trust boundaries below; an attractive name or
similar feature is not evidence that an upstream library can replace it.

- [ADRs](adr/) record decisions that still constrain the app.
- [Evidence](evidence/) preserves dated tests and research. A passing scenario
  is evidence for that installation and version, not a platform guarantee.
  See also [web trigger admission evidence](evidence/webtrigger-admission.md).
- [Design history](design-history/) preserves earlier scope, UI plans, and prior
  art. Use the reference documentation, package specs, and implementation for
  current behavior.
- [Project explanation](../docs/explanation/why-supplychain-graph-shares-work-packages.md)
  provides the purpose and trade-offs, not an API or deployment reference.

[workdown-src]: ../src/workdown/
[jira-src]: ../src/adapters/jira/
[exchange-src]: ../src/exchange/
[exchange-entry]: ../src/exchange/exchange-commands.ts
[peer-src]: ../src/peer-connection/
[peer-entry]: ../src/peer-handshake.ts
[publication-src]: ../src/publication/
[graph-src]: ../src/adapters/twg/
[logging-src]: ../src/logging/
[frontend-src]: ../src/frontend/
[index-src]: ../src/index.ts
[rpc-src]: ../src/rpc/
[manifest]: ../manifest.yml
[workdown]: workdown-spec.md
[exchange]: exchange.md
[peer]: peer-connection.md
[publication]: publication.md
[logging]: logging.md
[forge]: forge-entry-points.md
[ref-format]: ../docs/reference/workdown-format.md
[ref-profiles]: ../docs/reference/workdown-profiles.md
[ref-exchange]: ../docs/reference/exchange-lifecycle.md
[ref-peer]: ../docs/reference/peer-connections.md
[ref-publication]: ../docs/reference/publication-and-automation.md
[ref-logs]: ../docs/reference/logs.md
[ref-roles]: ../docs/reference/roles-and-surfaces.md
[ref-scout]: ../docs/reference/scout-actions.md
[ref-errors]: ../docs/reference/command-errors.md
