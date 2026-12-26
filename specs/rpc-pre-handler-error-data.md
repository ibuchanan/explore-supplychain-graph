# Upstream proposal: RPC error data before handler execution

<!-- cspell:words Workdown webtrigger -->

**Target:** `@forge-ahead/rpc`. This is a proposed library change, not a
Workdown-specific extension to OpenRPC.

## Problem

RPC 0.2.0 accepts handler failures of the form `{ name, data }` and carries
valid JSON data into the response. It produces its own failures when a selected
Command fails input validation or authorization, before the handler runs.
There is no way for the application to add data to those failures.

Workdown's `workdown.export` gives callers one safe next step in
`error.data.remediation`. For example, `{ "issue": "DEMO-42" }` is valid
JSON-RPC `params` but omits the required `profile`; the validator returns
`invalid-params` (`-32602`) and the caller sees `correct_input`. A caller
who authenticates but fails Command authorization gets `forbidden` (`-32001`)
with `check_reference_and_access`. Today the app adds these hints by rewriting
serialized webtrigger responses. Handler-supplied data alone cannot replace
that rewrite without changing those two responses.

## Proposed contract

Add an optional synchronous callback to the RPC options used by the executor
and web dispatcher, and make it available through `createWebtrigger`. Suggested
API (the name is not a requirement):

```ts
preHandlerErrorData?: (failure: {
  method: string;
  name: "invalid-params" | "forbidden";
}) => unknown;
```

- Call it only for a selected application Command when its input validator
  returns false or the dispatcher denies authorization (including inability to
  act as the authenticated user for an `asUser` Command). The standalone
  executor supports only the validation case; it does not authorize requests.
- Call it after the library has decided which error to return, before framing or
  serialization. Supply only the selected method and the library failure name,
  not request parameters, credentials, principal, context, or exception details.
- Use the existing JSON-data rules. A valid JSON value, including `null`,
  becomes `error.data`. An absent callback, `undefined`, invalid data, or a
  thrown callback leaves the original error unchanged, with `data` omitted.
  The callback cannot replace the failure name, code, message, or request ID.
- Leave authentication, method selection, authorization ordering, audit events,
  and critical audit gating unchanged. The callback never admits a request or
  causes a handler to run. Do not call it for transport or authentication
  failures, malformed JSON-RPC envelopes, unknown or unselected methods,
  `rpc.discover`, internal failures, or any result returned by a handler.
- The standalone executor exposes the data on its named failure; `invoke`
  exposes it on the mapped error; `dispatch` and the webtrigger put it on the
  JSON-RPC error object. With no callback, behavior and payloads stay unchanged.

## Acceptance tests

- An authenticated, authorized call with a well-formed envelope and invalid
  Command parameters returns `-32602` with configured data and does not run
  the handler. Check the named failure through the executor and the mapped
  failure through the dispatcher and webtrigger.
- A denied call returns `-32001` with configured data and does not validate
  parameters or run the handler, even if the parameters are invalid. Preserve
  the authorization audit outcome and test `asUser` denial as well.
- A handler that returns the same built-in error name with its own data keeps
  that data unchanged and does not call the callback.
- A callback that opts out, returns non-JSON data, or throws does not change the
  original error. No callback runs for rejected transport/authentication,
  malformed envelopes, unknown or unselected methods, or discovery.

## Workdown adoption

Once the upstream change is pulled in, ticket 042 (formerly 038) will configure
static pre-handler hints only for `workdown.export` and return handler-owned
hints for export failures, including `retry_later` only when a transient Jira
read was observed. The existing export [webtrigger tests][export-tests] must
pass with their payload expectations unchanged. The app can then drop the
webtrigger's async-local flag, context hook wiring, and serialized-response
rewrite without moving authorization or input validation into the handler.

[export-tests]: ../test/workdown/workdown-export-api.test.ts
