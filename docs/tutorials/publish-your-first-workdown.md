# Publish your first Workdown

<!-- cspell:words Supplychain Workdown workdown Rovo -->

In this tutorial, publish one approved Jira Epic to Teamwork Graph, then look
for its Workdown in Rovo Search. This uses **development loopback**: the same
Jira site sends and receives the document. It does not test cross-site delivery
or Automation.

## Before you start

- Set up an approved Forge development installation and create its Workdown
  connection. Follow [steps 1–3 of the README setup][install].
- Choose an [eligible Epic][epic-profile] whose content is approved for
  visibility to everyone in the destination workspace. Source Jira permissions
  are not copied to the Workdown. Do not use restricted or sensitive content.
- Note the Epic key and a distinctive phrase from its description. Use a phrase
  unique to this Epic so you can identify its document in Search.
- Configure the deployed-test inputs for the same site, including
  `WORKDOWN_TEST_ISSUE`. The deployed-test account needs access to the Epic and
  project-admin permission to start its Exchange. See
  [deployed-test configuration][inputs].

> **This test writes data.** The next step retains the Workdown and may publish
> the Epic content to Teamwork Graph. Continue only if you are authorized to
> publish this content to the destination workspace.

## 1. Publish the Epic

From the repository root, run:

```sh
npm run test:deployed:publication
```

The test starts or repeats an Exchange for `WORKDOWN_TEST_ISSUE`. It does not
edit the Jira Epic. On success, the output includes a `Publication
acknowledgment` with two sequence numbers:

- **`retainedSequence`** — the current version stored by the app.
- **`publishedSequence`** — the version Teamwork Graph acknowledged.

[Publication and Automation][evidence] lists what each of these proves.

The test passes only when `publishedSequence` is non-null and matches
`retainedSequence`. That confirms app-recorded ingestion acknowledgment; it does
not confirm Search visibility. If the test fails, follow the
[Publication troubleshooting steps][troubleshoot] rather than treating a
partial result as a successful publish.

## 2. Find the Workdown

Open Rovo Search on the same site. Search for the phrase you noted from the Epic
description and apply **Type: Document**. Confirm that the result is the
Workdown for your Epic, not just the Jira issue or another matching document.
The Workdown result links to the source Epic; there is no separate Workdown
viewer.

A Search result may not appear immediately after Publication is acknowledged.
If you do not find it, record Search as **not yet observed** and follow the
[Search guide][search].

## Done

You have completed the tutorial when you have:

1. A passing Publication test with matching retained and published sequences.
2. The Workdown result for your Epic in Rovo Search.

For broader content and usability checks, use the
[single-site evaluation checklist][evaluation]. Cleanup should be agreed with
the site owner; disconnecting the connector deletes data ingested through it.

## Learn more

- To understand why the app shares curated snapshots instead of synchronizing
  projects, read [how Supplychain Graph supports cross-site traceability][why].
- To read the document you found, see the [Workdown format][format] and the
  [Epic profile][epic-profile] for which Jira fields it includes.
- To see what happens when the Epic changes, see
  [refresh after Jira changes][refresh].
- To share between two sites instead of loopback, follow
  [Set up a Workdown connection][connection], then try the
  [shared Bug tutorial][bug-tutorial].

[install]: ../../README.md#set-up-a-development-installation
[inputs]: ../../DEVELOPMENT.md#configure-deployed-test-inputs
[troubleshoot]: ../../DEVELOPMENT.md#troubleshoot-retained-but-unpublished-documents
[search]: ../how-to/find-a-published-workdown-in-rovo-search.md
[evaluation]: ../how-to/evaluate-a-shared-workdown-artifact.md
[epic-profile]: ../reference/workdown-profiles.md#epic-profile-jira-epic
[evidence]: ../reference/publication-and-automation.md
[why]: ../explanation/why-supplychain-graph-shares-work-packages.md
[format]: ../reference/workdown-format.md
[refresh]: ../reference/exchange-lifecycle.md#refresh-after-jira-changes
[connection]: ../how-to/set-up-a-workdown-connection.md
[bug-tutorial]: collaborate-on-a-shared-bug.md
