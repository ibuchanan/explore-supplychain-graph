# Automation webhook: Connection details UI spec

<!-- cspell:words Workdown -->

Status: Implemented. Current behavior is in
[Publication and Automation](../../docs/reference/publication-and-automation.md#automation-webhook-notification).

## Strategy and scope

A Destination Site Admin can connect a Jira Automation rule to an incoming
Workdown Peer Connection without using JSON-RPC or copying a connection ID.
In [the Loom walkthrough][loom], Chris opens **View details** expecting a place
to paste the webhook. Put the form there rather than adding an admin page or
changing how users author rules in Jira Automation.

## Placement and interaction

On the Destination site, open **Workdown admin → Connectors → Peer Connections**.
Select **View details** on the active **Receive** connection. Add a section
labeled **Automation webhook** inside **Peer Connection details**, showing its
configuration status. Do not offer configuration on outgoing, pending,
revoked, or Development loopback connections.

1. Explain: “In Jira Automation on this site, add an **Incoming webhook**
   trigger to your rule. Copy its webhook URL and secret here.” Link to the
   [setup guide][setup]. The rule and its actions remain in Jira Automation.
2. When **Not configured**, show **Webhook URL** and **Webhook secret** fields.
   Mask the secret. **Save** submits both values together using the selected
   connection; editing a field does not change the saved settings.
3. When **Configured**, show **Replace** and **Remove**. **Replace** opens the
   same form with both fields blank. **Cancel** discards the draft and keeps the
   existing configuration. **Remove** asks for confirmation: it stops future
   notifications from this connection but does not disable the Jira Automation
   rule or undo actions already run.
4. After saving, show **Configured** and explain that saving does not run the
   rule or replay prior publications. To verify the setup, share a new test
   Workdown and check the rule's audit log for the expected execution and effect.

## States

| State | Behavior |
| --- | --- |
| Ideal | Show **Configured**, with **Replace** and **Remove**. Never display saved credentials. |
| Empty | Show **Not configured**, the same-site setup instructions, and the two-field form. |
| Loading | Show progress while reading status. While saving or removing, disable repeated submissions. |
| Error | Show a retryable load error without assuming **Not configured**. For invalid input, identify the field without echoing its value. For a failed write, do not claim success; if the outcome is uncertain, reload status before retrying. For denied access or an unavailable connection, close the form and explain why it cannot be edited. |

## Implementation constraints and acceptance

- Reuse the existing `webhooks.get` and `webhooks.set` command behavior through
  an authenticated Forge resolver. Preserve server-side validation, local
  Jira global `ADMINISTER` authorization, the active incoming connection check,
  and durable critical audit attempt recording before mutation. Keep the
  development-only HTTP endpoint unchanged.
- Treat both credentials as write-only. Do not include them in logs, audit
  events, error messages, or browser persistence. Clear draft fields on
  successful save, cancellation, or leaving or switching connection details.
  Ignore stale responses if the user switches connections while a request runs.
- Use standard Forge UI Kit components with readable labels and inline errors.
  Do not add a test-send action: saving settings must not trigger rule effects.
- Update Scout and the setup guide with the exact Destination navigation and
  the distinction between configuring the trigger and adding the optional
  **Read received Workdown** action.
- Acceptance: A Destination Site Admin can configure, replace, and remove the
  webhook on an eligible connection without a CLI. Reloading details shows
  status only. An unauthorized user or ineligible connection cannot read or
  change the configuration. Verify delivery separately in Jira Automation.

[loom]: https://www.loom.com/share/287c64721d82408abc2f348db5d24c88?t=302
[setup]: ../../docs/how-to/configure-a-destination-automation-webhook.md
