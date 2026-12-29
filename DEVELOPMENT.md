# Development

<!-- cspell:words Workdown workdown supplychain secretspec openrpc webtrigger -->
<!-- cspell:words fallowrc webtriggers Frontmatter readback mypermissions Rovo -->

Use this guide to change, check, and troubleshoot the current Forge app.
For a first installation, start with the [README](README.md). For admin UI
activation, see the [connector setup guide][connector-setup].
For contribution requirements, see [CONTRIBUTING.md](CONTRIBUTING.md).

## Prepare your workstation

Use Node.js 24, as declared in `.nvmrc` and the Forge `nodejs24.x` runtime.
Install dependencies from the repository root:

```sh
npm install
```

The Forge workflows additionally need Bun, SecretSpec, and the Forge CLI on
`PATH`. Follow the [Forge setup guide][forge-setup] to authenticate and
[Fence Rider installation][installation] for its prerequisites. Dependency
installation supplies Fence Rider, but does not install or authenticate every
external tool.

```sh
bun run fence-rider doctor
```

This checks tools, not app configuration or target selection.

The Lefthook pre-commit checks need `gitleaks` and `fallow` on `PATH`. Install
Gitleaks with `brew install gitleaks` and Fallow with `npm install -g fallow`.
`.fallowrc.jsonc` uses the Fallow v4 format, which needs Fallow 3.59 or later.
The hook runs Biome formatting and stages its edits, scans staged changes for
secrets, and audits them with `fallow audit --staged --gate new-only`. It gates
new findings rather than the existing backlog. Review the staged diff after
formatting. The pre-push hook runs `npm run check`.

The full Fallow check uses an identity-based health baseline in
[`fallow-baselines/health.json`](fallow-baselines/health.json). Existing
findings in the baseline do not block the check; new health errors do. Its
empty coverage input keeps scoring on static estimates, independent of any
local Vitest coverage report. Keep the baseline shrinking as findings are
fixed; don't regenerate it to accept new findings.

## Configure local tooling without exposing secrets

The `forge:deploy`, `forge:install`, `forge:upgrade`, `forge:uninstall`, and
`forge:variables:set` scripts use [Fence Rider][fence-rider]. Registration uses
the Forge CLI directly. Fence Rider is workstation tooling, not deployed app
code. It resolves declarations in [secretspec.toml](secretspec.toml) through
SecretSpec and your approved provider.

1. Confirm access to the intended Forge app and Jira development site. Register
   a separately owned clone only when needed; do not re-register the existing
   app. See the [registration reference][register].
2. Configure [user providers][providers] and [app secret storage][app-secrets].
   Preserve the repository's project name and declarations. Commit declarations,
   never secret values or a credential as a `default`.
3. Review `FORGE_SITE`, `FORGE_PRODUCT`, and `FORGE_ENVIRONMENT` in your selected
   profile. This app's connector requires a Jira installation, and its current
   loopback supports development only. **The deploy script explicitly selects
   development**; keep installation and any variable upload targeted to the
   same environment. Do not assume the profile changes that script's target.
4. Check resolution without displaying values:

   ```sh
   SECRETSPEC_PROFILE=default bun run fence-rider doctor --resolve
   ```

   This may authenticate to your provider. It does not show or independently
   verify the selected target values; review those separately.

The default profile requires the deployed-test URL, email, and token.
Whole-profile resolution can therefore require them for Forge workflows even
when you are not running cloud tests. The Epic key is optional in the profile
but required by the Publication and logs suites.

### Understand configuration boundaries

- **Local controls:** `FORGE_SITE`, `FORGE_PRODUCT`, and `FORGE_ENVIRONMENT`
  select tooling targets. They are not app secrets or runtime variables.
- **Local test inputs:** the three `WORKDOWN_*` declarations below are consumed
  by the test process. Do not upload them to Forge.
- **Manifest inputs:** the current manifest declares no environment-variable
  substitutions.
- **Runtime inputs:** no `[scopes.runtime]` entries are currently declared in
  `secretspec.toml`; the normal loopback workflow does not upload runtime
  variables. Real peer delivery has no runtime switch: it needs a ready Peer
  Connection ([peer delivery specification][peer-delivery]).

