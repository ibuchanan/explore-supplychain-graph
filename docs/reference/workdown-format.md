# Workdown format, version 1

<!-- cspell:words Supplychain Workdown Frontmatter Threaddown blockquotes Rovo -->
<!-- cspell:words customfield -->

Workdown is the document that Supplychain Graph shares. It represents the
current state of one work item as Markdown with YAML Frontmatter, readable
without an API client or access to the source system. Use this page to read a
Workdown in [Rovo Search](../how-to/find-a-published-workdown-in-rovo-search.md),
the [**Received Workdown** viewer](../how-to/inspect-a-received-bug-workdown.md),
or a [Jira Automation rule](../how-to/configure-a-destination-automation-webhook.md#read-workdown-in-the-rule).
[Workdown profiles](workdown-profiles.md) say which Jira fields each document
type includes.

A Workdown document has one primary work item and may include a bounded set of
direct-child summaries. It is a generated, read-only snapshot. It is not an
event log, an issue backup, a workflow definition, or a command to change the
source. Editing a document does not change the source, and an edited document
is no longer a conformant Workdown.

The terms MUST, SHOULD, and MAY describe requirements of this version. The
format was approved on 2026-11-15. The
[format rationale](../../specs/design-history/workdown-format-rationale.md)
compares it with Threaddown and prior art.

## Document structure

A document is UTF-8 Markdown with one YAML Frontmatter mapping, followed by one
H1 title and a required `## Description` section. An optional `## Children`
section follows the description when child summaries are present. No other
sections exist; `## Comments` is reserved and not permitted in version 1.

- Frontmatter begins on the first line with `---` and ends with `---`.
- The body uses CommonMark plus GitHub-flavored Markdown tables.
- The H1 contains the escaped `title` value, not an inferred summary.
- The description represents the source description, not an AI rewrite.
- Source headings become bold paragraphs, so they cannot masquerade as
  document sections.
- Section boundaries are Markdown blocks, never lines inside fenced code,
  quotes, or lists.
- Frontmatter is authoritative for structured fields. Do not recover identity
  from the title or table text.

`format_version` identifies the content contract. It is not a snapshot
revision or the Exchange's `updateSequenceNumber`.

## Frontmatter fields

A non-empty string contains at least one non-whitespace character. Optional
fields are omitted when empty or unknown, never emitted as YAML null. A known
empty collection may be `[]`.

| Field            | Type                      | Meaning                                                                                                                                                   |
| ---------------- | ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `format`         | string                    | Required; exactly `workdown`.                                                                                                                             |
| `format_version` | integer                   | Required; exactly `1`.                                                                                                                                    |
| `type`           | string                    | Required; exactly `WorkItem`.                                                                                                                             |
| `source_id`      | non-empty string          | Required; stable, source-scoped identity of the primary item.                                                                                             |
| `title`          | non-empty string          | Required; current work-item summary.                                                                                                                      |
| `resource`       | absolute HTTPS URL        | Required; canonical source item URL, not the Destination viewer.                                                                                          |
| `work_type`      | non-empty string          | Required; source work-item type label, for example `Epic` or `Bug`.                                                                                       |
| `key`            | non-empty string          | Optional; human-facing identifier, for example `DEMO-42`.                                                                                                 |
| `work_status`    | mapping                   | Optional; `{ name, category? }`. `name` is the source label. `category` is `todo`, `in_progress`, or `done` when the source provides a supported mapping. |
| `resolution`     | non-empty string          | Optional; source resolution label, distinct from status.                                                                                                  |
| `priority`       | non-empty string          | Optional; source priority label, with no inferred rank.                                                                                                   |
| `tags`           | list of non-empty strings | Optional; source labels, deduplicated and sorted.                                                                                                         |
| `created_at`     | timestamp string          | Optional; source creation time.                                                                                                                           |
| `updated_at`     | timestamp string          | Optional; source modification time, not conversion time.                                                                                                  |
| `start_date`     | date string               | Optional; planned start date.                                                                                                                             |
| `due_date`       | date string               | Optional; due date.                                                                                                                                       |
| `generated`      | mapping                   | Required; `{ by }`, where `by` is exactly `workdown/1`. No conversion time or build version.                                                              |
| `sources`        | list of source records    | Required; the primary item, then each included child.                                                                                                     |
| `parent`         | parent record             | Optional; the direct parent only, not the full ancestry. No current Jira profile emits it.                                                                |
| `children`       | list of child records     | Optional; included child summaries, not a complete hierarchy.                                                                                             |

A **source record** is `{ id, resource, title }`, all required. Its `id` is
that item's `source_id`. The primary item's record also has `last_modified`
exactly when `updated_at` is present, with the same value; child records have
none. `sources` records derivation, not source permission or Destination
access rights.

A **child record** has required `source_id`, `title`, `resource`, and
`work_type`, and optional `key`, `work_status`, and `resolution`. It never
contains a description or nested children. Every identity is unique within the
document, and the order of child source records matches `children`.

A **parent record** has the same fields as a child record. It is not listed in
`sources`, and its identity differs from the primary item and every child.

There is no arbitrary `fields` map, `customfield_*` key, embedded source JSON,
or people directory. Adding a core field requires a reviewed format revision.

### Extensions

A profile can carry platform-specific metadata in a namespaced extension,
which is a top-level Frontmatter key whose value is a mapping. Namespace names
match `[a-z][a-z0-9_]*` and never equal a core field. `jira`, `github`, and
`linear` are reserved for Workdown-defined profiles; other producers use an
`x_` prefix. A producer emits an extension field only when its disclosure
profile lists that exact field. Extension values use the safe YAML subset and
semantic names, never source field IDs.

Extension namespaces follow all core fields, sorted by Unicode code point, as
do keys within each namespace. Consumers MUST ignore namespaces and fields they
do not understand and MUST NOT reject a document for them. Adopting an
extension field does not change `format_version`. No current Jira profile emits
extensions.

### Identity and dates

`source_id` includes the source platform, source instance, and immutable
native item ID. For Jira it is the issue ARI, for example
`ari:cloud:jira:<cloud-id>:issue/10042`. `key` and `resource` can change
without changing `source_id`. Treat `source_id`
as an opaque string compared by exact equality; do not parse it. A changed
identity means a new item.

Timestamps are quoted RFC 3339 UTC strings with three fractional digits, for
example `"2026-11-15T10:30:00.000Z"`. Dates are quoted `YYYY-MM-DD` strings with
no timezone. Unknown dates are omitted; placeholder and inferred dates are never
emitted.

### Safe YAML subset

Frontmatter is YAML 1.2 with a single mapping and unique keys. Values are
strings, integers, mappings, and lists; all strings are quoted, including dates
and values such as `On` or `123`. Consumers MUST reject duplicate keys, custom
tags, aliases, anchors, and additional YAML documents, and MUST use a safe
loader. Consumers MUST reject an unsupported `format_version` rather than
guess.

## Description

The description preserves source text, paragraphs, lists, emphasis,
blockquotes, inline code, fenced code, and supported tables. An empty source
description becomes the literal paragraph `No description provided.`

Text is escaped for its Markdown context, including titles, link labels, and
table cells. Code fences are longer than any fence in the content. Newlines in
titles and table cells become spaces, and table pipes are escaped. Code text
and Unicode punctuation are preserved.

A source heading of any level becomes a paragraph whose entire content is
bold, for example `**Acceptance criteria**`. The heading level is not
preserved. A heading with no visible text is dropped. Heading-like text inside
a code block stays code. A body line that starts with `#` but is not a source
heading is escaped so it cannot parse as a heading.

Received content is untrusted. A viewer MUST disable raw HTML and apply its
own safe-link policy.

### Links, mentions, and media

| Source content        | In Workdown                                                                                                                                                                                                                                                                    |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Link                  | Explicit label only. HTTPS, HTTP, and explicit `mailto:` destinations are kept; relative links resolve against the source site. Executable schemes, embedded credentials, and controls are rejected and the label is kept as text. Linked pages are never fetched or expanded. |
| Mention               | The supplied display text, escaped. No profile, email, or other personal data is looked up. A mention without display text becomes `[unsupported content omitted]`.                                                                                                            |
| Attachment or media   | The literal marker `[media omitted]`, without filename, thumbnail, or URL.                                                                                                                                                                                                     |
| Unsupported rich text | `[unsupported content omitted]`. Unrepresentable content never vanishes silently.                                                                                                                                                                                              |
| Raw HTML              | Escaped as text, never emitted or executed.                                                                                                                                                                                                                                    |

### Jira rich-text treatment

Jira descriptions are Atlassian Document Format (ADF) version 1. Unknown node
and mark types are unsupported; their payloads and attributes are not read or
disclosed. A malformed required document, text, or container shape fails the
export.

| ADF node or mark                                                                                                                                                                                                                                            | Treatment                                                                                                                                                    |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `doc` version 1                                                                                                                                                                                                                                             | Required root; blocks are separated by blank lines.                                                                                                          |
| `paragraph`, `text`                                                                                                                                                                                                                                         | Escaped literal text; CRLF and CR become LF. Ampersands are escaped to preserve literal entities.                                                            |
| `heading` levels 1–6                                                                                                                                                                                                                                        | Bold paragraph at any nesting depth, as above.                                                                                                               |
| `hardBreak`                                                                                                                                                                                                                                                 | Markdown hard break; a space in a heading or table cell.                                                                                                     |
| `strong`, `em` marks                                                                                                                                                                                                                                        | Bold and italic spans.                                                                                                                                       |
| `code` mark                                                                                                                                                                                                                                                 | Inline code with a backtick delimiter longer than any run in the text.                                                                                       |
| `link` mark                                                                                                                                                                                                                                                 | As in Links, above.                                                                                                                                          |
| `mention`                                                                                                                                                                                                                                                   | As in Mentions, above.                                                                                                                                       |
| `bulletList`, `orderedList`, `listItem`                                                                                                                                                                                                                     | Nested Markdown lists; ordered lists keep a non-negative start, default 1.                                                                                   |
| `blockquote`                                                                                                                                                                                                                                                | Each line prefixed with `>` and a space.                                                                                                                     |
| `codeBlock`                                                                                                                                                                                                                                                 | Backtick fence of at least three, longer than every source run. Only a language token of letters, digits, `_`, `+`, or `-` is kept.                          |
| `table`, `tableRow`, `tableHeader`, `tableCell`                                                                                                                                                                                                             | Rectangular pipe table. The first all-header row is the header; otherwise an empty header is added. Cell paragraphs become inline spans separated by spaces. |
| `rule`                                                                                                                                                                                                                                                      | Thematic break `---`.                                                                                                                                        |
| `media`, `mediaSingle`, `mediaGroup`                                                                                                                                                                                                                        | One `[media omitted]` marker per node.                                                                                                                       |
| Merged or ragged tables; non-paragraph cell blocks                                                                                                                                                                                                          | `[unsupported content omitted]` for the table or the cell block.                                                                                             |
| `inlineCard`, `blockCard`, `embedCard`, `emoji`, `date`, `status`, `panel`, `expand`, `nestedExpand`, `decisionList`, `decisionItem`, `taskList`, `taskItem`, `bodiedExtension`, `extension`, `inlineExtension`, `caption`, `layoutSection`, `layoutColumn` | `[unsupported content omitted]`; no URL expansion or payload disclosure.                                                                                     |
| `strike`, `underline`, `subsup`, `textColor`, `backgroundColor`, `alignment`, `indentation`, `border`, `breakout`, `annotation` marks                                                                                                                       | The escaped text, followed by `[unsupported content omitted]` for each unsupported mark.                                                                     |
| Any other node or mark                                                                                                                                                                                                                                      | `[unsupported content omitted]`.                                                                                                                             |

## Children

When `children` is non-empty, `## Children` holds one table with the columns
`Work item`, `Type`, `Status`, and `Resolution`, one row per child in
Frontmatter order. `Work item` links `<key>: <title>`, or just `<title>`
without a key. Missing status or resolution shows an em dash (`—`). The table
is a readable view of the child records. It never contains child
descriptions, comments, or other fields. An empty child list omits the section.

## Example

The following uses synthetic IDs, keys, and content. It shows an Epic with one
included direct child.

```markdown
---
format: "workdown"
format_version: 1
type: "WorkItem"
source_id: "ari:cloud:jira:00000000-0000-4000-8000-000000000001:issue/10042"
title: "Publish partner availability"
resource: "https://source.example.com/browse/DEMO-42"
work_type: "Epic"
key: "DEMO-42"
work_status:
  name: "In Progress"
  category: "in_progress"
priority: "High"
tags:
  - "availability"
  - "partner"
created_at: "2026-11-01T09:00:00.000Z"
updated_at: "2026-11-15T10:30:00.000Z"
due_date: "2026-12-01"
generated:
  by: "workdown/1"
sources:
  - id: "ari:cloud:jira:00000000-0000-4000-8000-000000000001:issue/10042"
    resource: "https://source.example.com/browse/DEMO-42"
    title: "Publish partner availability"
    last_modified: "2026-11-15T10:30:00.000Z"
  - id: "ari:cloud:jira:00000000-0000-4000-8000-000000000001:issue/10043"
    resource: "https://source.example.com/browse/DEMO-43"
    title: "Define availability response"
children:
  - source_id: "ari:cloud:jira:00000000-0000-4000-8000-000000000001:issue/10043"
    title: "Define availability response"
    resource: "https://source.example.com/browse/DEMO-43"
    work_type: "Story"
    key: "DEMO-43"
    work_status:
      name: "To Do"
      category: "todo"
---

# Publish partner availability

## Description

Let partners check availability before submitting an order.

**Acceptance criteria**

- Return available quantity for a product.
- Explain when availability is unknown.

## Children

| Work item                                                                          | Type  | Status | Resolution |
| ---------------------------------------------------------------------------------- | ----- | ------ | ---------- |
| [DEMO-43: Define availability response](https://source.example.com/browse/DEMO-43) | Story | To Do  | —          |
```

A standalone work item, such as a Bug, has the same structure without
`children` or the Children section.

## Guarantees producers keep

- Unchanged content produces identical UTF-8 bytes, regardless of Jira field
  order, label order, paging, or retried reads. Changed included content
  produces changed bytes.
- `source_id` stays the same when the key or URL changes.
- Unknown format versions, invalid timestamps, duplicate identities, and
  [size-limit](limits.md#workdown-content) violations fail the export rather
  than being truncated.
