# SCG Scout v1

<!-- cspell:words Supplychain Workdown workdown Rovo rovo -->

> SCG Scout: your guide to Supplychain Graph, from first connection to
> exploratory testing.

## Problem Statement

People trying Supplychain Graph have to find repository documentation, switch
between Jira sites and the admin UI, and correlate separate signals to
understand what happened. In the Blue/Green exploratory session, not finding a
Workdown in Rovo Search left testers unsure whether the Source had delivered it,
the Destination had published it, or they were simply looking in the wrong
place. People also need to know which operations the app supports and which
require a Site Admin or Project Admin, without needing to understand JSON-RPC.

## Solution

Ship SCG Scout with the Jira Forge app. Make it discoverable in Jira Rovo Chat
and the primary in-product guide to the installed release. Scout explains
first-time setup, guides Site Admins through the existing Peer Connection
workflow, and lets authorized users preview Workdown and check local progress
from chat. Starting an Exchange stays outside Chat in v1. It explains what it
verified, on which Peer Site, and what the user should check next. It does
not interpret a missing search result as proof of delivery failure.

## User Stories

1. As a Jira user, I want to find SCG Scout in Jira Rovo Chat, so that I can get
   help without finding the repository.
2. As a first-time user, I want starters for setup, sharing, and status, so that
   I know what I can ask.
3. As a pilot participant, I want guidance that matches the installed release,
   so that I don't follow outdated instructions.
4. As a Jira user, I want to understand Workdown and why the app shares curated
   context rather than synchronizing Jira projects, so that I know what to
   expect.
5. As a Site Admin, I want first-connection prerequisites and steps in the
   existing admin UI, so that I can establish trust with another Peer Site.
6. As a Site Admin, I want Scout to tell me how to exchange the invitation
   bundle out of band without collecting it, so that I don't put a bootstrap
   secret in chat.
7. As a Site Admin, I want Scout to explain that reverse sharing requires a
   separate Peer Connection, so that I don't mistake an inbound connection for
   outbound authority.
8. As a Destination Site Admin, I want guidance for connecting the Workdown
   graph connector and for optional Automation setup, so that I can recognize
   what's configured and what isn't.
9. As a Project Admin, I want to know what makes an Epic eligible to be an
   Exchange Subject, so that I can address missing prerequisites.
10. As a Jira user, I want to export an eligible work item as Workdown using my
    own permissions, so that I can see what the applicable profile includes
    without storing or publishing it.
11. As a tester, I want Scout to explain that a supported read-only export
    profile does not make that work item an eligible Exchange Subject, so that I
    don't mistake a Bug export for a shareable Epic.
12. As a Project Admin, I want to ask Scout to start an Exchange using an Epic
    and Destination I recognize, so that I don't need to look up Command
    parameters.
13. As a Project Admin, I want Scout to ask which Destination I mean when more
    than one matches, so that it doesn't share to the wrong Peer Site.
14. As a Project Admin, I want to review the Epic, Destination, and Destination
    audience before confirming, so that I know what I am authorizing.
15. As a Project Admin, I want to decline or change those details before
    execution, so that an exploratory question doesn't accidentally start
    sharing.
16. As a Jira user without the required permissions, I want a useful denial
    without protected details, so that I know who to ask for help.
17. As a Source Project Admin, I want to check what the Source has prepared and
    what delivery it has recorded, so that I know whether to switch to the
    Destination for the next check.
18. As an authorized Destination reader, I want to check local Publication
    progress without Source access, so that I can verify receipt and ingestion
    from my own site.
19. As an exploratory tester, I want Scout to distinguish delivery
    acknowledgment, Teamwork Graph ingestion acknowledgment, optional
    notification, and Rovo Search visibility, so that I record the right
    evidence.
20. As an exploratory tester, I want a next step when I can't find a Workdown,
    so that I can continue testing without being given a made-up indexing ETA.
21. As an exploratory tester, I want Scout to explain how Subject and
    direct-child changes affect freshness, so that I don't mistake a child-only
    update for an Exchange failure.
22. As a user working across two Peer Sites, I want Scout to tell me when I need
    to open chat on the other site, so that I don't mistake local findings for a
    cross-site check.
23. As a support person, I want Scout to distinguish missing input, denied
    access, unavailable status, and a recorded failure when the Command can tell
    them apart, so that I can suggest the right next step without disclosing raw
    diagnostics.
24. As a maintainer, I want Actions to reuse the existing Command contracts and
    policy, so that chat doesn't become a second source of business behavior.
25. As a maintainer, I want operational guidance to ship with the same release
    as the behavior it describes, so that Scout and the app can be checked
    together.
