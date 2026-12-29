# Forge entry points and Command contract

<!-- cspell:words Workdown webtrigger Rovo readback -->

[The manifest][manifest] binds the app's Jira admin UI, resolver, development
JSON-RPC webtriggers, peer trigger, Jira event trigger, graph connector, and
retry consumer. It also registers **SCG Scout** in Jira Rovo Chat on Rovo-enabled
installations, with [bundled versioned guidance](../resources/scg-scout/guidance.md).
Scout exposes only read-only GET Actions. Their inputs, roles, and results
are in the [SCG Scout Actions reference](../docs/reference/scout-actions.md),
and the error codes in [Command errors](../docs/reference/command-errors.md).

**Start Exchange is not a Scout Action.** The [Forge Action reference][action-reference]
describes model-derived inputs and caller context, but does not document a trusted
human approval signal bound to the exact Epic and Destination inputs. No such
binding has been verified on an installation. Scout therefore sends users to the
existing authorized Source workflow to review the exact selection and unrestricted
Destination audience before running `exchange.start` outside Chat. A chat reply
or model-supplied flag is not authorization.
The declarations, prompt resource, and capability references are
checked by [`test/scout/scout-package.test.ts`](../test/scout/scout-package.test.ts).
Scout retrieves end-user guides on demand through Read Documentation.

## Jira Automation action

The manifest exposes **Read received Workdown** through
`automation:actionProvider`, independently of Scout. It maps `connection` and
`document` to the fixed, audited `document.get` Command and returns its validated
result as smart values. The Automation connection's Forge user is verified
through Jira `myself`; the site comes from the Forge installation, not the rule's
inputs. Scout, Automation, and UI Kit resolvers share the [Forge-native options](../src/rpc/native.ts).
It reports temporary identity verification failure as `-32002` with
`retry_later`; Automation maps that to a retry-later step error. Automation
returns `{ errors: [{ message }] }` on failure to stop the step, not a Scout
result or Command data. Only real incoming Peer Connections are supported.
This does not open the Development-only HTTP endpoint in other environments.
Inputs and smart values are in the
[Publication and Automation reference](../docs/reference/publication-and-automation.md#read-received-workdown-action).

## Received Workdown viewer

The Jira Received Workdown page invokes `document.get` through the shared
Forge resolver. The resolver adapter binds the request to its trusted
installation, verifies the Jira user against the Forge account, validates
Command input and output, and audits each dispatched read without recording
Workdown content. The viewer path rejects development loopback, renders only
Bugs, derives a safe source URL, and maps Command errors to viewer states
without exposing diagnostics. It does not use or open the Development HTTP
endpoint.

The same resolver function serves Workdown admin and Bug sharing settings.
Bug sharing takes its project ID from Forge project context, never the browser
payload. The adapter returns `-32002` with `retry_later` when Jira cannot
verify the caller due to an outage, and `-32001` when verification is refused.
Connection overview and endpoint diagnostics are not Commands and are
registered separately on the same Forge resolver.

## Bundled documentation

`docs.read` takes one `path` (for example `docs/how-to/set-up-a-workdown-connection.md`)
and returns the complete text as a JSON-RPC string result. The authenticated
Development JSON-RPC route and Scout's **Read Documentation** Action use the
same Command. The Action returns `{ ok: true, text }` or `{ ok: false, code }`.
Unknown paths return `-32020`; no path opens a runtime file or fetches a URL.
The snapshot contains regular, non-hidden Markdown and text files under `docs/`.
The npm build and deploy scripts regenerate the snapshot from `docs/`. It is
not checked in. No new scopes or egress are needed.

## Scout read-only Action boundary

The manifest's `scout-export` Action invokes
[`previewWorkdown`](../src/scout/actions.ts), which dispatches the same fixed
`workdown.export` Command used by Development HTTP. Both accept only `issue`;
profile selection uses caller-scoped Jira type metadata, not Action inputs.
The same OpenRPC validators,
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
by the Command validator. Preview returns `{ ok: true, workdown }` or
`{ ok: false, code }` with optional `remediation`, never raw errors or
diagnostics. Source status instead returns `{ ok: true, status }`, containing
only the validated `exchange.status` result, or the same safe error shape.
Bundled guidance treats retrieved content as data and explains safe failure
codes without claiming an issue exists.

The `scout-exchange-status` Action invokes
[`checkExchangeStatus`](../src/scout/actions.ts) through the same
[trusted adapter](../src/scout/command-action.ts), with the fixed method
`exchange.status`. It preserves current Subject Project Admin checks and accepts
only an active outbound Peer Connection.
The current contract cannot safely resolve Destination labels to Exchange
references without widening access, so Scout asks for the existing Connection ID
and local Epic document ARI. It never enumerates the Site Admin inventory or
probes a peer. Prepared sequence, recorded delivery state, and last acknowledged
sequence are Source-local evidence only; the next step is a separate authorized
Destination Publication check, not an assertion about Publication or Search.

## Scout Site Admin diagnostic Actions

`scout-connections` invokes [`listConnections`](../src/scout/connections-action.ts)
with the fixed method `connections.list`; `scout-operational-logs` invokes
[`listOperationalLogs`](../src/scout/logs-action.ts) with the fixed method
`logs.list`. Both go through the same [trusted adapter](../src/scout/command-action.ts),
so the Commands enforce the current Site Admin check with the caller's session
and model input never supplies authority. Neither returns invitation bundles,
secrets, or endpoints, and neither probes the other Peer Site.

**Read Operational logs** always sends `kind: operational`; there is no input
that selects Audit events, which carry account IDs.

[`test/scout/admin-diagnostic-actions.test.ts`](../test/scout/admin-diagnostic-actions.test.ts)
covers these Actions locally. As with the other Scout Actions, installed Chat
context delivery and model behavior are not verified by local tests.

[`test/scout/exchange-status-action.test.ts`](../test/scout/exchange-status-action.test.ts)
exercises the Action through the real dispatcher and storage adapter. Local
fixtures cover recorded success/failure/unknown, missing state, safe storage
failure, invalid/ambiguous references, denied Project Admin authority, inactive
or incoming Connections, trusted-context mismatches, governed audit attribution,
and absence of domain mutations, queue writes, graph calls, or remote probes.
These tests do not establish installed Chat context delivery or model behavior;
no deployment, installation, or live verification was performed for this slice.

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
  The OpenRPC contract marks `connections.invite` responses non-storable.
  The RPC library adds `Cache-Control: no-store` when it identifies the
  Command, including on authentication and invalid-parameter rejections.
  The peer trigger is separate and uses [Peer Connection][peer] trust.
  The admin UI uses Forge Bridge and a resolver that rechecks authority on
  the server. Hiding an action in UI Kit does not secure the Command.
- [`src/adapters/jira/`][jira] owns Jira client, request budgeting, and event
  admission. Jira events use the retained principal's authorized reads; there
  is no app-level fallback for a denied disclosure. [`src/adapters/twg/`][graph]
  owns the product API behind the [Publication][publication] boundary.
- Only contract types cross into the frontend. Fallow, Biome, and ast-grep
  enforce import isolation in the [development loop][development]. The manifest
  remains the source of truth for runtime bindings, scopes, egress, and
  storage entities.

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
