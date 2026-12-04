# Destination withdrawal on revocation

Either a local administrator or a verified peer revocation can trigger
Destination withdrawal. Revocation commits the local tombstone and cleanup
obligation together. Access and new delivery commits are blocked immediately;
cleanup runs separately on the existing Forge queue. Source peer acknowledgment
means the Destination revoked the Connection, not that withdrawal completed.
An unreachable Destination can remain unaware of revocation.

`connections.revoke` and `connections.list` report separate storage and TWG
stages on revoked incoming Connections only. These are local observations, not
live worker state. `not-required` requires a complete inventory and no targets
for that stage. Older Connections have no complete inventory: clean known
copies and report `unknown` when coverage cannot be established. There is no
backfill of pre-inventory documents or discovery of their historical connectors.

The Destination retains a Connection-scoped inventory in the same conditional
transaction as the document and its receipt. A revocation racing that transaction
can only see the entire committed inventory entry or reject the write. Before
sending an ingestion, the worker journals the actual connector ID behind the
active lifecycle fence. The queue deletes retained metadata and all content
chunks, and deletes the scoped external object ID on each recorded connector,
even if the current connector binding changed. The inventory retains hashed
keys and cleanup metadata, not Workdown bytes or raw Jira document IDs.

Each target has one initial attempt and three intended retries, with the safe
failure categories, jitter and provider retry guidance in
[the retry policy](workdown-retries.md). A terminal failure on one target does
not prevent cleanup of subsequent known targets. After a TWG delete
acknowledgment, a still-unresolved write keeps the stage unconfirmed. Cleanup
retries deletion so a write that completes late can be followed by another
delete. If uncertainty persists, the stage reports `exhausted`, not `succeeded`.
There is no recovery sweep for an enqueue gap or expired event.

Withdrawal cannot recall exports or undo Jira Automation actions. A TWG delete
acknowledgment is not a promise of immediate Search removal. Ticket 42
characterized that API with a disposable object; Connection-triggered withdrawal
still requires an approved installed verification. Local tests use isolated
synthetic peers and cannot establish installed queue, storage, or TWG behavior.