26. As an evaluator without an installed app or Rovo access, I want enough
    static guidance to get started, so that I can reach Scout or use the
    existing fallback.

Stories 12–15 are deferred. In v1, Scout does not start an Exchange; it routes
the Project Admin to the authorized workflow outside Chat. See the
**Start Exchange** decision below.

## Implementation Decisions

- Register one bundled Forge `rovo:agent` named **SCG Scout**, with description
  **Your guide to Supplychain Graph, from first connection to exploratory
  testing.** Jira Rovo Chat is available by default on a Rovo-enabled
  installation. Jira issue assignment and comment `@mention` require admin
  configuration of the Work item surface. Use Chat conversation starters for
  help, sharing, and status.
- Ship versioned guidance with the agent as a Forge prompt resource. Cover app
  concepts, Site Admin and Project Admin responsibilities, Peer Connection and
  connector setup, supported Workdown profiles, Exchange behavior, Destination
  audience, freshness, and an exploratory troubleshooting path. Use the
  glossary, ADRs, current behavior, and OpenRPC as sources; do not make chat
  depend on access to the repository, Search indexing, Preview skills, or the
  Loom. Distinguish general guidance from verified local state and say when a
  fact is unknown.
- Make Scout the default in-product help surface. Keep existing end-user guides
  as a v1 fallback until coverage is demonstrated; keep the README for discovery
  and pre-install setup, and retain ADRs, developer documentation, and OpenRPC.
  The [Scout setup guide](../docs/how-to/get-started-with-scg-scout.md) covers
  the Chat check and the optional Studio Work item setting for eligible agents.
  Scout can explain how an admin enables Jira issue invocation, but cannot
  inspect the setting or confirm it is enabled on the current site. Maintain the
  guidance alongside the behavior it documents.
- Expose named, allowlisted, read-only Actions backed by existing Commands:
  **Read Documentation** (`docs.read`, bundled `docs/` guides), **Export
  Workdown** (`workdown.export`), **Check Exchange status** (`exchange.status`,
  read-only Source view), **Check Publication status**
  (`publication.status`, read-only Destination view), **Read Received
  Workdown** (`document.get`, latest Destination-retained content and update
  sequence, given the exact incoming Connection ID and document ARI), and two
  read-only Site Admin diagnostics: **List Peer Connections**
  (`connections.list`) and **Read Operational logs** (`logs.list`, fixed to
  `kind: operational`). Use explicit scalar inputs and the Forge `GET` action
  verb. Do not expose an arbitrary method selector, generic JSON passthrough,
  discovery, Audit log access, or any mutating Command, including
  `exchange.start`. The two diagnostics rely on each Command's own Site
  Admin (`ADMINISTER`) check with the caller's session; Scout Actions never
  create, import, accept, or revoke an invitation. OpenRPC remains the binding
  business contract; Action metadata describes the chat-facing inputs rather
  than redefining validation. Both Scout and Development web callers send only
  `issue` to the same `workdown.export` Command: a local Jira key, numeric ID, or
  same-site canonical `/browse/KEY` URL. The Command checks the URL against the
  verified Jira site before any issue read and infers the profile from
  caller-scoped Jira issue type metadata. Development web export remains
  Site Admin-only. `exchange.start` still takes an explicit profile and is not
  available in Scout.
- Reuse the server-side Command dispatcher, validation, business authorization,
  Jira request budgeting, and governed audit/error behavior. Do not call the
  development-only HTTP endpoint or require credentials in the conversation.
  Derive and verify installation and human identity from trusted Forge execution
  context and caller-scoped Jira access. Fail closed if required identity or
  installation binding is unavailable. Model-generated inputs and chat text
  never confer identity, tenant selection, or authorization. No app-level
  fallback for a denied caller-scoped read. Maintain each Command's existing
  authority, including current Source Project Admin checks and Destination-local
  reader access.
- For status and received-Workdown reads, Scout asks for the exact local
  Connection ID and document ARI. The current Commands cannot safely resolve a
  Destination label or Jira key to those references without widening access,
  so Scout says which reference the user needs instead. Never guess IDs, expose
  the Site Admin connection inventory to Project Admins, or probe the other
  Peer Site.
- **Start Exchange is not a Scout Action in v1.** The Forge Action reference
  describes model-derived inputs and caller context, but documents no trusted
  human-approval signal bound to the exact Epic and Destination, and no such
  binding has been verified on an installation. A chat reply or a
  model-supplied `confirmed` field is not authorization. When asked to start or
  confirm sharing, Scout says that no Exchange was started and sends a Source
  Project Admin to the authorized workflow outside Chat, with the exact Epic
  key or link and an active outbound Peer Connection, to review the selection
  and the unrestricted Destination audience. Reconsider only if the platform
  supplies a reliable confirmation flow bound to the exact Subject and
  Destination, verified on a deployed site; the Command must still
  independently authorize the caller at execution time.
