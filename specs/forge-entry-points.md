# Forge entry points and Command contract

<!-- cspell:words Workdown webtrigger Rovo -->

[The manifest][manifest] binds the app's Jira admin UI, resolver, development
JSON-RPC webtriggers, peer trigger, Jira event trigger, graph connector, and
retry consumer. It also registers **SCG Scout** in Jira Rovo Chat on Rovo-enabled
installations, with [bundled versioned guidance](../resources/scg-scout/guidance.md).
Scout exposes one **Export Workdown** GET Action with explicit `profile` and
`issue` strings. It previews an eligible local work item without retaining,
sharing, or publishing it; Exchange mutations and live-status Actions remain
disabled. Its declaration, prompt resource, and capability references are
checked by [`test/scout/scout-package.test.ts`](../test/scout/scout-package.test.ts).
Existing end-user guides remain available as a fallback.

### Scout preview boundary

The manifest's `scout-export` Action invokes
[`previewWorkdown`](../src/scout/export-action.ts), which calls the real Command
dispatcher with the fixed method `workdown.export`. The same OpenRPC validators,
Workdown output validation, disclosure policy, caller-scoped Jira reader, request
budget, and standard audit policy apply. There is no development HTTP call,
arbitrary method selector, or app-level read fallback. Audit failure retains the
existing noncritical policy for this read-only Command; audit records exclude
the Workdown body.

Authority comes from Forge's function **second argument**: `installContext`
identifies the local Jira site and `principal.accountId` must match an active
Atlassian user returned by caller-scoped Jira `myself`. Optional installation
metadata must agree with the runtime installation ID and contain the selected
context. Model input never supplies authority. Forge-added `payload.context` is
removed before Command validation; a supplied conflicting cloud ID denies the
call, but a matching value cannot grant access. Other extra inputs are rejected
by the Command validator. Only `{ ok: true, workdown }` or `{ ok: false, code }`
is returned, never raw errors or diagnostics. Bundled guidance treats the body
as data and explains safe failure codes without claiming an issue exists.

[`test/scout/export-action.test.ts`](../test/scout/export-action.test.ts) tests
the Action through the real dispatcher and audit publisher, with Forge/Jira
boundaries stubbed. It covers successful preview, invalid/injected input,
unverified identity, conflicting binding, denied/missing/secured work, and audit
failure policy. Local tests do not establish installed Rovo context delivery,
user consent behavior, or model obedience. No deployment or installed Chat smoke
check was performed for this slice. On an approved installation, verify a known
eligible preview and a safe denial, confirm no Exchange or Publication was
created, and inspect governed audit readback before claiming platform evidence.

Platform grounding: [Action function arguments][action-reference],
[common function context][function-context], [runtime app context][app-context],
and [caller-scoped Jira requests][jira-requests]. Missing authority fails closed;
there is no offline impersonation fallback if session access is unavailable.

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

[action-reference]: https://developer.atlassian.com/platform/forge/manifest-reference/modules/rovo-action/
[function-context]: https://developer.atlassian.com/platform/forge/function-reference/arguments/
[app-context]: https://developer.atlassian.com/platform/forge/runtime-reference/app-context-api/
[jira-requests]: https://developer.atlassian.com/platform/forge/apis-reference/fetch-api-product-requestjira/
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
