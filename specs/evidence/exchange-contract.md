# Exchange Commands

This record preserves earlier decisions or dated observations. For current
behavior, see the [package specification](../exchange.md).

The user approved the singular method names and contract on 2026-11-19.
The binding declaration is now [`src/rpc/openrpc.json`](../../src/rpc/openrpc.json).
The former draft JSON has been removed; this document records implementation
choices and evidence, not another contract source.

## Interface and authority

| Command | Inputs | Successful result |
| --- | --- | --- |
| `exchange.start` | `connection`, `profile: jira-epic`, `issue` | Connection, loopback marker, document identity, destination-held sequence |
| `document.get` | `connection`, `document` | Connection, loopback marker, document identity, stored sequence, Workdown |

Both authenticate an active Atlassian account against the installation's Jira
site. Start additionally checks current `ADMINISTER_PROJECTS` in the source
issue context at the business boundary, using `issueId` for numeric IDs and
`issueKey` otherwise, then performs the existing caller-scoped export checks.
Reads do not query source Jira or require Project Admin authority. Per ADR 0001,
content is unrestricted within the authenticated destination boundary, not public.
The existing discovery/export transport retains its Site Admin admission policy.
No caller-supplied tenant identity, endpoint, or destination Jira target is used.

The only recognized Connection is `development-loopback`. Trusted
`getAppContext().environmentType` must be `DEVELOPMENT`; missing runtime context,
staging, and production fail closed. Every successful result marks loopback.
Real peer Connections, revocation, Publication, TWG, and notifications are not
implemented by this slice. Standard audit metadata is retained for both Commands;
trust-changing Commands remain separate critical-audit work under ADR 0003.

## Identity, allocation, and receipt

- Document identity is the stable Jira source ARI, scoped by Connection and
  installation. Source and destination roles use separate retained records.
  Their internal keys are SHA-256 hashes of JSON-encoded identity tuples, not
  raw caller strings or mutable issue keys. No separate Exchange ID is added.
- The source retains one current candidate. Exact byte equality reuses its
  positive safe-integer sequence; changed bytes advance it by one through a
  conditional transaction. Three conflicting attempts fail without a success
  claim; sequence exhaustion fails without wrapping.
- An internal receipt seam accepts a trusted Connection/installation binding,
  never a public unauthenticated peer RPC. Loopback invokes this seam only after
  caller authentication, Project Admin checking, and successful generation.
  Logical peers can use isolated stores in tests. It is not real cross-site
  authentication or delivery evidence.
- The destination independently retains latest-only content. A stale receipt
  acknowledges the newer retained sequence. Identical duplicates are safe;
  same-sequence/different-byte candidates are rejected. Conditional updates retry
  up to three times to prevent a stale writer replacing newer content.
- Durable source candidates survive uncertain delivery. A repeat start with
  unchanged Jira content reuses the bytes and sequence. Source edits may create
  a newer candidate; there is no historical replay or automatic queue yet.
- Start acknowledges durable destination acceptance, not Publication or Search
  visibility. A generation failure creates no new candidate and preserves the
  previous document. Storage/receipt failures are sanitized and never imply
  rollback or missing data. Reads validate identity, sequence, size and Workdown.

## Forge persistence and contract tooling

`storage:app` and custom entity `exchange-document` are newly declared.
A single conditional Custom Entity Store transaction writes one version/identity
record and four base64-encoded 64 KiB byte chunks. Each object stays below the
240 KiB Forge object bound even at the 256 KiB UTF-8 export limit. Empty chunks
use the entity's `any` payload. UTF-8 is decoded only after byte concatenation.
Readers fetch the version before and after chunks and check all chunk versions;
concurrent replacement retries, never returns mixed content. No history, lock,
TTL, external service, or extra index is introduced. Entity declaration lifecycle
restrictions and upgrade approval must be reviewed before deployment.

The installed RPC generator cannot preserve the approved integer schema/bounds,
and its discovery projection drops numeric bounds. App-local
`scripts/command-contract.mjs` generates types, Ajv standalone input/output
validators, and policy from the one active contract. It preserves HandlerMap and
Caller interfaces and fails unsupported type/policy declarations. Authenticated
successful discovery restores the public application contract with method policy
and examples removed, retaining numeric constraints. No external dependency was
modified. Existing `workdown.export` remains unchanged.

