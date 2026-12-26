# ADR 0002: Workdown disclosure boundaries for Jira source profiles

<!-- cspell:words Workdown workdown Rovo -->

## Context

Explore shares curated Jira Epic context across sites.
[ADR 0001](0001-unrestricted-destination-visibility.md) makes shared content
unrestricted at the destination, so the Workdown content rules are the only
control over what leaves the source site. The
[Workdown format][format-ref] defines the generic work-item format; the
[Jira Epic profile][epic-ref] defines the app’s source rules.

## Decision

Approve the Explore Jira Epic profile as documented in [the Jira Epic profile][epic-ref]
as the disclosure boundary, including:

- an explicit allowlist of fields; everything not listed is excluded, with no
  passthrough and no wildcard extension;
- direct children only, completed children included, no recursion, issue links,
  or legacy Epic Link fallback;
- no `parent` for an Epic;
- exclusion of items with issue-level security, and failure rather than partial
  sharing when eligibility is uncertain;
- failure of the whole candidate on any incomplete read, retaining the last
  successful document;
- the Atlassian Resource Identifier of the issue as `source_id`.

The field allowlist is not PII or secret redaction. Text inside an allowed
description is disclosed as written.

The [Jira Bug profile][bug-ref] is approved for
caller-scoped, read-only export and opt-in project sharing to one ready outgoing
Peer Connection. A Project Admin enables the route; background work uses that
admin's Jira permissions, rechecks project administration, and runs the same
profile against the current issue in the configured project. Turning sharing
off or changing its Connector stops queued work for the old route but does not
recall delivered copies. It discloses a Bug's stable source ID,
current key and browse URL, summary, work type, description, workflow state,
priority, and modification time, plus required Workdown metadata. It does not
traverse related work or look up Start date. Eligibility requires a readable
standard Bug in a company-managed project with confirmed absence of issue-level
security. Missing, unreadable, secured, or uncertain inputs fail closed.
The description renderer is not a redaction mechanism. This decision does not
extend Exchange or event-driven refresh to any work type other than the Epic
and Bug profiles described here.

The [Test, Test Set, Test Plan, and Test Execution][test-ref] profiles are
approved for the same single-item allowlist and caller-scoped eligibility as
Bug. The 2026-12-17 decision replaces the requirement to verify and pin
Xray-owned issue-type IDs. An exact Jira type name and standard hierarchy are
sufficient for the type check, whether Xray, another app, or a Jira admin
created the type. This does not establish app ownership or expand the approved
fields. These approvals cover only the `workdown.export` Command; they do not
extend to the admin UI, Rovo Actions, Exchange, or event-driven refresh.

## Alternatives Considered

- Configurable per-project field profiles: more flexible, but moves the
  disclosure decision to each administrator and out of reviewed code; excluded
  by the agreed scope.
- Share comments, links, or people fields: richer context, but a larger
  disclosure surface with no cross-site permission mapping.
- Redact descriptions for PII or secrets: a heavy, unreliable guarantee for an
  exploration; the boundary is instead stated plainly.

## Consequences

- Source Project Admins must understand that the description is shared verbatim.
- Changing an allowlist, child rule, or eligibility rule requires a new review
  and an update to this ADR and the affected
  [source profile][profiles-ref].
- Source permission changes and missed events can leave stale content at the
  destination; withdrawal and freshness limits remain as in the
  [Exchange specification](../exchange.md).
- Approval of the disclosure boundary does not satisfy the event and ingestion
  implementation gates, resolve field-mapping ambiguities, or fix the byte and
  child-count numeric limits.

## Related

- [Workdown specification](../workdown-spec.md)
- [Jira export evidence](../evidence/jira-export.md)
- [Workdown scope](../design-history/workdown-scope.md)
- [ADR 0001](0001-unrestricted-destination-visibility.md)
- [Package specifications](../README.md)

[format-ref]: ../../docs/reference/workdown-format.md
[profiles-ref]: ../../docs/reference/workdown-profiles.md
[epic-ref]: ../../docs/reference/workdown-profiles.md#epic-profile-jira-epic
[bug-ref]: ../../docs/reference/workdown-profiles.md#bug-profile-jira-bug
[test-ref]: ../../docs/reference/workdown-profiles.md#test-work-item-profiles
