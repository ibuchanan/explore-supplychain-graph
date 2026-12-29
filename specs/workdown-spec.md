# Workdown Specification

<!-- cspell:words Workdown Frontmatter Threaddown -->

Status: format approved by Ian Buchanan on 2026-11-15. Source-profile approval
is recorded in [ADR 0002](adr/0002-workdown-disclosure-boundary.md).

The externally visible contract now lives in the reference documentation:

- [Workdown format](../docs/reference/workdown-format.md): document structure,
  Frontmatter schema, extensions, identity and dates, safe YAML, the
  description and Jira rich-text treatment, children, and an example.
- [Workdown profiles](../docs/reference/workdown-profiles.md): the Jira Epic,
  Bug, and test work-item profiles, their field allowlists and eligibility.
- [Limits](../docs/reference/limits.md#workdown-content): size and child caps.

Change those pages together with the format or a profile. This file keeps the
maintainer obligations that are not visible to readers.

## Change control

- The format is independent of transport, indexing, and sharing policy. See
  [Exchange](exchange.md) and [Publication](publication.md) for sequencing,
  delivery, and ingestion; they are not format requirements.
- Adding a core field requires a reviewed format revision and a
  `format_version` change. Adopting an extension field in a profile does not,
  but the governing disclosure profile must list the exact field with its
  meaning, source, and type. No profile may allow a namespace, a wildcard, or a
  whole-source passthrough.
- A profile change that widens disclosure needs an updated disclosure
  decision before implementation.
- `## Comments` is reserved. A discussion-style comment record belongs to
  [Threaddown](design-history/threaddown.md), not to the core format. The
  [format rationale](design-history/workdown-format-rationale.md) compares
  Workdown with Threaddown, OKF, and prior art.

## Implementation notes

The exporter in [`src/workdown/`](../src/workdown/) implements the six Jira
profiles through the [Jira adapter](../src/adapters/jira/). It is not a
source-neutral API.

- `workdown.export` infers the profile from the requested issue's verified,
  caller-scoped Jira type metadata; neither its web nor Scout binding accepts a
  profile override. `exchange.start` retains its explicit `jira-epic` profile.
  The shared Command catalog uses `-32021` for profile mismatch on both paths.
- Producers emit `source_id` as the source documents it, with no added
  normalization. Numeric Jira issue ID stability on same-site project moves is
  an accepted premise, not a live move experiment.
- Start date resolves through a unique compatible `stableId`, then validates
  the exact resolved field in the issue's project. Do not match by display
  name, substitute Target start, or hard-code field IDs. Omit a known absent
  value; never infer absence from an incomplete or ambiguous result.
- The size limit measures the complete serialized document, including
  Frontmatter, escaped Markdown, and the final newline, not JavaScript string
  length or source text. The caps are application-profile policies, not
  universal format limits. The [platform limits review](evidence/platform-limits.md)
  explains the headroom; they are not documented Teamwork Graph limits, and
  local storage sizing does not establish worst-case installed behavior.
- See the [Jira export evidence](evidence/jira-export.md) for implementation
  gates and what was checked on an installed site.

## Acceptance criteria for implementations

All Workdown producers MUST verify:

- **Serialization determinism:** Unchanged content produces identical UTF-8
  bytes; field ordering and whitespace match the specification exactly.
- **Identity stability:** The same source item produces the same `source_id`
  after key or resource changes; a changed identity indicates a new item.
- **Deterministic output:** Reordered API fields, labels, paginated results,
  and retried reads produce identical bytes. Included content changes produce
  changed bytes.
- **Safe text handling:** Headings, mentions, unsafe links, media, and
  unsupported source nodes are handled as specified. Raw HTML is never emitted.
- **Extension discipline:** Emit only extensions adopted by the profile. Sort
  their fields deterministically. Consumers ignore unknown namespaces.
- **Validation and limits:** Unknown format versions, invalid timestamps,
  duplicate identities, and size-limit violations are rejected without silent
  truncation.

## Reuse question

- **Share the format only:** a consumer can use the schema and sample documents
  without taking a runtime dependency. The [Frontmatter schema][schema] is
  generated into runtime validators. Text structure and metadata/body
  consistency need separate tests; the schema alone is insufficient.
- **Evaluate a codec or validator:** [`workdown-validation.ts`][validator] is
  closer to a reusable seam than the exporter, but check profile assumptions
  and dependency direction first. Compare canonical byte fixtures, malformed
  text and safe Markdown expectations, metadata ordering, and version handling
  across at least one other writer or reader before extracting.
- **Keep Jira export in the app unless a second exporter needs the same policy.**
  The current code binds Jira field resolution, authority and disclosure limits
  to rendering. A normalized work-item input is a possible interface, not an
  API that exists. A shared formatter must not choose the sharing principal,
  tenant, eligible fields, refresh behavior, or Destination audience.

[schema]: ../src/workdown/workdown-frontmatter.schema.json
[validator]: ../src/workdown/workdown-validation.ts
