# Reference

This is just a placeholder.
Remove this file
when a real reference is ready.

[Diataxis](https://diataxis.fr/reference/) explains:

> Reference guides are technical descriptions of the machinery and how to
> operate it. Reference material is information-oriented.

In the context of Forge sample apps,
typical reference docs will capture APIs
surfaced by webtriggers or `apiRoute`.

## Limits

| Limit                                                                        | Value | Enforced by          | On exceeding                                                    |
| ---------------------------------------------------------------------------- | ----- | -------------------- | --------------------------------------------------------------- |
| Outgoing Peer Connections that are active or pending before expiry, per site | 10    | `connections.invite` | `invalid-params` (-32602), setup reason `connection-limit`      |
| Connectors offered by `bugSharing.get`                                       | 10    | `bugSharing.get`     | First 10 in storage order, Forge warning `workdown.bug-sharing` |

[ADR 0004](../../specs/adr/0004-outgoing-peer-connection-limit.md) records the
reason for the Peer Connection limit.