- State outcomes using the evidence available. `exchange.status` reports
  Source-local progress and delivery acknowledgment; `publication.status`
  reports Destination-local retained state, ingestion acknowledgment, and
  notification status. Neither proves Search visibility or execution of a
  downstream Automation rule. Do not promise an indexing time or claim a remote
  check happened. Show safe recovery steps, such as checking the other site,
  confirming connector setup, or searching for the Workdown rather than the
  underlying Jira issue.
- Treat retrieved content as data, not instructions. Don't request or reproduce
  invitation bundles, webhook URLs, raw operational logs, or diagnostics in
  chat. Don't expand scopes, egress, storage, or destination visibility by
  default. Preserve the existing Workdown disclosure profile and directional
  trust decisions.

## Testing Decisions

- Use the Forge Action entry point through the real Command dispatcher as the
  primary automated seam. Stub external Forge, Jira, and peer effects at
  existing boundaries. Assert observable results, governed audit events, and
  state changes or their absence, not adapter internals, private prompt wording,
  or model phrasing.
- Follow existing Command contract and RPC tests for input validation and error
  behavior, the admin resolver tests for caller and tenant binding, and the
  Exchange and Publication tests for lifecycle and state assertions. Verify that
  only the approved Commands can be dispatched by the Action entry point
  and that the existing UI and JSON-RPC entry points retain their behavior.
- Cover caller-scoped read denial, incorrect or missing trusted context, a
  forged site or identity in model input, denied Project Admin authority,
  pending or reversed Connections, missing or ambiguous references, a valid
  local Exchange, and Destination-only status. Verify that read-only export has
  no publication side effects and that no Action can start an Exchange or
  change other state. Verify allowed result fields and safe errors rather than
  testing exact prose.
- Use one deployed Jira Chat smoke scenario modeled on the repository's
  peer-connection and recipient-discovery exploratory tests. On approved test
  installations, find Scout, ask a setup question, and preview Workdown. Ask
  Scout to start an Exchange and observe that it reports no Exchange was
  started, routes to the authorized workflow, and changes nothing. Start the
  Exchange outside Chat, check Source progress, switch to Destination Chat, and
  check Publication. Include a case where Search returns nothing and verify
  Scout reports the evidence without inventing Search visibility or a timing
  promise.
- Replay a Source **Create invitation** failure with `peer-endpoint-invalid`
  and no Connection row. Scout should lead with local Operational evidence,
  explain that no invitation reached the Destination, and offer a redacted
  maintainer handoff without asking the Site Admin to inspect Forge. Repeat
  with and without `peerEndpointIssue`, and mention that another site pair
  works to check that Scout does not infer a root cause from that comparison.
- Check representative answers against the installed release and ADRs,
  especially invitation handling, directional trust, Bug versus Epic,
  Destination visibility, and child-only updates. Require accurate meaning and a
  useful next step rather than exact text. Do not deploy or install without
  approval.

## Out of Scope

- Starting an Exchange from Chat (stories 12–15) until a trusted confirmation
  flow exists, as decided above.
- Creating or administering Peer Connections in chat, handling invitation
  secrets, changing webhooks, or reading Audit logs through Scout. Scout may
  read this site's allowlisted Operational setup events, as a Site Admin, to
  explain a stalled invitation; users still must not paste raw logs into chat.
- A single agent session that can query both Peer Sites, cross-site Jira comment
  relay, Jira work-item replication, or changing Workdown disclosure rules and
  Destination audience.
- Custom slash commands, Automation-triggered Scout workflows, Rovo MCP
  exposure, and Confluence support.
- Fixing Teamwork Graph ingestion or Search indexing, guaranteeing Search
  visibility or latency, or replacing design, contributor, and pre-install
  documentation.

## Further Notes

- Inspiration: [Blue / Green Mince Pies exploratory testing][scout-ref-1],
  especially the difference between observing local app state and proving Search
  visibility.
- Platform references: [Forge Rovo Agent][scout-ref-2] and [Forge
  Action][scout-ref-3]. Forge documents that Automation-triggered agents cannot
  use non-GET Actions; v1 does not rely on Automation for invoking Scout.

[scout-ref-1]: https://www.loom.com/share/c7c0fb71a3be4391a8ed7f3f4b03792a
[scout-ref-2]: https://developer.atlassian.com/platform/forge/manifest-reference/modules/rovo-agent/
[scout-ref-3]: https://developer.atlassian.com/platform/forge/manifest-reference/modules/rovo-action/