## Verification — 2026-11-19

- Red/green observed for contract activation, start/read walking slice, changed
  sequence allocation, corrupted retained content, non-admin authenticated reads,
  and missing delivery acceptance.
- **207 local tests / 8 files pass**, including separate logical peer stores,
  stale/conflicting receipt rejection, uncertain delivery, concurrent identical
  changes, storage adapter chunk bounds at full UTF-8 size, dispatcher validation,
  authentication, production gating, generation failure, and tenant isolation.
- OpenRPC validation, all examples, and negative numeric-bound checks pass.
  Typecheck/build, generated freshness, formatting/static checks, and size check
  pass; bundle is **19.94 kB brotlied / 32 kB limit**.
- `npm run check` was run. Its only remaining failure is `forge lint`'s
  `MAJOR_VERSION_RULE` approval gate for the added storage scope: **0 errors,
  0 warnings, 1 approval required**. No approval was auto-accepted.
- Existing-site deployed tests for authenticated start/read, repeat/concurrent
  start and retained Workdown are added to the shared scenario harness, but were
  **not run**. They write app storage and need explicit execution approval.
  Deployed non-admin Project Admin/read evidence and changed-content sequence
  races still need controlled fixtures and platform verification.
- Forge transaction behavior, first conditional creation, storage consistency,
  and actual concurrency are **not cloud verified**. SDK-backed fakes establish
  adapter intent only. No actual inter-installation delivery was exercised.
- Production dependency audit reports **5 moderate advisories**, no high or
  critical advisories. Dependency remediation is not silently mixed into this
  feature. Review before release.

At initial implementation, no deployment, installation, upgrade, or live-site
write was performed. No second installation is required for verification; real
peer operation is not enabled by local tests.

### Installed-app verification attempt — 2026-11-19

The user supplied successful development **4.0.0** deployment and installation
upgrade output, including approval of `storage:app`. That resolves the earlier
scope/upgrade approval gate; it does not establish runtime behavior.

- `npm run check` now passes, including Forge lint. After the fix below,
  **208 tests / 8 files** pass; the size check remains **19.94 kB / 32 kB**.
- The deployed suite first rejected the outdated ignored scenario file before
  network calls. Its missing child/description expectations were copied from
  the checked-in public fixture for the same issue, not from exported output.
- The next deployed run failed all **4 active tests**, with **2 previously
  deferred security scenarios skipped**. Discovery and start returned HTTP
  **424**, not the expected authentication response; exports also returned 424.
- Recent development `forge logs` identified a startup `MODULE_NOT_FOUND` for
  `ajv/dist/runtime/ucs2length` in `src/rpc/generated/validators.js`. No request,
  credential, endpoint, issue content, or returned Workdown is recorded here.
- Ajv-generated standalone validators retain runtime helper imports. Ajv was
  declared only as a development dependency. Moved the existing dependency to
  production dependencies without changing its resolved version. A regression
  check of generated helpers against production dependency declarations failed
  before the fix and passed afterward. This declaration check is not proof of
  a working deployed bundle.
- No agent deployment or installation was performed. The fix needs an approved
  redeployment and another installed-app run. No successful storage transaction,
  first conditional creation, concurrent start, retained read, non-admin read,
  or changed-content race was established by this failed cloud attempt.

### Development 4.1.0 retry — 2026-11-19

The user supplied successful development **4.1.0** deployment output and an
installation check confirming the site is current. The installed suite again
reported **4 failed / 2 skipped**; recent logs show the same missing Ajv helper.
Promoting Ajv alone was insufficient and did not resolve the startup failure.

- Ajv's `esm: true` standalone output still contains a CommonJS `require` for
  its Unicode length helper. The Forge bundle leaves that reference unresolved.
  A new native-Node ESM import test reproduces the mixed-module failure outside
  Vitest's transformed loader (`require is not defined`).
- The Command generator now converts generated Ajv runtime helper references
  to static ESM imports with explicit `.js` paths and CommonJS default-export
  normalization. Ajv remains a production dependency. Generated artifacts were
  regenerated; the OpenRPC contract, scopes, egress, and manifest are unchanged.
