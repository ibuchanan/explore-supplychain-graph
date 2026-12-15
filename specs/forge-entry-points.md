# Forge entry points and Command contract

<!-- cspell:words Workdown webtrigger Rovo -->

[The manifest][manifest] binds the app's Jira admin UI, resolver, development
JSON-RPC webtriggers, peer trigger, Jira event trigger, graph connector, and
retry consumer. It also registers **SCG Scout** in Jira Rovo Chat on Rovo-enabled
installations, with [bundled versioned guidance](../resources/scg-scout/guidance.md).
Scout currently provides instructions only: no chat Actions, Command execution,
or live-state checks are enabled. Its declaration, prompt resource, and
capability references are checked by
[`test/scout/scout-package.test.ts`](../test/scout/scout-package.test.ts).
Existing end-user guides remain available as a fallback.

[`src/index.ts`][entry] and [`src/rpc/`][rpc-source] compose the
app's runtime entry points and Command handlers. [`src/frontend/`][ui] owns
UI Kit rendering and browser-side workflows, not tenant authorization.

## Authority and data boundaries

- [OpenRPC][contract] is the binding Command contract. Generate types, policy,
  and validators from it; don't maintain a second table of parameter schemas
  here. `publication.published` is an internal notification, not a Forge event.
- Development HTTP RPC authenticates the caller and binds the Jira site to
  trusted installation context. Caller parameters never select the tenant.
  The peer trigger is separate and uses [Peer Connection][peer] trust.
  The admin UI uses Forge Bridge and a resolver that rechecks authority on
  the server. Hiding an action in UI Kit does not secure the Command.
- [`src/adapters/jira/`][jira] owns Jira client, request budgeting, and event
  admission. Jira events use the retained principal's authorized reads; there
  is no app-level fallback for a denied disclosure. [`src/adapters/twg/`][graph]
  owns the product API behind the [Publication][publication] boundary.
- Only contract types cross into the frontend. The frontend import check is
  part of the [development loop][development]. The manifest remains the
  source of truth for runtime bindings, scopes, egress, and storage entities.

## Reuse question

The app already consumes `@forge-ahead/rpc`, but owns the contract generation
and numeric-bound validation it relies on. Before moving a generator or
adapter upstream, show that it preserves validation, admission policy, and
public discovery behavior against app fixtures. Keep Forge bindings, tenant
selection, and Workdown authorization app-owned. Reusing an existing library
is not a reason to expand scopes or combine entry points with distinct trust.

[manifest]: ../manifest.yml
[entry]: ../src/index.ts
[rpc-source]: ../src/rpc/
[ui]: ../src/frontend/
[contract]: ../src/rpc/openrpc.json
[peer]: peer-connection.md
[jira]: ../src/adapters/jira/
[graph]: ../src/adapters/twg/
[publication]: publication.md
[development]: ../DEVELOPMENT.md#edit-and-check-locally
