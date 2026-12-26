# explore-supplychain-graph

<!-- cspell:words Workdown workdown supplychain Frontmatter Rovo reparenting -->

[![License: Apache 2.0](https://img.shields.io/badge/license-Apache%202.0-blue.svg?style=flat-square)](LICENSE)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg?style=flat-square)](CONTRIBUTING.md)

An exploratory Atlassian Forge app for exporting eligible Jira Epics as
**Workdown**—Markdown with structured YAML Frontmatter—and exchanging retained
documents for discovery through Teamwork Graph and Rovo.

This repository is for developers exploring caller-authorized Jira export,
versioned document exchange, and explicit graph-ingestion acknowledgment.
It is not a complete cross-site supply-chain integration.

## Current state

- Authenticated JSON-RPC supports Epic export, a development-only loopback
  Exchange, retained-document retrieval, and Publication status.
- The **Workdown** connector projects retained content as an
  `atlassian:document`. Publication requires a matching accepted-object response;
  retaining a document is not the same as publishing it.
- **Verified on the development installation, 2026-11-19:** the deployed
  Publication test passes, and manual Rovo Search checks find the Workdown
  using parent-description text, a Start date value, and included child-title
  words. See [what Search can do][search-guide] and the
  [verification record](specs/evidence/publication.md).
- **Epic refresh policy:** only updates to the shared Epic itself trigger automatic
  republishing. Child creation, edits, deletion, and reparenting do not trigger
  refresh. Children are snapshots refreshed on the next Epic update or an
  explicit `exchange.start`; they may remain stale indefinitely otherwise.
  A read-only export does not refresh the retained/published document.
- **Implemented, not verified end to end:** authenticated cross-site Workdown
  delivery needs a ready Peer Connection that both Site Admins approved.
  A Destination Site Admin can configure an optional Jira Automation incoming
  webhook for an active incoming Peer Connection. The webhook runs after
  acknowledged graph ingestion and does not run in loopback. Local tests do not
  establish live two-site delivery, live rule execution, or story creation.
  See [peer delivery][peer-delivery] and [Automation evidence][automation].
- There is no scheduled refresh. Epic Search results open the source Jira
  issue. New peer Bug publications link to the [received Bug viewer][bug-viewer]
  on the Destination; live Search navigation remains to be verified. An
  authorized recipient can also read the retained artifact through
  Destination-local `document.get`.

**Disclosure warning:** graph documents use destination-workspace visibility;
source Jira permissions are not replicated. Use only content approved for that
boundary. See the [disclosure decision](specs/adr/0002-workdown-disclosure-boundary.md).

## Try the local checks

Use Node.js 24 and npm from the repository root:

```sh
npm install
npm run check
```

This runs local tests, static checks, and build/size validation. It does not
call the deployed integration tests or prove graph ingestion works. No Jira
credential is needed by the local tests; the full gate also requires the Forge
CLI for manifest linting. See [workstation setup](DEVELOPMENT.md#prepare-your-workstation)
for tool prerequisites.

## Set up a development installation

You need access to a Forge app registration, an approved Jira development site,
and an organization admin who can create its connector connection. The tooling
uses Bun, SecretSpec, and Fence Rider alongside the Forge CLI.

1. Follow [local configuration](DEVELOPMENT.md#configure-local-tooling-without-exposing-secrets)
   to select the target and configure approved providers. A separately owned
   clone needs its own app registration. Never commit credentials.
2. Review the manifest's scopes and egress. After approval, deploy and install
   on the selected Jira site:

   ```sh
   npm run forge:deploy
   npm run forge:install
   ```

   The deploy script explicitly targets development. For an existing
   installation with permission changes, use `npm run forge:upgrade` instead
   of a first installation. These commands change remote state.
3. On the intended Rovo-enabled Jira site, open **Rovo Chat** and select
   **SCG Scout**, the primary onboarding guide. Ask **“How do we set up our
   first Peer Connection?”** A reply confirms Chat works, not that a connector
   or Peer Connection is ready. See the [Scout setup guide][scout-setup] if
   Scout is missing or you need an admin to enable Jira issue `@mentions` and
   assignments. If Chat isn't available, continue with the static guides below.
4. Create the **Workdown** connection using the
   [admin UI guide][connector-setup]. Connection creation saves a binding;
   it does not ingest documents.
5. Configure the [deployed-test inputs](DEVELOPMENT.md#configure-deployed-test-inputs),
   including `WORKDOWN_TEST_ISSUE` for an approved Epic.
   After authorizing retention and possible graph writes, run:

   ```sh
   npm run test:deployed:publication
   ```

   The test starts or repeats the configured loopback Exchange. It does not
   edit Jira issues, but may publish their exported content to Teamwork Graph.
   Matching retained/published sequences prove app-recorded acknowledgment,
   not Search visibility. Then follow the
   [manual Rovo Search check][search-guide].

Do not disconnect/reconnect as a harmless reset: Atlassian deletes data ingested
through the disconnected connector.

## Documentation

- [How Supplychain Graph supports cross-site Bug traceability][explanation]:
  follow a Bug from Source to Destination and see where test evidence and
  feedback still need a separate handoff.
- [Collaborate on a shared Bug][bug-tutorial]: two-site UI tutorial from
  defect handoff through retest and closure, with optional Automation.
- [Publish your first Workdown][first-workdown]: single-site tutorial from
  an approved Epic to retention, Publication, and Rovo Search.
- [Demo flow][demo-runbook]: presenter runbook for the current
  local rehearsal and the proposed two-site pilot, with separate evidence gates.
- [Evaluate a shared Workdown on one development site][acceptance-checklist]:
  repeatable content, visibility, and usability checks for loopback.
- [Evaluate a two-site Workdown pilot][pilot-checklist]: separate acceptance
  gates for remote delivery and Destination-owned Automation.
- [Development guide](DEVELOPMENT.md): edit/check loop, contracts, authentication,
  cloud-test boundaries, and troubleshooting.
- [Get started with SCG Scout][scout-setup]: onboard in Chat and check the
  optional Jira Work item setting.
- [Reference](docs/reference/README.md): statuses, limits, log reasons, error
  codes, Workdown fields, and Scout Actions for the installed release.
- [Admin connection guide][connector-setup]: create and verify UI setup.
- [JSON-RPC contract](src/rpc/openrpc.json): supported Commands and internal
  `publication.published` notification (`x-notifications`), not Forge App Events.
- [Package specifications](specs/README.md): source ownership, current
  contracts, evidence, and options to evaluate for library reuse.
- [Glossary](docs/GLOSSARY.md): domain vocabulary.

## Contributing and security

Contributions are welcome; start with [CONTRIBUTING.md](CONTRIBUTING.md) and
follow the [Code of Conduct](CODE_OF_CONDUCT.md). Report vulnerabilities using
[SECURITY.md](SECURITY.md), not a public issue.

## License

Apache License 2.0. See [LICENSE](LICENSE).

[explanation]: docs/explanation/why-supplychain-graph-shares-work-packages.md
[bug-tutorial]: docs/tutorials/collaborate-on-a-shared-bug.md
[first-workdown]: docs/tutorials/publish-your-first-workdown.md
[pilot-checklist]: docs/how-to/evaluate-a-two-site-workdown-pilot.md
[search-guide]: docs/how-to/find-a-published-workdown-in-rovo-search.md
[bug-viewer]: docs/how-to/inspect-a-received-bug-workdown.md
[scout-setup]: docs/how-to/get-started-with-scg-scout.md
[connector-setup]: docs/how-to/set-up-a-workdown-connection.md#part-1-connect-the-graph-connector-each-site
[demo-runbook]: docs/tutorials/demo-a-shared-epic-in-development.md
[acceptance-checklist]: docs/how-to/evaluate-a-shared-workdown-artifact.md
[peer-delivery]: specs/peer-connection.md
[automation]: specs/evidence/publication.md#destination-automation-webhook--2026-12-03
