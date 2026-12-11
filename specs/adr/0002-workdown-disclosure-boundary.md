# ADR 0002: Workdown disclosure boundaries for Jira source profiles

## Context

Explore shares curated Jira Epic context across sites. [ADR 0001](0001-unrestricted-destination-visibility.md) makes shared content unrestricted at the destination, so the Workdown content rules are the only control over what leaves the source site. The [Workdown specification](../workdown-spec.md) defines the generic work-item format; the [Jira Epic profile](../workdown-spec.md#jira-epic-profile) defines the app’s source rules.

## Decision

Approve the Explore Jira Epic profile as documented in [the Jira Epic profile](../workdown-spec.md#jira-epic-profile)
as the disclosure boundary, including:

- an explicit allowlist of fields; everything not listed is excluded, with no passthrough and no wildcard extension;
- direct children only, completed children included, no recursion, issue links, or legacy Epic Link fallback;
- no `parent` for an Epic;
- exclusion of items with issue-level security, and failure rather than partial sharing when eligibility is uncertain;
- failure of the whole candidate on any incomplete read, retaining the last successful document;
- the Atlassian Resource Identifier of the issue as `source_id`.

The field allowlist is not PII or secret redaction. Text inside an allowed description is disclosed as written.

The [Jira Bug profile](../workdown-spec.md#jira-bug-profile) is approved for
caller-scoped, read-only export only. It discloses a Bug's stable source ID,
current key and browse URL, summary, work type, description, workflow state,
priority, and modification time, plus required Workdown metadata. It does not
traverse related work or look up Start date. Eligibility requires a readable
standard Bug in a company-managed project with confirmed absence of issue-level
security. Missing, unreadable, secured, or uncertain inputs fail closed.
The description renderer is not a redaction mechanism. This decision does not
extend Exchange, event-driven refresh, or approval to any other work type.

The [Xray Test profile](../workdown-spec.md#xray-test-profile) is separately
approved for the same single-item allowlist and caller-scoped eligibility as
Bug. A trusted deployment operator must pin the verified Xray Test Jira
issue-type ID for each enabled source site; the display name alone is not
evidence of identity. The export does not read or include TestSteps,
requirements, attachments, or related work.

The [Xray Test Set profile](../workdown-spec.md#xray-test-set-profile) is
separately approved for the same single-item allowlist and caller-scoped
eligibility as Bug and Test, with a separate verified Xray Test Set Jira
issue-type ID pinned for each enabled source site. It does not read or export
member Tests, membership IDs, or other related data.

The [Xray Test Plan profile](../workdown-spec.md#xray-test-plan-profile) is
separately approved for the same single-item allowlist and caller-scoped
eligibility, with its own verified Xray Test Plan Jira issue-type ID pinned
for each enabled source site. It does not read or export subtasks, Tests,
Test Executions, or their IDs.

The [Xray Test Execution profile](../workdown-spec.md#xray-test-execution-profile)
is separately approved for the same single-item allowlist and caller-scoped
eligibility, with its own verified Xray Test Execution Jira issue-type ID
pinned for each enabled source site. It does not read or export Test Runs,
evidence, linked defects, or their IDs. These approvals do not extend to
other Xray types, Exchange, or event-driven refresh.

## Alternatives Considered

- Configurable per-project field profiles: more flexible, but moves the disclosure decision to each administrator and out of reviewed code; excluded by the agreed scope.
- Share comments, links, or people fields: richer context, but a larger disclosure surface with no cross-site permission mapping.
- Redact descriptions for PII or secrets: a heavy, unreliable guarantee for an exploration; the boundary is instead stated plainly.

## Consequences

- Source Project Admins must understand that the description is shared verbatim.
- Changing an allowlist, child rule, or eligibility rule requires a new review
  and an update to this ADR and the affected
  [source profile](../workdown-spec.md#source-profiles).
- Source permission changes and missed events can leave stale content at the destination; withdrawal and freshness limits remain as in the [Exchange specification](../exchange.md).
- Approval of the disclosure boundary does not satisfy the event and ingestion implementation gates, resolve field-mapping ambiguities, or fix the byte and child-count numeric limits.

## Related

- [Workdown specification](../workdown-spec.md)
- [Jira export evidence](../evidence/jira-export.md)
- [Workdown scope](../design-history/workdown-scope.md)
- [ADR 0001](0001-unrestricted-destination-visibility.md)
- [Package specifications](../README.md)