Fence Rider's [configuration explanation][variables] distinguishes these
roles. If runtime variables are deliberately introduced later, changes need a
subsequent deployment to take effect; follow its [runtime workflow][runtime]
and the [Forge variables reference][forge-variables].

## Edit and check locally

Start with the test that covers the behavior you are changing. For example,
when editing Workdown rendering:

```sh
npm test -- test/workdown/workdown-export-rendering.test.ts
```

Substitute the relevant file for your change. `npm test` fails if the filter
matches no files; check the path after moving tests. For repeated runs, use
`npm run test:watch -- <test-file>`. Watch mode allows zero matches, so confirm
it actually found your test. Neither command runs the deployed suites.

Run the full repository gate before handoff:

```sh
npm run check
```

It runs lint, local tests, and build/size validation in parallel. Forge lint
requires the CLI and may consult platform state. Local tests do not require
deployed-test credentials and cannot establish cloud authorization, ingestion,
or Search visibility.

| Command                       | Use when you need to…                                                                                                             |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `npm run lint`                | Run all `lint:check:*` tasks (including Biome, formatting, types, OpenRPC, Forge, contract drift, and frontend import isolation). |
| `npm run lint:check:frontend` | Verify that UI Kit code does not import server-only implementation.                                                               |
| `npm run typecheck`           | Check TypeScript without emitting files.                                                                                          |
| `npm run format:check`        | Check Biome formatting without rewriting files.                                                                                   |
| `npm run format`              | Apply Biome formatting; review the resulting diff.                                                                                |
| `npm run test:coverage`       | Run local tests with V8 coverage.                                                                                                 |
| `npm run size:check`          | Build and check the 256 kB compressed JavaScript budget for `dist/**/*.js`.                                                       |
| `npm run lint:docs`           | Check Markdown style and project spelling; this is separate from `npm run check`.                                                 |

### Check changed documentation

Run `npm run lint:docs` before committing a documentation change. It checks
staged and unstaged changes against `HEAD`, plus new files not ignored by Git.
To include committed changes, pass a comparison revision, for example
`npm run lint:docs -- origin/main`.

Both Markdown and spelling checks use the same file list: maintained root
Markdown, `docs/`, current `specs/` and decision records, Scout guidance, and
exploratory test charters. Historical specs and evidence, the generated
changelog, scratch files, and linked skills are outside this scope. The gate
checks whole changed files, not just changed lines, during migration.

### Maintain the contract and generated code

Edit the source of truth for the behavior you are changing:

- [OpenRPC contract](src/rpc/openrpc.json): Command schemas and the internal
  JSON-RPC `publication.published` notification (`x-notifications`). Generates
  Command types, web policy, remediation, and standalone validators under
  `src/rpc/generated/`. The same validator module contains the notification
  validator and the selected component guards for retained data and logs.
- [Workdown Frontmatter schema](src/workdown/workdown-frontmatter.schema.json):
  Generates the `Frontmatter` type and standalone guard under `src/generated/`.

Both use `@forge-ahead/rpc/generator`.

Regenerate and check drift; do not hand-edit the outputs:

```sh
npm run contract:generate
npm run lint:check:contract
```

The drift check is included in linting. The generator reports all missing or
changed artifacts without rewriting them. Runtime validators are distinct from
OpenRPC lint and the meta-schema checks in the local contract tests.

The dispatcher reads each Command's call paths, execution mode, audit policy,
Authority, and remediation declarations from the OpenRPC catalog. The app
uses the generated `reviewedPolicy` only to select every reviewed Command in
its declared execution mode.

Each Command's `x-forge-ahead.callPath` lists the Forge routes that may reach
it: `web` (the HTTP webtrigger), `resolver` (UI Kit resolvers), and `action`
(Scout and Automation actions). The library refuses a call through an
undeclared path with `-32601 Method not found`, so a new resolver or action
for a Command needs the path in the contract and the same `callPath` passed to
`invokeCommand`.

