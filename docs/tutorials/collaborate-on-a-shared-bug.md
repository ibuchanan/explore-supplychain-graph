# Collaborate on a shared Bug across two Jira sites

<!-- cspell:words Supplychain Rovo Workdown Xray -->

In this tutorial, you will report a sample Bug on one Jira site, inspect it
on another, and rehearse the handoff back for retest and closure. Call the
reporting site **Green** (the Source) and the site investigating the defect
**Blue** (the Destination). The example follows [the Loom walkthrough][loom]:
Green finds that the pudding sauce is too weak, and Blue investigates.

Workdown shares a read-only copy of Green's Bug. You will use that copy to
triage on Blue, then use an agreed return handoff to ask Green to retest. You
will not synchronize Jira issues or share a test package.

## Before you start

- Use two approved test sites running the app version with the **Received
  Workdown** viewer and webhook settings. Use a dedicated, company-managed
  Jira test project on Green and synthetic content. You need someone who can
  create and update Bugs on Green and someone who can use Jira on Blue.
- Ask a Site Admin on each site to [set up a Peer Connection][connection] from
  Green to Blue. In **Workdown admin → Connectors**, the connection should be
  **Send** on Green and **Receive** on Blue. Follow the setup guide to confirm
  readiness and the Destination's Workdown connector. [Peer Connections][peer]
  explains each status.
- Agree on where Blue will record triage and how Blue will return a retest
  request. For this exercise, use a local Jira Task on Blue and an approved
  channel for messages between the teams. If you also want Automation to
  create the Task, complete the optional setup below **before** sharing.

> **Check what will be shared.** Saving a route shares all [eligible
> Bugs][bug-profile] in the Green project, including existing Bugs, with the
> Blue workspace. Source Jira permissions are not copied and descriptions are
> not redacted. Do not enable the route on a project whose existing Bug content
> is not approved.

### Optional: Set up a Blue Automation rule

Ask a Blue Site Admin to follow the [Automation webhook guide][automation].
On Blue, create a Jira Automation rule with an **Incoming webhook** trigger.
In **Workdown admin → Connectors**, use **View details** on the active
**Receive** row. Under **Automation webhook**, enter the **Webhook URL** and
**Webhook secret** from the Blue rule and select **Save webhook**.
**Configured** means the settings were saved, not that the rule ran.

For this exercise, the Blue rule can create a local triage Task. If the rule
needs Bug content, add **Read received Workdown** and use the incoming
connection and document values from the trigger as shown in the guide.
Agree on duplicate and stale notification handling before enabling the rule.
If you skip Automation, create the Task manually in step 3.

## 1. Green: turn on sharing and report the Bug

1. As a Green Project Admin, open **Project settings → Workdown Bug sharing**.
   In **Connector**, select the ready outgoing connection for Blue and select
   **Save**. **Bug sharing settings saved.** confirms the route, not delivery.
2. In the Green project, create a Jira **Bug** titled **Pudding sauce is too
   weak**. In the description, add a distinctive test phrase and write the
   observed and expected results, for example: “The sample sauce does not
   have enough brandy. Expected: the approved example has a stronger flavor.”
   Note the Green Bug key. You do not need an Epic or a test link to share it.
3. Save the Bug in Jira. There is no separate per-Bug send button. If the Bug
   is eligible, Workdown queues it for sharing on the saved route. Use an
   unrestricted Bug in the test project; Bugs with issue-level security are
   not eligible. The [Bug profile][bug-profile] lists the fields Blue receives.

## 2. Blue: find and inspect the received copy

1. On Blue, open **Rovo Search**, search for the distinctive phrase, and filter
   to **Type: Document**. Open the Workdown result, not a Jira issue result.
2. In **Received Workdown**, check the title, description, and source key
   against the Green Bug. The displayed status and priority belong to Green;
   the viewer is not an editable Blue issue. You do not need access to Green
   to read the received copy. **Open issue on Source site** is a separate link
   to Green that may require Green permissions.