- The native-ESM regression now passes, exercising valid Unicode content and
  rejection of empty Workdown. The dependency check now inspects static imports
  as well as requires. **209 local tests / 8 files** and `npm run check` pass;
  the bundle size is **19.95 kB / 32 kB**. Red/green was observed before/after
  changing the generator.
- This is local module-loading evidence, not a successful Forge bundle or cloud
  transaction. No agent deployment/upgrade was performed; another approved
  development deployment and installed-app run are needed.

### Development 4.2.0 retry — 2026-11-19

The user supplied successful development **4.2.0** deployment output and an
installation check confirming the site is current. The installed suite reports
**2 passed / 2 failed / 2 skipped**. The ESM startup failure no longer occurs.

- Authenticated discovery, including unauthenticated rejection and contract
  comparison, passes. The configured team-managed indeterminate-eligibility
  rejection also passes; this is not successful team-managed export evidence.
- The Exchange scenario reaches the retained-description assertion: two
  concurrent authenticated starts acknowledge the same identity and positive
  sequence, unauthenticated start/read calls return 401, and the authenticated
  read returns valid Workdown with the acknowledged identity and sequence.
  This establishes successful installed-app storage/receipt/read behavior for
  unchanged concurrent starts, not changed-content races or a non-admin caller.
- The retained description does not match the configured example. The export
  scenario separately fails its independent child-list comparison. The local
  expectations were copied from a checked-in example, not independently
  confirmed against the current live issue. Neither mismatch establishes an
  implementation bug or authorizes changing expectations to match export output.
- Recent sanitized development log readback contains expected 401 outcomes,
  successful HTTP 200 outcomes, and the expected -32006 rejection. No missing
  Ajv helper error appears in that readback. No document content was logged.
- The repeat-start assertion after the description check was not reached.
  First conditional creation was not independently established; no before-state
  inspection was performed. Changed-content races, non-admin cloud reads, and
  actual remote delivery remain unverified.
- Further shell access was denied. No direct Jira inspection, further test run,
  local check, or commit was performed after this evidence update. Next steps:
  independently establish live Jira description/children expectations, rerun the
  suite, and decide any remaining closure gates without weakening assertions.

### Development 4.2.0 passing run — 2026-11-19

After command access resumed, direct authenticated Jira REST reads independently
established the current Epic's five plain-text paragraphs and one eligible direct
child (no security level, not a subtask, company-managed). The ignored scenario
file was corrected from those reads, with literal punctuation escaped for its
Markdown context. No Workdown output or app converter was used to generate the
expected description; no Jira content was changed. The temporary source capture
was deleted. Live identities and prose remain outside tracked evidence.

- `secretspec run --scope '' -- npm run test:deployed`: **4 passed / 2 skipped**
  against development **4.2.0**. The two skips are the previously deferred
  secured/unreadable Epic scenarios, not Exchange success-path skips.
- The complete Exchange scenario passes: unauthenticated start/read rejection,
  concurrent unchanged starts returning equal identity and positive sequence,
  authenticated retained Workdown/identity/sequence/content checks, and a repeat
  start reusing the retained sequence. Export also passes the independent child,
  description and populated Start date assertions. Team-managed coverage remains
  the configured -32006 rejection, not a successful export.
- Fresh sanitized `forge logs` readback shows successful HTTP 200 invocations,
  expected unauthenticated 401 outcomes, and the expected -32006 rejection,
  without document bodies or startup errors in the retrieved window.
- `npm run check` passes: **209 local tests / 8 files**, contract freshness,
  typecheck/build, formatting/static checks, Forge lint, and **19.95 kB / 32 kB**
  bundle size. No production code or deployed test assertions changed in this
  verification pass. No agent deployment or installation was performed.

The core single-installation loopback flow is cloud verified. The Exchange work's explicit
**sequence allocation under concurrent changed content** gate remains open;
unchanged starts do not establish it. First conditional creation was not observed
from an independently confirmed absent state. Non-admin Project Admin starts and
destination reads are locally tested, not cloud verified with distinct credentials.
No source edits, storage deletion, test-only Command, or authentication bypass was
introduced to manufacture that evidence. Additional controlled fixture work or an
explicit user decision on the remaining gate is required before full closure.
Actual cross-installation delivery remains unverified and is not enabled.