The app imports the RPC library as `@forge-ahead/rpc`, an npm alias for the
package that names itself `forge-ahead-rpc`. When following the library's
README, translate its imports; for example, `forge-ahead-rpc/testing` becomes
`@forge-ahead/rpc/testing`.

The library emits standalone validator JavaScript without minification. The
local build copies it unchanged; TypeScript uses the generated declarations,
and the Forge bundler reads the standalone modules from source. After
refreshing `@forge-ahead/rpc`, regenerate the contract and run
`npm run size:check`: generator changes can affect the local size budget. The
check sums the Brotli-compressed sizes of the emitted JavaScript files; it does
not measure Forge's deployment bundle.

### Build the bundled documentation

Edit the Markdown or text under `docs/`; there is no snapshot to commit.
`npm run build` generates the ignored `src/generated/docs.json` import before
TypeScript emits it to `dist/generated/docs.json`. The npm local test,
typecheck, and Forge lint scripts also generate the input they need.
`npm run clean` removes both generated copies.

`npm run forge:deploy` regenerates the source-side snapshot before Forge
bundles the backend from `src/`. If calling Forge directly instead of using
the npm deploy script, run `npm run build:docs` first. The installed app
serves the snapshot from its deployed release.

## Deploy an authorized development change

Deployment and installation are remote writes. Confirm the target app, site,
Jira product, environment, scopes, and egress before running them.

```sh
npm run forge:deploy
```

For a first installation, use `npm run forge:install` after deployment. For an
existing installation with permission changes, use `npm run forge:upgrade`.
Code-only changes do not inherently require an installation upgrade. These
scripts include non-interactive approval flags; they do not replace human
review of major-version, scope, or egress changes.

App installation and connector activation are separate operations. Follow the
[admin connection guide][connector-setup] after installation. Creating a
connection saves a binding; it does not start ingestion. The manifest declares
a Jira issue trigger and an async retry consumer, but no scheduled refresh.

For the platform lifecycle, see [Forge environments][environments] and
[Fence Rider installation management][forge-tooling]. Local file edits do not
update deployed code; use an approved development deployment when cloud
verification needs those edits.

## Understand authenticated JSON-RPC

Both manifest webtriggers dispatch the same current handler. The async module
is an alias, not a queued implementation or an artificial delay. Forge routes
the URL to an installation; the app authenticates callers itself.
The sync and async JSON-RPC endpoints are enabled only in Forge Development.
They return HTTP 403 before authenticating in other environments. This does
not change the separate peer webtrigger or the UI Kit resolvers.

In Development, every request needs `Authorization: Basic BASE64`, encoding `email:api-token`.
The caller supplies a scoped Jira API token. Requests use the verified
credential against `https://api.atlassian.com/ex/jira/<trusted-cloud-id>/`;
this is credential forwarding, not Forge `asUser(accountId)`. Never put a
credential or tenant selector into JSON-RPC parameters.

Authentication verifies an active Atlassian identity with one Jira `myself`
read. Only Site Admin Commands add a Jira global `ADMINISTER` permission read
at Command authorization. `logs.list`, `connections.*`, and `webhooks.*`
declare the library's `jira:administer` Authority in `src/rpc/openrpc.json`,
so it applies to every entry point, including UI Kit resolvers and Scout.
`workdown.export` is Site Admin only over HTTP, through `authorizeWebCommand`,
because Scout lets any verified Jira user export. Commands may still perform
their own business checks, such as a source Project Admin check or an
in-handler Site Admin check shared with native entry points.

| Operation                                                     | Authorization and execution boundary                                                                          |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `rpc.discover`                                                | Any admitted caller; the library answers discovery without Command authorization                              |
| `workdown.export`, `logs.list`, `connections.*`, `webhooks.*` | Site Admin; others get HTTP 200 with JSON-RPC `forbidden` (-32001). Export reads with the caller's credential |
| `exchange.start`                                              | `ADMINISTER_PROJECTS` for the source issue; source reads use the caller's credential                          |
| `document.get`, `publication.status`                          | Any admitted destination reader; reads tenant-local retained state without rechecking source Jira visibility  |

