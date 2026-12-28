# Command errors

<!-- cspell:words Supplychain Workdown -->

Every Supplychain Graph surface uses the same Commands, so the same error codes
appear in Scout Action results (`{ "ok": false, "code": ... }`), the admin UI,
the **Received Workdown** viewer, Automation, and the Development JSON-RPC
endpoint. Errors never include source data, partial Workdown, credentials, or
private diagnostics. For `workdown.export`, JSON-RPC `error.data` can include a
validated `remediation` object with an `action` and `message`. Scout's
**Export Workdown** presents guidance appropriate to the Scout action.

A refusal never confirms that a restricted issue, Connection, or document
exists.

## General errors

| Code     | Message             | Meaning and next step                                                                                                                                                                                                                   |
| -------- | ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `-32602` | Invalid params      | A required input is missing or malformed, or the request is over a limit such as the outgoing Connection limit. Check the exact reference: a local issue key, ID, or canonical `/browse/KEY` URL; a Connection UUID; or a document ARI. |
| `-32001` | Forbidden           | Access, identity, or site context could not be verified, or the caller lacks the role. Also returned for a missing or unreadable issue. Check the site and the role in [Roles and surfaces](roles-and-surfaces.md).                     |
| `-32012` | Storage unavailable | App storage could not be read or written. Never means "missing". Check status before repeating a change.                                                                                                                                |
| `-32603` | Internal error      | An unexpected failure. Check local state before retrying a Peer Connection step, then hand off to the maintainer.                                                                                                                       |

## Workdown export errors

Returned by `workdown.export`, Scout's **Export Workdown**, `exchange.start`,
and Bug sharing. No failure returns a partial document.

| Code     | Message                  | Meaning                                                                                                                  | Retry?                                             |
| -------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------- |
| `-32002` | Profile mismatch         | The work item's type does not fit the profile, for example the wrong type name, the wrong hierarchy level, or a subtask. | No; choose an eligible work item.                  |
| `-32003` | Field unresolved         | A field, such as Start date, has no single compatible match in the project.                                              | No, not without a Jira field configuration change. |
| `-32004` | Field unreadable         | A field or value could not be read.                                                                                      | Maybe later.                                       |
| `-32005` | Issue ineligible         | The caller can read the issue, but the profile forbids sharing it, for example issue-level security.                     | No.                                                |
| `-32006` | Eligibility undetermined | Eligibility could not be confirmed, so the export fails closed. A team-managed project always returns this.              | Maybe later, except for a team-managed project.    |
| `-32007` | Children unreadable      | The direct-child listing was interrupted or incomplete.                                                                  | Maybe later.                                       |
| `-32008` | Document too large       | Over the [size limit](limits.md#workdown-content).                                                                       | Only after the content changes.                    |
| `-32009` | Too many children        | Over the [child limit](limits.md#workdown-content).                                                                      | Only after the children change.                    |

See [Workdown profiles](workdown-profiles.md) for eligibility rules.

## Sharing and reading errors

| Code     | Message                 | Meaning                                                                                                                                                                                     |
| -------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `-32010` | Connection unavailable  | The Connection is unknown, pending, revoked, in the wrong direction for this site, or otherwise unavailable. Its state is not revealed. Check that you are using this site's Connection ID. |
| `-32011` | Delivery unconfirmed    | `exchange.start` could not confirm delivery. The Destination may still have received it; check `exchange.status` before repeating.                                                          |
| `-32013` | Document unavailable    | The Connection is usable, but no retained document matches, or it was withdrawn.                                                                                                            |
| `-32014` | Logs unavailable        | The log read could not complete. Try again later or open **Workdown admin → Logs**.                                                                                                         |
| `-32020` | Documentation not found | Scout's **Read Documentation** has no guide at that exact path.                                                                                                                             |

If `exchange.status` shows `local-authority-lost`, the queued delivery stopped
because its registered account no longer had Project Admin authority. A
current Project Admin can run `exchange.start` again, even if the content is
unchanged.

## Peer Connection errors

| Code     | Message                        | Meaning                                                                                                                                 |
| -------- | ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| `-32015` | Connection binding unavailable | This site's installation or endpoint could not be confirmed. See the `binding` details in [Logs](logs.md#peer-connection-setup-events). |
| `-32016` | Invitation rejected            | Import or acceptance refused the invitation. The Operational log `reason` says why.                                                     |
| `-32017` | Invitation already recorded    | This invitation was already imported here. Check the existing row.                                                                      |
| `-32018` | Acceptance unconfirmed         | The Source's reply to acceptance could not be verified. Refresh the Connection row for **Retry acceptance** or revoke guidance.         |
| `-32019` | Readiness unconfirmed          | Readiness could not be confirmed. Refresh the Connection row for **Retry readiness** or revoke guidance.                                |

An error from a Peer Connection change does not prove that nothing was
written. Check this site's row before repeating a step. The
[connection guide](../how-to/set-up-a-workdown-connection.md#if-a-step-is-unconfirmed)
walks through recovery.
