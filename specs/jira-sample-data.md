# Jira sample-data utility

**Status:** Proposed. No implementation or Jira writes are authorized by this spec.

## Goal

Make useful Jira test data cheap to plan and repeat. Start with the Bug flow,
then make deferred Epic export checks inexpensive enough to revisit. Select
scenarios by the failure they can reveal, not by how much data they generate.
Use a small, reviewed catalog of synthetic fixtures rather than random data
or copied customer content.

## Plan before writing

1. Select an approved test site, project, and scenario bundle. Read project
   metadata and check the available issue types, required fields and parent
   relationships. Report unsupported scenarios instead of silently substituting
   a different type, field, or project.
2. Produce a deterministic dry-run plan: exact target, ordered creates and
   links, fixture aliases, issue counts, why each case is useful, independent
   expected outcomes, cleanup scope, and any required manual steps. Planning
   creates nothing. Refuse an over-budget plan before any writes.
3. Apply only the reviewed plan after explicit write approval. Recheck the
   target and prerequisites, create parents before children, and use an explicit
   run marker on owned fixtures. Record the alias-to-key mapping as each write
   succeeds. On partial failure, stop and report what was created; resuming the
   same plan must reuse verified owned issues or stop on ambiguity rather than
   duplicate them. Never adopt or overwrite existing work.
4. Emit a local, ignored run record and, where useful, a scenario fragment in
   the shape of [the deployed example](../test/deployed.example.json). Resolve
   aliases from the created data, but do not derive expected results by running
   the export under test. Cleanup is separately approved and limited to the
   exact issue IDs created and verified for that run.

## Initial scenario catalog

| Scenario | Data to plan | Independent check |
| --- | --- | --- |
| Bug preview and sharing baseline | One eligible Bug with a recognizable synthetic description and a distinct synthetic comment | Preview by key and local URL; description and comment remain distinguishable; no sharing is performed by preview |
| Rich description | A small Bug fixture with a heading, nested list, link, and an unsupported block; an Epic variant when the deferred Epic check is selected | Golden Markdown includes supported nodes and excludes the unsupported block |
| Epic direct-child selection | One eligible Epic, direct children, and a nearby issue that is not its direct child; include a grandchild only if the project permits it | Independently declared direct-child aliases in expected order; unrelated and nested work are excluded |
| Epic pagination extension | An opt-in variant with an approved issue budget high enough to observe a continuation page | Report actual continuation evidence separately; if the dataset stays on one page, pagination remains unverified |

Default to the small Bug bundle. Do not silently add an Epic, bulk-create
issues, configure issue security, change permissions, or trigger sharing.
Where project metadata or a feasible budget cannot support a case, mark it
unsupported and keep the deterministic local fixture as the primary check.
Use an isolated test project with no active sharing or automation for seeded
issues unless those effects are explicitly part of the approved run.

## Implementation and acceptance

Start with a local command using the repository's existing Jira test client
patterns and [credential handling](../DEVELOPMENT.md#configure-deployed-test-inputs).
No Forge module, new runtime scope, or scheduled job. Reuse the deployed harness
format where it fits, without making the utility a dependency of ordinary tests.
Keep credentials and sensitive URLs out of plan and result files.

Local tests must show that planning performs no writes, identical inputs produce
identical plans, capability and budget failures block application, and partial
runs can resume without duplicates or delete unrelated issues. A separately
approved development smoke run need only prove that a small Bug bundle can be
planned, created, inspected, and cleaned up. The full Epic dataset is not a
prerequisite to shipping the utility.