If the Site Admin read fails, the status is unknown: Site Admin Commands are
denied and Forge logs record `workdown.site-admin` with reason `unavailable`;
other Commands proceed. Credential failures still return HTTP 401 or 403.

`src/index.ts` admits requests. `src/adapters/jira/jira.ts` verifies
identity and permissions, binds the caller-scoped Authority reader, and
resolves the trusted Jira site `installContext`. `src/rpc/index.ts` composes
the Commands. Missing or invalid installation
binding fails closed. Headers and request parameters do not select an
installation. Denied caller reads never fall back to app access.

The HTTP RPC adapter accepts a single request with named parameters and a
string or number ID; it does not accept HTTP batch requests, notifications,
or positional parameters. `publication.published` is an internal,
destination-local JSON-RPC notification, not a Forge App Event or public HTTP
receiver. Protocol errors use JSON-RPC envelopes over HTTP 200; non-POST
requests receive HTTP 405. An HTTP 200 alone does not establish Command success.

The current loopback stores source/destination document state and may publish
a workspace-visible graph document. Review the
[disclosure boundary](specs/adr/0002-workdown-disclosure-boundary.md) before
using private Jira content. Source Jira access controls are not replicated.

## Configure deployed-test inputs

Run cloud tests only against an approved development installation and approved
content. Configure these existing declarations through your SecretSpec provider:

| Name                      | Purpose                                                       | Provider role     |
| ------------------------- | ------------------------------------------------------------- | ----------------- |
| `WORKDOWN_RPC_URL`        | Approved installation's HTTPS webtrigger URL; treat as secret | `project_secrets` |
| `WORKDOWN_TEST_EMAIL`     | Atlassian account email for the Jira-admin test user          | `project_config`  |
| `WORKDOWN_TEST_API_TOKEN` | Scoped Jira API token for that user                           | `project_secrets` |
| `WORKDOWN_TEST_ISSUE`     | Approved development Epic for publication and logs tests      | `project_config`  |

The connection and credential inputs are required in the default profile.
`WORKDOWN_TEST_ISSUE` is required only by the deployed publication and logs
suites. Keep export scenario keys and expected content in the ignored scenario
file. Do not add these inputs to the manifest or runtime scopes.

After deployment, inspect existing URLs with this read-only command:

```sh
forge webtrigger list --site <approved-site> --product jira --environment development
```

If a URL must be created, `forge webtrigger create` is a separate authorized
remote action. Select the correct installation and sync module
`explore-supplychain-graph-webtrigger-sync`.

Enter secrets yourself in a trusted terminal with shell tracing and recording
off. Store values through the same provider roles the declarations read:

```sh
secretspec set --provider project_secrets --profile default WORKDOWN_RPC_URL
secretspec set --provider project_config --profile default WORKDOWN_TEST_EMAIL
secretspec set --provider project_secrets --profile default WORKDOWN_TEST_API_TOKEN
```

Check resolution without printing values with `secretspec check --scope ''
--explain` (one command). Never run `secretspec get`, print the environment, or
log Authorization headers to investigate these inputs. Agents must not inspect
secret values. Explicitly authorize any agent-run cloud test through SecretSpec.

The test user needs Jira global `ADMINISTER` for the suite's discovery/export
checks, plus access to its source issues and project-admin permission for
Exchange starts. A project admin alone cannot run the complete suite. Token
scopes and Jira permissions are separate; successful reads do not establish
Jira write permission. Rotate an expired token through the same provider;
never put tokens in chat, fixtures, or commits.

### Configure issue scenarios for discovery and export

For `npm run test:deployed`, copy the
[example scenarios](test/deployed.example.json) to the Git-ignored
`test/deployed.local.json`. Use independently known, approved test data. Keep
aliases generic: aliases and declared project types appear in test names.
Do not commit private issue identities or content.

Each entry under `issues` needs a `key`, `projectType` (`company-managed` or
`team-managed`), and exactly one of these expectation shapes:

- **Successful export:** `expected.start_date` (an exact calendar date or null
  for omission), ordered `expected.children` (issue keys, empty array allowed),
  and nonempty `expected.description` with LF line endings and no CR characters.
