# Logging and audit

<!-- cspell:words Workdown -->

[`src/logging/`][source] owns the app's stored audit and operational records.
The pinned [`@forge-ahead/logging` dependency][dependency] supplies the Forge
logger and request-local log context. It does not own this app's event schema,
persistence, permissions, retention, or viewer.

## App-owned contracts

| Responsibility | Current owner and boundary |
| --- | --- |
| Operational capture | [`logging.ts`][capture] wraps the dependency logger and captures selected safe event fields for bounded, best-effort writes. Console output is not a stored event or an audit guarantee. |
| Audit | [`audit.ts`][audit] implements the app audit port. Trust-changing Peer Connection Commands use required audit under [ADR 0003][peer-security]; ordinary operational capture cannot substitute for it. |
| Storage and read model | [`log-events.ts`][events] writes validated events to the Forge `log-event` entity. [`logs.ts`][read] applies type and window filters, cursor binding, and 90-day audit / 7-day operational query windows. The viewer is not a complete audit trail. |
| Access and rendering | The [resolver][resolver] verifies trusted install/session context and the read model checks Jira global admin authority. The [UI Kit viewer][viewer] consumes the resolver; a hidden page is not authorization. |

Do not persist raw Workdown, credentials, endpoints, or upstream responses
as a shortcut for diagnostics. Preserve the difference between required audit
for trust changes and bounded operational capture. The [UI record][history]
contains earlier design constraints and dated installed evidence, not proof
that all event classes or denial paths are verified in the cloud.

## Reuse question

- **Keep it local** if only Workdown needs these events. This keeps policy near
  the Command that knows the event and avoids a cross-repository release.
- **Evaluate an upstream capture hook** if another Forge app needs request-local
  buffering. A hook could accept a caller-supplied filter and sink; compare it
  with the pinned logger's existing destination support before adding an API.
  The logger must not have to import Workdown schemas, know Jira admin policy,
  or assume Forge storage keys. Check bounded flush behavior under sink failure,
  async context isolation, and sensitive-field filtering.
- **Evaluate a companion store or reader** only if a second app shares query,
  retention, and pagination requirements. Keep classification, authorization,
  required audit semantics, and entity registration app-owned unless the new
  interface can preserve their independent guarantees. Moving the UI is a
  separate choice from moving capture or storage.

[source]: ../src/logging/
[dependency]: ../package.json
[capture]: ../src/logging/logging.ts
[audit]: ../src/logging/audit.ts
[events]: ../src/logging/log-events.ts
[read]: ../src/logging/logs.ts
[resolver]: ../src/logging/log-resolver.ts
[viewer]: ../src/frontend/log-viewer.tsx
[peer-security]: adr/0003-directional-peer-connection-security.md
[history]: design-history/admin-ui-design.md
