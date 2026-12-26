# Package specifications

<!-- cspell:words Workdown -->

Use these specs to understand what each source package owns today and evaluate
where reuse would help. The rows follow code ownership, not proposed npm
packages. No extraction, upstream change, or dependency swap is approved here.

| Area | Source | Current spec |
| --- | --- | --- |
| Workdown format and Jira profile | [`src/workdown/`][workdown-src], [Jira adapter][jira-src] | [Workdown][workdown] |
| Exchange lifecycle | [`src/exchange/`][exchange-src], [`src/exchange/exchange-commands.ts`][exchange-entry] | [Exchange][exchange] |
| Peer trust and delivery | [`src/peer-connection/`][peer-src], [`src/peer-handshake.ts`][peer-entry] | [Peer Connection][peer] |
| Graph and Automation | [`src/publication/`][publication-src], [Teamwork Graph adapter][graph-src] | [Publication][publication] |
| Logs and admin UI | [`src/logging/`][logging-src], [`src/frontend/`][frontend-src] | [Logging][logging], [Forge entry points][forge] |
| Runtime and API composition | [`src/index.ts`][index-src], [`src/rpc/`][rpc-src], [manifest][manifest] | [Forge entry points][forge] |

## Proposed development and verification tooling

- [Jira sample-data utility](jira-sample-data.md)
- [Operator-run Workdown verification](operator-run-verification.md)

## Proposed upstream changes

- [RPC error data before handler execution](rpc-pre-handler-error-data.md)

## UI specifications

- [Automation webhook settings](automation-webhook/UI_SPEC.md)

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
  art. Use the package specs and implementation for current behavior.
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
