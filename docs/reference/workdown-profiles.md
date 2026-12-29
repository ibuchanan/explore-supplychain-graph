# Workdown profiles for Jira

<!-- cspell:words Workdown Xray -->

A profile decides which Jira work items can become Workdown, which fields they
include, and how they can be shared. Fields not listed for a profile are never
copied: comments, attachments, people fields, issue links, and custom fields
are excluded from every profile. Text in included fields, including
descriptions, is not redacted. For field formats, see
[Workdown format](workdown-format.md).

| Profile               | `work_type`                             | Preview with `workdown.export` or Scout | Shared by                                         | Refreshed by Jira updates  |
| --------------------- | --------------------------------------- | --------------------------------------- | ------------------------------------------------- | -------------------------- |
| `jira-epic`           | The issue type name, for example `Epic` | Yes                                     | An Exchange started with `exchange.start`         | Yes, for registered Epics  |
| `jira-bug`            | `Bug`                                   | Yes                                     | The project's **Workdown Bug sharing** route only | Yes, while the route is on |
| `jira-test`           | `Test`                                  | Yes                                     | Not shareable                                     | No                         |
| `jira-test-set`       | `Test Set`                              | Yes                                     | Not shareable                                     | No                         |
| `jira-test-plan`      | `Test Plan`                             | Yes                                     | Not shareable                                     | No                         |
| `jira-test-execution` | `Test Execution`                        | Yes                                     | Not shareable                                     | No                         |

A preview reads as the verified caller and returns the document without
storing, sharing, or publishing it. On both the Development JSON-RPC endpoint
and Scout's **Export Workdown** Action, `workdown.export` takes only `issue`:
a local Jira issue key, numeric ID, or canonical `/browse/KEY` URL on the
same site. It selects the profile from the issue type metadata read as the
caller. The web endpoint still requires Site Admin authority for export;
Scout requires the caller to be able to read the work item.

A supported preview profile does not make the work item shareable:
`exchange.start` still requires an explicit `profile: jira-epic` and accepts
only Epics. Bugs are shared only through a project route. To try a preview, see
[Get started with SCG Scout](../how-to/get-started-with-scg-scout.md); to share
Bugs, see the [shared Bug tutorial](../tutorials/collaborate-on-a-shared-bug.md).

## Rules for every profile

- The caller's own Jira access is used for every read. A denied read never
  falls back to app access.
- The project is company-managed, and the work item has no issue-level
  security. Security must be confirmed absent; unknown eligibility fails.
  Work items in team-managed projects fail with `-32006`.
- A missing or unreadable work item returns the same `-32001` **Forbidden** as
  a denied one, so a refusal never confirms that an issue exists.
- No failure returns a partial document. See
  [Command errors](command-errors.md#workdown-export-errors).

## Epic profile (`jira-epic`)

| Content                 | Jira source                                                | Workdown location                 |
| ----------------------- | ---------------------------------------------------------- | --------------------------------- |
| Identity and URL        | Site cloud ID, immutable issue ID, current key, browse URL | `source_id`, `key`, `resource`    |
| Summary and type        | `summary`, issue type name                                 | `title`, `work_type`              |
| Description             | `description`                                              | Description section               |
| Status                  | Status name and supported status category                  | `work_status`                     |
| Resolution and priority | Resolution name, priority name                             | `resolution`, `priority`          |
| Labels                  | `labels`                                                   | `tags`                            |
| Timestamps              | `created`, `updated`                                       | `created_at`, `updated_at`        |
| Planned dates           | The **Start date** field, system due date                  | `start_date`, `due_date`          |
| Direct children         | Jira's system parent relationship                          | `children` and the Children table |

- The work item's type must be at the Epic hierarchy level (level 1). Its
  type name becomes `work_type`.
- **Start date** is the Jira field identified by its stable semantic identity
  and validated in the Epic's project. It is not matched by display name, and
  **Target start** is not substituted. A field that is absent from the project
  is omitted; an ambiguous or unreadable field fails the export.
- Children are the readable, eligible direct children through the system
  parent relationship, including completed ones. Epic Link is not used and
  grandchildren are not included. Each child summary has only identity, title,
  link, type, status, and resolution.
- Children the caller cannot read, or that have issue-level security, are left
  out without any identity, count, or reason. They do not count toward the
  [child limit](limits.md#workdown-content).
- Children are sorted by immutable issue ID. Every page of children must be
  read; an interrupted listing fails the export instead of producing a
  shorter document.
- The profile emits no `parent` and no extensions.

## Bug profile (`jira-bug`)

| Content           | Jira source                                                | Workdown location                            |
| ----------------- | ---------------------------------------------------------- | -------------------------------------------- |
| Identity and URL  | Site cloud ID, immutable issue ID, current key, browse URL | `source_id`, `key`, `resource`               |
| Summary and type  | `summary`, issue type name                                 | `title`, `work_type: Bug`                    |
| Description       | `description`                                              | Description section                          |
| Status            | Status name and supported status category                  | `work_status`                                |
| Priority          | Priority name                                              | `priority`                                   |
| Modification time | `updated`                                                  | `updated_at`, primary source `last_modified` |

The issue type must be named exactly `Bug`, at hierarchy level 0, and not a
subtask. The profile does not read parents, children, linked items, or Start
date. Resolution, labels, and created time are not included.

## Test work-item profiles

`jira-test`, `jira-test-set`, `jira-test-plan`, and `jira-test-execution` use
the Bug profile's fields and rules, with `work_type` set to the profile's type
name. They do not read related work or Xray-specific data:

| Profile               | Not read or exported                                                                                           |
| --------------------- | -------------------------------------------------------------------------------------------------------------- |
| `jira-test`           | Test steps, attachments, requirement IDs, related work                                                         |
| `jira-test-set`       | Member Tests, membership IDs, attachments, related data                                                        |
| `jira-test-plan`      | Subtasks, Tests, Test Executions and their IDs; assignee, due date, Sprint, attachments                        |
| `jira-test-execution` | Test Runs, evidence, linked defects and their IDs; comments, attachments, people fields, Sprint, custom fields |

The issue type name must exactly match the profile's `work_type`, at hierarchy
level 0, and not a subtask. The type can come from Xray, another app, or Jira
configuration. Eligibility is checked on the requested issue's type, so several
Jira issue types with the same name can each qualify.

When upgrading from a version that required `WORKDOWN_XRAY_*_TYPE_IDS`, keep
those variables until the new version is installed. Nothing needs migrating;
the four variables can then be removed.

## Related decisions

- [ADR 0002](../../specs/adr/0002-workdown-disclosure-boundary.md) records the
  disclosure boundary behind these field lists.
- [ADR 0001](../../specs/adr/0001-unrestricted-destination-visibility.md)
  records why shared Workdown is visible to everyone in the Destination's
  workspace.