### Disposable Epic sequence scenario — 2026-11-19

The user authorized a disposable test Epic for controlled description changes
and restoration. Added `test/exchange/exchange-sequence.deployed.test.ts`, using the
existing validated scenarios and shared deployed RPC helper. It derives the
project/Epic type from the configured successful company-managed example and
uses synthetic descriptions only. No production Command or bypass was added.

The opt-in scenario expects first acceptance at sequence 1; two starts after a
confirmed source edit must agree on sequence 2; after restoring the source,
two starts must agree on sequence 3. Reads verify each retained description and
sequence, and repeated starts must reuse 2/3. Restoration is attempted in a
`finally` block on failure. A successfully created Epic is left for inspection;
its identity/recovery status is written only to Git-ignored
`test/exchange-sequence.local.json`. Jira history and app storage are not erased.
The scenario does not claim deterministic interleaving of different generations.

Execution (only with approved create/edit-capable credentials and target):

```sh
npm run test:deployed:sequence
```

The actual run failed at Jira **POST issue, HTTP 401** after successful metadata
reads. No successful create response or issue key was returned; no edit, start,
or sequence assertion ran. No alternate credential or auth bypass was attempted.
The current credential's suitability for issue writes is unverified; the exact
cause of the 401 was not established. Supply a suitably scoped create/edit
credential securely before retrying. The concurrent changed-content gate remains
open, not waived by this attempted test. Existing core 4.2.0 evidence still holds.

After the user reported updating Keeper, the 15:52 retry failed earlier: the
initial Jira issue **GET returned 401**, before any create/edit/Exchange call.
A separate read-only `/rest/api/3/myself` probe through the tenant-bound
`api.atlassian.com/ex/jira` route also returned **401**. SecretSpec injected both
email and token; a boolean-only check found no surrounding token whitespace.
No token values, lengths, hashes or response bodies were displayed or recorded.
The mapping remains `WORKDOWN_TEST_API_TOKEN` from `project_secrets` and
`WORKDOWN_TEST_EMAIL` from `project_config`. Secret presence is not proof of a
correct Keeper mapping or valid credential. The cause is unresolved (account
pairing, token validity/scopes or provider value); no secret change, fallback,
issue mutation, or deployment was attempted. The user must check the configured
credential securely before the write scenario can proceed.

`npm run check` passes with the new opt-in test excluded from default local runs:
**209 local tests / 8 files**, Forge lint, freshness/typecheck/build/static/format,
and **19.95 kB / 32 kB** size check. No deployment or installation was performed.

### Exchange start and read completion — 2026-11-19 15:55

After the user corrected the Keeper value, the same authorized disposable-Epic
scenario passed on development **4.2.0**: **1 deployed test passed**. No code,
assertions, authentication rules or token scopes were changed for this retry.
The earlier credential failure is historical; its exact cause was not diagnosed.

- Created a fresh synthetic Epic in the approved test project. First start and
  destination read confirmed sequence **1**, exercising first acceptance for a
  newly created source identity.
- Changed its description and independently read the changed Jira field. Two
  concurrent starts agreed on the same identity and sequence **2**. Destination
  read confirmed changed content at 2; a repeat start reused 2.
- Restored the baseline description and independently read it back from Jira.
  Two concurrent starts agreed on the same identity and sequence **3**.
  Destination read confirmed restored content at 3; a repeat start reused 3.
- The ignored local recovery record reports `restoration: verified` and
  sequences `[1, 2, 3]`. The Epic remains available for inspection; it was not
  deleted. Jira history and the advanced Forge sequence intentionally remain.
- Recent sanitized development logs show successful HTTP 200 invocations for
  the test, with no errors or document bodies in the retrieved window. No agent
  deployment or installation was performed.

Together with the earlier **4 passed / 2 deferred security skips** installed
suite and local behavior/security tests, this satisfies the Exchange work's explicit
single-installation Forge-storage sequence gate. **The Exchange start and read work is complete** under
the approved proportionate-verification policy. This test verifies concurrent
allocation for a shared changed generation; it does not force a deterministic
interleaving of different generations. Non-admin cloud credentials, the two
skipped Epic-security scenarios, and actual cross-installation delivery remain
unverified; real peer operation is not enabled or approved by this completion.
