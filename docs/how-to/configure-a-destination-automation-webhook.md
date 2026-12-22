# Configure a Destination Automation webhook

<!-- cspell:words Workdown -->

Use these steps as a Destination Site Admin after the incoming Peer Connection
is active and webhook configuration and rule side effects are approved.
Use the incoming webhook trigger, not a Forge app event. Development loopback
never sends Automation notifications.

1. On the Destination site, configure and enable a Jira Automation rule with
   the **Incoming webhook** trigger. Keep the generated HTTPS URL and webhook
   token private. Choose the rule's local action and agree on how it handles
   duplicate and stale notifications before enabling side effects.
2. Using the authenticated Destination JSON-RPC endpoint, call `webhooks.set`
   with a response ID, the incoming `connection` ID, and `configuration`
   containing the generated `url` and its token as `webhookSecret`. The
   Destination Site Admin must choose a rule on the Destination site; URL
   validation does not establish rule ownership.
3. Call `webhooks.get` with the same `connection` and verify `configured` is
   `true`. Neither command returns the URL or token. Configuration alone does
   not prove receipt or run the rule; replacing it does not replay past
   Publications. To remove it after approval, call `webhooks.set` with
   `configuration: null`.

After graph acknowledgment, the webhook sends `connection`, `document`, and
`updateSequenceNumber`. Use those fields to identify repeated notifications.
To handle stale notifications, compare the sequence with the latest one
processed for that connection and document under the rule's policy. If the
rule needs content, authenticate separately to Destination-local `document.get`
with `connection` and `document`; the webhook token does not authorize that
read. Use the actual sequence returned by the read, which may be newer than
the notification. Workdown does not guarantee exactly-once rule effects.

To inspect a received Bug's fields and compare the latest retained sequence
with a webhook receipt, use the [Destination viewer][bug-viewer]. The viewer
is for people; the rule still needs a separately authenticated content read.

Revoking the incoming Peer Connection stops new webhook notifications and
removes its stored URL and token from Workdown. If Forge logs show
`workdown.automation.retirement` with `outcome: failed`, call
`connections.revoke` again on the Destination with the same `connectionId`.
This retries credential removal without reactivating the Connection. Check
for `outcome: succeeded` for that Connection in Forge logs. Revocation does
not disable the Jira Automation rule or undo actions it already ran.

For pilot verification, use the [two-site checklist][pilot]. Record matching
Automation execution evidence and local effects separately from HTTP success.
Do not record URLs, tokens, or unapproved content.

[bug-viewer]: inspect-a-received-bug-workdown.md
[pilot]: evaluate-a-two-site-workdown-pilot.md