3. Expand **Automation details** if you need to identify the exact copy and
   version. Note **Connection ID**, **Document ARI**, and **Latest retained
   sequence** in your approved rehearsal notes. The retained version may be
   newer than the Search result or the webhook notification; see
   [what each piece of evidence proves][evidence].

If the result does not appear yet, follow the [viewer guide][viewer] to check
publication separately from search indexing. If a link opens Green instead
of the Blue viewer, check whether you opened an older result. Live Search
navigation is a [pilot check][pilot], not a guaranteed outcome of saving the
route or configuring the webhook.

## 3. Blue: triage and hand back a retest request

1. Open the Blue triage Task, or create one in Jira if you skipped Automation.
   If you enabled the rule, check the **Jira Automation audit log** and look
   for the actual Task. A configured webhook or a successful notification is
   not proof that the Task exists.
2. Record the Green Bug reference and the team's triage decision on the Blue
   Task. For the rehearsal, classify the issue as an implementation problem,
   a test expectation problem, or an execution setup problem. Keep the two
   Jira workflows separate; editing the Blue Task does not update Green.
3. Once a sample correction is ready, use the agreed return channel to send
   Green a retest request with the Bug reference, what changed, and what to
   retest. Label it **Ready for retest**, not **Verified**. The Green-to-Blue
   Peer Connection does not carry this message back. A separate connection
   can share a separate eligible document, not write back to the original Bug.

## 4. Green: retest and close; Blue: record the outcome

1. Open the original Bug on Green and rehearse recording a retest result in
   Jira. If the retest passes, move the Bug to the appropriate closed status
   in your workflow. If it fails, leave it open and send the findings back.
   A correction update alone is not a passing retest or acceptance.
2. Send Blue the outcome through the agreed channel. On Blue, record it on
   the local Task and add the approved reference to the closed Bug or the
   relevant test record. If the pilot uses an Xray reference, check that the
   intended person can open it with their own permissions. This is a separate
   link, not an Xray package transfer or automatic end-to-end traceability.

## Done

You have completed the rehearsal when Blue can identify and triage the
received Bug, Green gets an actionable retest request and records the result,
and Blue can trace its follow-up to that outcome. Record the separate UI
checkpoints you actually observed. If you enabled Automation, also record the
rule run and its actual effect, without recording webhook credentials.

For the limits of shared fields and return handoffs, see the
[traceability explanation][traceability]. Use the [two-site pilot checklist][pilot]
to evaluate the live installation before using real Bug data. Turning off
Bug sharing does not recall Workdown already delivered; agree on cleanup with
the site owners.

## Learn more

- [How Supplychain Graph supports cross-site Bug traceability][traceability]
  explains why Blue gets a read-only copy and what does not travel back.
- [Exchange lifecycle][bug-sharing] describes the Bug sharing route, refresh
  after Bug updates, and what [withdrawal][withdrawal] can and cannot remove.
- [Publication and Automation][automation-ref] documents the webhook payload,
  the **Read received Workdown** smart values, and the viewer.
- [Roles and surfaces][roles] shows who can use each screen on each site.
- To ask questions from Jira, [get started with SCG Scout][scout].

[loom]: https://www.loom.com/share/287c64721d82408abc2f348db5d24c88?t=218
[connection]: ../how-to/set-up-a-workdown-connection.md
[automation]: ../how-to/configure-a-destination-automation-webhook.md
[viewer]: ../how-to/inspect-a-received-bug-workdown.md
[pilot]: ../how-to/evaluate-a-two-site-workdown-pilot.md#verify-the-received-bug-viewer
[traceability]: ../explanation/why-supplychain-graph-shares-work-packages.md
[peer]: ../reference/peer-connections.md#status-in-workdown-admin
[bug-profile]: ../reference/workdown-profiles.md#bug-profile-jira-bug
[evidence]: ../reference/publication-and-automation.md
[bug-sharing]: ../reference/exchange-lifecycle.md#start-sharing
[withdrawal]: ../reference/exchange-lifecycle.md#withdrawal
[automation-ref]: ../reference/publication-and-automation.md#automation-webhook-notification
[roles]: ../reference/roles-and-surfaces.md
[scout]: ../how-to/get-started-with-scg-scout.md
