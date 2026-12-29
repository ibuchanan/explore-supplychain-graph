# Webtrigger admission evidence

<!-- cspell:words mypermissions webtrigger webtriggers workdown -->

Reviewed 2026-12-17. This was a read-only review: no webtrigger requests,
load tests, deployments, or installation changes were made.

## Platform and app controls

| Entry point | Forge admission in the checked-in manifest | App admission in the checked-in source |
| --- | --- | --- |
| Synchronous and asynchronous HTTP RPC | v2 URL, `authentication: none` | Both names invoke the same handler. It returns HTTP 403 unless Forge runtime context reports `DEVELOPMENT`. In Development, the app verifies caller identity and installation binding, and applies the Command's authorization policy. |
| Peer webtrigger | v2 URL, `authentication: none` | Separate handler. It checks request shape and body size before looking up the Peer Connection, then authenticates peer messages before applying their effects. It does not forward Jira user credentials. |

See the [manifest](../../manifest.yml), [HTTP RPC handler](../../src/index.ts),
[Jira adapter](../../src/adapters/jira/jira.ts), and
[peer handler](../../src/peer-handshake.ts). The Forge URL routes requests;
its possession is not caller authorization. The RPC environment guard
precedes Jira authentication, but it runs inside the Forge invocation.

[Forge invocation limits][invocation-limits] document a 5 MB maximum request
payload for an invocation. Forge also [documents rate-limit headers][response]
for webtrigger responses and HTTP 429 on throttling. The
[webtrigger management quotas][management-limits] are for getting, creating,
and deleting URLs, not for calling them. Do not apply those quotas, or the
user-led invocation limits, as a verified budget for anonymous HTTP ingress.
The effective ingress rate limit and enforcement scope for this deployment
were not measured.

## Deployment and monitoring evidence

- `forge install list` reported Development installations on major version 2
  and no Staging or Production installations. `forge deploy list` reported a
  successful active Development deployment on **2026-12-16 23:58 UTC**,
  major version 2, with no build tag. No other environment appeared in the
  30-day deployment listing. These are configuration observations, not proof
  of the running artifact's Git revision or the absence of other deployments
  outside the listing's scope.
- The local admission tests passed: **62** tests across
  [`test/entry-points/index.test.ts`](../../test/entry-points/index.test.ts) and
  [`test/peer-connection/peer-request-validation.test.ts`](../../test/peer-connection/peer-request-validation.test.ts).
  The RPC tests check both aliases reject Staging, Production, and unavailable
  runtime context without contacting Jira. That verifies the source policy;
  it does not verify installed non-Development behavior.
- A seven-day Development CLI log query, limited to 20 lines per function,
  returned no lines for `sync` or `async` and three `INFO` lines for
  `peer-handshake`. These are environment-wide log samples, not counts of
  requests, rejections, or invocations at a particular site. No raw log data,
  site identifiers, URLs, or credentials from the queries were retained.
- The Developer Console [invocation metrics][metrics] show Forge execution
  outcomes. A handler that returns an HTTP denial can still complete normally
  as far as Forge is concerned. Neither the sampled app logs nor the local
  tests establish visibility into requests rejected before invocation. Console
  metrics, site-specific rates, and deployed throttle behavior were not
  verified in this review.

## Remaining admission work

Keep handler authorization in place. If the requirement is to avoid consuming
Forge invocations for unauthorized traffic, a gate inside the function cannot
meet it: the control belongs before invocation. Confirm a supported ingress
control that fits the peer protocol or document accepted exposure before relying
on these endpoints outside Development. Separately, consider cheap HTTP RPC
method and body-size checks before parsing or contacting Jira; that would
reduce per-invocation work, not prevent invocation. The peer handler already
checks its coarse request shape and body budget before its storage lookup.

## Site Admin through Command authorization (2026-12-24)

The HTTP RPC handler now has one admission path. Authentication verifies the
caller and reads Jira global `ADMINISTER` for every request. Command
authorization denies the Site Admin Commands named in
[`src/rpc/index.ts`](../../src/rpc/index.ts) with JSON-RPC `forbidden` and an
audited authorization denial, instead of HTTP 403. Any method check before
authentication would only route errors, not grant access.

Local measurement with a stubbed Jira:

- Every Command now makes 2 admission reads (`myself` and `mypermissions`),
  out of the 60-request invocation cap. Before, Commands that need no admin
  made 1.
- The extra read can take up to its 10 s per-request timeout out of the
  34.75 s invocation budget. If the read fails, the status becomes `unknown`
  rather than failing the request.
- A non-admin call to a Site Admin Command makes 2 reads and stops at
  authorization. Before, it made 3, with the second Site Admin read in the
  handler.

Deployed latency was not measured.

## Site Admin lookup on demand (2026-12-25)

The local webtrigger harness counted requests to stubbed Jira through both HTTP
RPC aliases. `document.get`, `publication.status`, and `rpc.discover` each made
one admission read (`myself`), down from two. A non-admin calling a Site Admin
Command still made two reads (`myself`, then `mypermissions`) and received
JSON-RPC `forbidden`. An unavailable permission read still denied authorization
and logged `workdown.site-admin` with reason `unavailable`.

Discovery remains available to any authenticated active Jira user without
Command authorization. The app keeps the in-handler Site Admin checks for
Connections, webhooks, and logs: they also protect entry points that do not
use web admission and verify the current permission and principal at the
business boundary. A successful web call to one of these Commands can still
make additional Jira reads. Admission savings count toward the same 60-request
cap; deployed latency and request counts were not measured.

## Sync route HTTP 424 and an alternate route (2026-12-27)

The configured sync HTTP RPC webtrigger on the approved Development
installation returns HTTP 424 (`EXTENSION_NOT_FOUND` under a different app and
environment ID pair) before the app handler runs. The stale-install gate of
`npm run test:deployed:connections` reproduced it on 2026-12-24.

- A newly provisioned async webtrigger on the same installation returned
  HTTP 401 to an unauthenticated probe, so requests reached the handler.
- Through that alternate route, a filtered installed run passed
  unauthenticated rejection, authenticated contract discovery, pre-handler
  validation remediation, and handler profile-mismatch remediation (`45297aa`,
  `eeadbb7`). Since `eeadbb7`, the harness reports 424 as an infrastructure
  block and stops dependent tests before any writes. Six cases were not
  selected.
- A read-only run passed bundled Markdown readback, a company-managed Epic
  export with a Start date, and the expected denial for a team-managed Epic.
  An approved loopback run passed the company-managed Epic case: concurrent
  starts returned one document and sequence, and an unchanged repeat kept it.
- No app data was written, and no redeploy or install was performed. Only
  sanitized results are recorded here.

This is single-installation evidence. It does not show that the original sync
route has recovered. It does not verify installed Peer Connection acceptance,
revocation persistence, inbound rejection after revocation, or the
critical-audit acknowledgement gate. Release of trust-changing Connection
Commands stays blocked until the 424 is resolved and those checks pass.

**Conclusion:** Jira credential forwarding is Development-only in the checked-in
handler, and the installations observed were all Development. The untagged
build and lack of an approved non-Development runtime observation leave deployed
enforcement unverified. No new runtime control is introduced by this review.

[invocation-limits]: https://developer.atlassian.com/platform/forge/limits-invocation/
[response]: https://developer.atlassian.com/platform/forge/runtime-reference/web-trigger/
[management-limits]: https://developer.atlassian.com/platform/forge/limits-web-trigger/
[metrics]: https://developer.atlassian.com/platform/forge/monitor-invocation-metrics/
