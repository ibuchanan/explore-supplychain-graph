# Workdown format rationale

Historical comparison and research. See the [current format](../workdown-spec.md).

## Relationship to Threaddown

[Threaddown](threaddown.md) models a discussion as a summary followed by
chronological posts. Workdown models work as current structured state followed
by descriptive content. A description is not a first post, a child is not a
reply, and workflow status is not discussion status.

| Threaddown convention | Workdown treatment |
| --- | --- |
| Markdown with YAML Frontmatter | Retain. |
| Human- and LLM-readable content | Retain; do not require generated prose. |
| `title`, `resource`, `source_id`, `tags`, `sources` | Reuse their broad meanings. |
| `type: Discussion` | Use `type: WorkItem`. |
| `thread_status` separate from knowledge status | Use `work_status`; do not emit top-level `status`. |
| H1 summary and H6 chronological posts | H1 title and named H2 sections. |
| Full discussion and participant statistics | Not part of the core work-item format. |
| Additional unmapped platform fields | Namespaced [extension](../workdown-spec.md#extension) fields; no automatic passthrough, and a profile must allow each field. |
| `generated: { by, at }` | Retain `by` as `workdown/<format_version>`; omit conversion-time `at` to avoid artificial changes. |
| `sources` entries `{ id, resource, title }` | Retain; the primary entry adds the source's `last_modified`. |
| Reasonably reversible conversion | Explicitly lossy, curated snapshot; no round-trip promise. |

## Alignment with OKF

Like Threaddown, Workdown is shaped to be an
[Open Knowledge Format](https://github.com/GoogleCloudPlatform/open-knowledge-format)
(OKF) v0.2 concept, so an OKF consumer can ingest a Workdown document without a
Workdown-specific adapter. This section was checked against OKF's `SPEC.md`
(version 0.2); it is not an endorsement by OKF's maintainers.

OKF §11 requires only parseable YAML Frontmatter and a non-empty `type`. OKF
types are free strings that consumers must accept when unknown, so `WorkItem`
needs no registration. A Workdown document that meets this specification
therefore satisfies OKF v0.2 conformance for its Frontmatter. Four commitments
carry over from Threaddown:

1. **One type.** Every document declares `type: "WorkItem"`.
2. **Inherited provenance and trust.** Use OKF's `sources` and `generated`
   instead of parallel fields.
3. **Separated lifecycle.** A work item's workflow state is `work_status`, kept
   distinct from OKF's knowledge-lifecycle `status`.
4. **Extensible by producer.** Fields OKF has no word for are producer-defined
   extension keys (OKF §4.1): `format`, `format_version`, `source_id`,
   `work_type`, `key`, `work_status`, `resolution`, `priority`, `created_at`,
   `updated_at`, `start_date`, `due_date`, `parent`, and `children`.
   Workdown [extension](../workdown-spec.md#extension) namespaces are further producer-defined
   keys, which OKF consumers must not reject.

| Workdown field | OKF field | Treatment |
| --- | --- | --- |
| `type` | `type` | Always `WorkItem`. |
| `title` | `title` | Current work-item summary. |
| `resource` | `resource` | Canonical source item URL. |
| `tags` | `tags` | Source labels. |
| `sources` | `sources` (§5.1) | `{ id, resource, title }` per entry. OKF requires only `resource`; Workdown also requires `id` and `title`. The primary entry adds `last_modified`. |
| `generated` | `generated` (§5.2) | `by` is `workdown/<format_version>`. `at` is omitted: OKF does not require it, and a conversion time would change bytes without changing content. |
| `status` | `status` (§5.4) | Not emitted. Absent means OKF's default, `stable`, which a snapshot does not otherwise assert. |
| — | `verified`, `stale_after` | Not emitted. Workdown makes no verification or staleness claim; freshness is event-driven and may lag. |
| — | `description` | Not emitted. A summary would be generated prose. |

`last_modified` (OKF §5.1: when the source itself last changed) carries the
primary item's source modification time. OKF distinguishes it from
`generated.at`, which records the content's last meaningful change. OKF
timestamps are ISO 8601 with an explicit UTC offset, which Workdown's
`...Z` strings satisfy; they are quoted strings under the safe YAML subset.

The alignment is compositional: a downstream pass can emit further OKF concepts
whose `sources` point back at the `WorkItem` by `source_id`. Workdown claims
conformance for its own documents only, not for any bundle, `index.md`, or
`log.md` that stores them.

## Prior art

Workdown is a generated snapshot, which distinguishes it from plain-text
trackers that are edited in place. Primary sources consulted (each checked
against its own documentation; none establishes conformance):

- [git-issue](https://github.com/dspinellis/git-issue) stores each issue as a
  directory of plain-text files (`description`, `tags`, `comments/`,
  `attachments/`) inside the repository, with optional GitHub and GitLab
  integration.
- [git-bug](https://github.com/git-bug/git-bug) stores bugs in Git objects, not
  working-tree files, and offers bridges to Jira, GitHub, GitLab, and Launchpad.
  Its on-disk format is defined in its own specification.
- [Backlog.md](https://github.com/MrLesk/Backlog.md) stores each task as a
  Markdown file in a project-local folder and advises editing through its
  tooling to keep metadata consistent.
- [MADR](https://adr.github.io/madr/) shows the pattern of YAML Frontmatter
  (`status`, `date`, participants) plus fixed Markdown sections.
- [Org mode property drawers](https://orgmode.org/manual/Property-Syntax.html)
  are an earlier example of per-item key-value metadata in plain text.

Two lifecycle-integration lineages inform the design of the metadata, not its
encoding:

- [OSLC Change Management 3.0](https://docs.oasis-open-projects.org/oslc-op/cm/v3.0/ps01/change-mgt-spec.html)
  (OASIS Open Services for Lifecycle Collaboration,
  [open-services.net](https://open-services.net/)) defines a Change Request
  resource for defects and enhancement requests. It deprecates the free-text
  `oslc_cm:status` in favor of `oslc_cm:state`, standard state predicates (such
  as `oslc_cm:closed` and `oslc_cm:inProgress`) that map server-specific
  statuses to common meanings, and models relationships as typed links. Workdown
  borrows the separation of the source's status label from a normalized
  category. It does not adopt RDF, the OSLC vocabulary, or OSLC conformance.
- Software Lifecycle Integration (SLI), as described in Tasktop's
  [architecture whitepaper](https://www.tasktop.com/blog/software-lifecycle-integration-architecture/),
  uses a common data model of tasks and assets, related by containment (parent
  and child) and linking, and maps artifacts between systems of record. Workdown
  borrows the containment vocabulary behind `parent` and `children`. Mapping
  between systems is out of scope: Workdown is a one-way snapshot.

Workdown differs in being one-way and lossy: it does not keep a store, does not
round-trip, and discloses only an allowlist (see the Explore profile). Its
`work_status.category` follows the convention of Jira's status categories
(`todo`, `in_progress`, `done`); additional states such as `blocked` or
`canceled` are not defined. Issue links and typed relationships beyond
`parent` and `children` are excluded from version 1.