- **Expected denial:** only `expected.errorCode`, one of -32001 (forbidden),
  -32005 (ineligible), or -32006 (indeterminate eligibility).

Do not generate expectations from the export under test. Project types are
operator-supplied coverage labels, not independently verified by the harness.
Configure readable secured/unreadable negative fixtures only when independently
known; deferred fixture checks are not passes. The parser in
`test/deployed/harness.ts` rejects invalid configuration before network access.

## Run approved cloud checks

The named scripts select one deployed suite and load its inputs from SecretSpec;
no test guard variables are needed. `npm test` and `npm run check` exclude all
cloud suites. Fence Rider wraps supported Forge commands, not test commands.

Suites share installation state and Jira fixtures, so run them one at a time.
`npm run test:deployed:all` runs every named suite in the order below and stops
at the first failure. It includes the Jira-writing logs and sequence suites, so
it needs the same approval as running those suites individually.

Before any test runs, each suite checks that the installation's `rpc.discover`
result matches `src/rpc/openrpc.json`. A mismatch fails the suite before side
effects: deploy the build under test first. A matching contract does not prove
the deployed code is identical.

| Command                             | Side effects and evidence                                                                                                                                                    |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run test:deployed`             | Checks authenticated discovery/export and loopback Exchange behavior; retains documents and may ingest into TWG, but does not edit Jira issues. Publication may remain null. |
| `npm run test:deployed:publication` | Starts or repeats an Exchange for `WORKDOWN_TEST_ISSUE`. Requires the retained sequence to be acknowledged; does not edit Jira.                                              |
| `npm run test:deployed:connections` | Creates and revokes an outgoing invitation to a synthetic target, checking local refusal and listing. Does not verify two-site delivery.                                     |
| `npm run test:deployed:logs`        | Appends a Changelog entry to `WORKDOWN_TEST_ISSUE`, waits for a new Publication, and reads back a fresh operational log.                                                     |
| `npm run test:deployed:sequence`    | Edits the recorded disposable Epic, creating it on the first run, to check concurrent sequence allocation. Leaves the Epic for inspection.                                   |

A strict Publication pass proves app-recorded acknowledgment, not independent
graph readback or Rovo Search visibility. Verify Search separately after
ingestion acceptance; indexing delay does not explain a null published sequence.

### Record deployed runs for release evidence

Each deployed run appends one JSON line to the Git-ignored
`test/deployed-runs.local.jsonl`. A line records the time, result, declared
`FORGE_SITE`, `FORGE_PRODUCT`, and `FORGE_ENVIRONMENT`, the local commit and
whether the working tree was clean, and a SHA-256 digest of the contract
checked. It also lists each suite's test counts and failed test names. Site and
environment are the declared target, not verified installation identity; an
undeclared value is recorded as null. Records exclude credentials, endpoint
URLs, and error content. Cite them when describing what was checked, against
which version, and where.

### Generate a fresh publication summary for the deployed logs test

Configure `WORKDOWN_TEST_ISSUE` in SecretSpec as an approved, dedicated demo
Epic on `FORGE_SITE`. The logs test starts its development loopback Exchange
and appends an ISO 8601 UTC timestamp and the test title under `Changelog` in the
Epic description, and waits for a newer published sequence before browsing
recent logs. Existing description content and earlier entries are retained.
The entry is left in the Epic and may be included in the published snapshot.
Use a fixture with no concurrent editors. The test credential needs permission
to edit the Epic and its token needs the Jira edit scope listed below; the Forge
app needs no new scope.

```sh
npm run test:deployed:logs
```

### Run the disposable Epic sequence test separately

`test/exchange/exchange-sequence.deployed.test.ts` is an explicitly opt-in Jira-write
scenario. It edits a disposable Epic's description and restores the original
while checking that concurrent starts allocate one next sequence. Assertions
are relative to the Epic's current sequence. Restoration does not undo issue
history, automation effects, or Exchange/graph state.

The first run creates the Epic in the project of a successful company-managed
scenario and records it in the ignored `test/exchange-sequence.local.json`.
Later runs reuse that Epic only if the record's site matches `FORGE_SITE` and
the issue still has the disposable summary. Otherwise the suite fails without
editing anything. Delete the record to create a new Epic, for example after
changing sites.

The credential needs project **Browse projects**, **Create issues**, and
**Edit issues**, applicable issue-security access, project-admin permission for
Exchange, and the suite's development Jira-admin admission. Keep the existing
read token scopes and add the documented write scopes supported by the token
picker:

| Operation    | Classic scope     | Published granular alternative                                                                                      |
| ------------ | ----------------- | ------------------------------------------------------------------------------------------------------------------- |
| Create Epic  | `write:jira-work` | `write:issue:jira`, `write:comment:jira`, `write:comment.property:jira`, `write:attachment:jira`, `read:issue:jira` |
| Edit/restore | `write:jira-work` | `write:issue:jira`                                                                                                  |

These alternatives were checked against Jira REST contracts on 2026-11-19;
see [Create issue][create-issue-api] and [Edit issue][edit-issue-api]. Do not
assume the granular edit scope alone satisfies the create contract. No delete
permission is needed. These are test-credential permissions, not additional
Forge app scopes.

After approval for the target, credential, and write activity, run:

```sh
npm run test:deployed:sequence
```

## Diagnose a peer endpoint binding failure

The developer diagnostic runs automatically in Forge Development when
invitation creation fails to validate the local peer endpoint. It never runs
in Staging or Production. No configuration is needed.

Retry **Create invitation** on the affected site. In Forge logs, look for
`workdown.connection.peer-endpoint-diagnostic`. Match its `requestId` to
`workdown.connection.setup`, or use the Forge invocation ID to retrieve both.
The diagnostic includes the returned hostname when parseable, the runtime
installation ID, and the failed check. It excludes the full URL, path, query,
and fragment, and is not stored in Workdown's Operational log. Share it only
with authorized collaborators or Forge Support.

```sh
forge logs -e development --since 15m --limit 50
```

### Inspect registered peer endpoints without creating one

Open browser Developer Tools on **Workdown admin** for the affected Jira site
and reload the page. In the console, look for
`[Workdown peer endpoint inspection]` (enable Info messages if needed). The
runner is automatic in Forge Development. The backend requires Jira global
admin permission and checks the Forge environment independently.

The result shows the runtime installation ID and the hostname and validation
result for each registered `workdown-peer` URL. An empty `endpoints` array means
Forge listed no URLs for that module in this context. No full URL, routing
token, or credentials are returned. This runner does not call `getUrl`, create
or delete anything, or test which URL an ordinary lookup would select. Reload
to inspect again. Remove the temporary runner and resolver when the baseline
has been collected.

For developer-side evidence, search Development Forge logs for
`workdown.connection.peer-endpoint-inspection`. The `requestId` ties together
probe arrival and completion, denial, or failure. `stage` distinguishes the
resolver context, Jira admin check, installation context, and URL listing.
Completed events show the runtime installation ID, total endpoint count, and
up to ten hostname-only results; zero is distinct from a list failure. These
events are not stored in Workdown's Operational log. If no arrival appears,
check the deployed build and browser console before assuming Forge rejected
the inventory request.

### Repair a mismatched peer endpoint

Start with the read-only inspection on Blue or Green. Before repairing an
approved Development installation, arrange a maintenance window: stop
creating, importing, or accepting invitations on the target. The repair
checks for active or pending connections (including expired pending rows)
and refuses an incomplete inventory, but does not lock concurrent setup.

Set `WORKDOWN_PEER_REPAIR_TARGET` to the exact runtime installation ID in
Forge Development and redeploy. The read-only inspection needs no variable.
From a temporary, explicit caller in the Workdown admin page bundle, use
Forge Bridge as a Jira global admin on the target site. Do not attach this
call to page load.

```ts
await invoke("diagnostics.peerEndpoint.repair", { installationId });
```

The repair creates a replacement and checks that it is new, registered, and
valid before deleting anything. It deletes only the previously listed
`workdown-peer` URLs with a valid v2 shape and a mismatched hostname ID.
Valid URLs and other modules are left alone. It then verifies the updated
inventory and checks that ordinary lookup returns a registered, valid URL.
This verifies registration and selection, not end-to-end peer delivery.

Search Development Forge logs for `workdown.connection.peer-endpoint-repair`
and correlate steps by `requestId`. Each step logs `started` when it begins,
and a failure names the step it stopped at. In run order, the steps are
`check-claim`, `connection-inventory`, `list-before`, `claim-once`,
`force-create`, `verify-replacement`, `recheck-connection-inventory`,
`retire-mismatched`, `verify-retirement`, and `ordinary-lookup`.

Repair runs at most once per installation. Just before the force-create, it
records a durable claim, and the claim is never cleared. A failure after the
claim may already have created or deleted a URL. Repeating a force-create could
leave extra endpoints that peers may have stored, so inspect the inventory
instead of retrying. Only a reviewed code change to the claim key version
resets it.

- **Denied `repair-already-claimed`:** a previous or concurrent run holds the
  claim. Nothing was listed or changed. Do not run again.
- **Other denials** (`target-not-confirmed`, `connection-inventory-not-clear`,
  `no-mismatched-endpoint-to-retire`): refused before the claim, so nothing
  changed. Run again once the cause is fixed.
- **Failed at `check-claim`, `connection-inventory`, or `list-before`:** a
  storage or listing error before the claim. Nothing changed; run again.
- **Failed `claim-not-recorded` at `claim-once`:** the claim write failed and no
  claim exists. Nothing changed; run again.
- **Partial, or a timeout:** the claim is held, and a URL may have been created
  or deleted. Do not run again; inspect the inventory.

After the run, remove the temporary caller, unset the variable, and redeploy.

## Troubleshoot retained but unpublished documents

The [2026-11-19 verification record][publication-verification] reports a
successful deployed Publication check and manual Rovo Search after the earlier
HTTP 401 and accepted-ID mismatch. That evidence is specific to the tested
installation. If the current `publishedSequence` is null or behind
`retainedSequence`, investigate Publication before troubleshooting Search.

1. Distinguish RPC completion from Publication. `workdown.rpc.completed` can
   report a successful Exchange even when graph ingestion is unacknowledged.
2. Read bounded development logs:

   ```sh
   forge logs -e development --limit 20
   ```

3. Inspect `workdown.graph.binding`, `workdown.graph.ingestion`, and
   `workdown.publication`. Fixed stage/outcome labels distinguish binding
   admission, SDK acknowledgment, conditional storage, and notification failure.
   Selected response metadata includes HTTP status, counts, an acceptance-match
   flag, and a validated service trace ID when supplied by the SDK.
4. Preserve timestamp, deployment/environment, trace ID, and Forge invocation
   ID for platform investigation. Do not log raw SDK errors, response bodies,
   Workdown content, credentials, endpoint URLs, or runtime context.
5. Confirm the intended connection in the admin UI using the
   [admin setup guide][connector-setup]. A saved binding alone does not
   prove current platform authorization. Do not disconnect/reconnect blindly:
   disconnect deletes ingested connector data.

If an HTTP 401 recurs, compare the installed version, declared scopes, and
connector binding with the verification record, then investigate the trace.
Do not add speculative scopes, change content ACLs, or weaken acknowledgment
checks to make a test pass.

## Verify native retry changes

Retry policy and evidence limits are specified in
[Native retries and safe status](specs/exchange.md#retries-and-status). The
`workdown-retries` consumer invokes `retry-trigger.onRetry`; it resolves the
retained sharing principal and delegates to the shared Exchange consumer.
`exchange.status` reads source delivery progress; `publication.status` adds
independent ingestion and notification status. Reads never schedule work.

When changing retry payloads or stage transitions, review both the RPC
producer and `retry-trigger.onRetry`. Run the policy, adapter, and handoff
checks, then `npm run check`:

```bash
npm test -- test/exchange/retry-consumer.test.ts test/entry-points/retry-trigger.test.ts test/adapters/jira/jira-budget-integration.test.ts
```

The handoff test passes the actual queued body from `exchange.start` to
`onRetry` using a local queue mock. There are no real sleeps or background
recovery sweep. Local tests do not establish queue timing, retention, or
behavior of the offline principal. The consumer and retained entity
revision declaration need an approved deployment/upgrade
before installed verification; do not infer activation from local Forge lint.
Use a separately approved safe fault setup for installed transient/exhaustion
checks. Do not introduce an authentication bypass or test-only public Command.

## Find implementation and historical evidence

- `src/workdown/`: Jira export, eligibility, description, children, and validation.
- `src/frontend/`: UI Kit rendering, the framework-independent Peer Connection
  wizard workflow, and the Forge Bridge adapter. `npm run lint:check:frontend`
  enforces import isolation; the generated command contract is shared through
  type-only imports.
- `src/peer-connection/`: Peer Connection commands, storage, pagination, and
  wire protocol helpers: `handshake-outbound.ts` and `handshake-inbound.ts`
  for setup, `revocation.ts` for teardown, and `peer-channel.ts` for signed
  requests and replies. `src/peer-handshake.ts` is only the web trigger router;
  `src/exchange/peer-delivery.ts` carries Workdown delivery.
- `src/adapters/jira/`: caller-bound Jira access and the Jira event trigger.
- `src/exchange/`: Exchange commands (`exchange-commands.ts`), retention and
  storage (`exchange-storage.ts`: loopback retention, version allocation,
  conditional publication acknowledgment, and destination reads), the
  withdrawal inventory (`withdrawal-inventory.ts`), graph write journal
  (`graph-write-journal.ts`), and peer delivery receipts
  (`delivery-receipts.ts`), stage retries
  (`retry.ts`, `retry-queue.ts`), registration, Jira-driven refresh, and
  Destination withdrawal.
- `src/adapters/twg/`: graph ingestion, connector lifecycle, and the graph
  deletion adapter for withdrawal.
- `src/publication/`: Destination stage progression and retry decisions, graph
  projection, notification dispatch, and Destination Automation webhook
  configuration and delivery. Exchange still owns Workdown acceptance and
  retention.
- `src/rpc/openrpc.json`, `scripts/`, `src/rpc/generated/`: RPC contract
  source, generation, and generated runtime artifacts.
- `test/`: local tests, opt-in deployed checks, and public example scenarios.
- `docs/`: admin and learning guides. The [package specs](specs/README.md)
  map current contracts to source, with separate design and verification records.

Ticket-era anonymous discovery examples and obsolete setup instructions are
not the supported workflow. Consult Git history for those earlier guide
versions; do not reuse their unauthenticated invocation or no-storage claims.

[connector-setup]: docs/how-to/set-up-a-workdown-connection.md#part-1-connect-the-graph-connector-each-site
[peer-delivery]: specs/peer-connection.md
[publication-verification]: specs/evidence/publication.md#publication-and-rovo-search-verified--2026-11-19
[fence-rider]: https://github.com/ibuchanan/ranch-rig-fence-rider
[installation]: https://github.com/ibuchanan/ranch-rig-fence-rider/blob/main/docs/how-to/installation.md
[forge-setup]: https://developer.atlassian.com/platform/forge/getting-started/
[register]: https://developer.atlassian.com/platform/forge/cli-reference/register/
[providers]: https://github.com/ibuchanan/ranch-rig-fence-rider/blob/main/docs/how-to/configure-user-providers.md
[app-secrets]: https://github.com/ibuchanan/ranch-rig-fence-rider/blob/main/docs/how-to/configure-app-secrets.md
[variables]: https://github.com/ibuchanan/ranch-rig-fence-rider/blob/main/docs/explanation/three-kinds-of-env-vars.md
[runtime]: https://github.com/ibuchanan/ranch-rig-fence-rider/blob/main/docs/how-to/runtime.md
[forge-variables]: https://developer.atlassian.com/platform/forge/cli-reference/variables-set/
[environments]: https://developer.atlassian.com/platform/forge/environments-and-versions/
[forge-tooling]: https://github.com/ibuchanan/ranch-rig-fence-rider/blob/main/docs/how-to/use-forge-tooling.md
[create-issue-api]: https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/#api-rest-api-3-issue-post
[edit-issue-api]: https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/#api-rest-api-3-issue-issueidorkey-put
