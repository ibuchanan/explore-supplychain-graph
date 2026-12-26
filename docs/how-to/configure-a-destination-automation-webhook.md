# Configure a Destination Automation webhook

<!-- cspell:words Workdown -->

Use these steps as a Destination Site Admin after the incoming Peer Connection
is active and webhook configuration and rule side effects are approved.
Use the **Incoming webhook** trigger, not a Forge app event. Development
loopback never sends Automation notifications. The native read action is
separate and also works with other Jira Automation triggers. For where a rule
fits in the cross-site Bug handoff, see the [explanation][why].

## Connect the rule in Workdown admin

1. On the Destination site, configure a Jira Automation rule with the
   **Incoming webhook** trigger. Copy the generated **Webhook URL** and secret
   privately. Choose the rule's local action and agree on how it handles
   duplicate and stale notifications before enabling side effects.
2. On the same site, open **Workdown admin → Connectors**. In the **Peer
   Connections** table, select **View details** on the active **Receive** row
   for the sending site. The **Automation webhook** section is not available
   on **Send**, pending, revoked, or Development loopback connections.
3. If the section shows **Not configured**, paste the rule's values into
   **Webhook URL** and **Webhook secret**, then select **Save webhook**.
   Workdown validates the URL format, not rule ownership. If Workdown cannot
   confirm the settings, select **Reload webhook status** before trying again.
4. Check that the section shows **Configured**. That means the settings were
   saved, not that the rule ran. Enable the rule when approved, share a new
   test Workdown, and check the Jira Automation audit log for the expected run
   and local effect. Saving does not replay past Publications.

## Replace or remove the webhook

- To use a different rule or rotate its secret, select **Replace**. Both fields
  open blank. Paste both values and select **Save webhook**, or select
  **Cancel** to keep the current settings.
- To stop notifications from this connection, select **Remove → Confirm
  removal**. The status returns to **Not configured**. This does not disable
  the Jira Automation rule or undo actions it already ran.

For developers, `webhooks.get` and `webhooks.set` remain available through the
Development-only authenticated JSON-RPC endpoint. The UI does not need it.

## Handle repeat notifications

After graph acknowledgment, the webhook sends `connection`, `document`, and
`updateSequenceNumber`; the [notification reference][notification] gives the
payload and delivery rules. Use those fields to identify repeated notifications.
To handle stale notifications, compare the sequence with the latest one
processed for that connection and document under the rule's policy. If the
rule needs content, add the native action described below. Use the actual
sequence returned by the read, which may be newer than the notification.
Workdown does not guarantee exactly-once rule effects.

## Read Workdown in the rule

1. Add **Read received Workdown** on the Destination rule. Select a Jira
   Automation connection backed by an active Destination Jira user who has
   granted app consent. The action does not need a Jira API token or Source
   Jira access.
2. Set **Incoming Peer Connection ID** to
   `{{webhookData.connection}}` and **Workdown document ID** to
   `{{webhookData.document}}`. You can also use exact literal IDs with another
   trigger. Use the Destination incoming Connection, not its Source counterpart.
3. In later steps, select the action's output from the smart value picker.
   For example, `{{fetchedJiraWorkdown.updateSequenceNumber}}` gives the
   sequence actually read and `{{fetchedJiraWorkdown.workdown}}` gives its exact
   text. Avoid logging the Workdown or copying it to an unapproved audience.

The native action uses the same `document.get` Command without calling the
Development-only HTTP endpoint. The webhook token authenticates only the
trigger. An unavailable document or Connection fails the action and stops
later rule steps; see [Command errors][errors]. The
[action reference][action] lists its inputs and smart values, and
[Workdown format][format] describes the text in
`{{fetchedJiraWorkdown.workdown}}`.

To inspect a received Bug's fields and compare the latest retained sequence
with a webhook receipt, use the [Destination viewer][bug-viewer]. The viewer
is for people; the native action reads content for the rule.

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
[why]: ../explanation/why-supplychain-graph-shares-work-packages.md#how-the-other-features-fit
[notification]: ../reference/publication-and-automation.md#automation-webhook-notification
[errors]: ../reference/command-errors.md#sharing-and-reading-errors
[action]: ../reference/publication-and-automation.md#read-received-workdown-action
[format]: ../reference/workdown-format.md
