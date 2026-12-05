# Publish your first Workdown

<!-- cspell:words Workdown workdown Rovo webtrigger -->

Use one approved Jira Epic to learn the difference between retaining a Workdown,
publishing it to Teamwork Graph, and finding it in Rovo Search. You'll use
**development loopback**: the same Jira installation sends and receives the
artifact. You don't need a second site, a Peer Connection, or an Automation rule.

## 1. Prepare one development site and Epic

1. Follow [steps 1–3 of the README setup][install] to deploy and install in Forge
   development (or use an approved existing installation) and create the Workdown
   graph connection. A connected graph connector is ready to receive documents;
   connecting it does not publish an Epic.
2. Choose one eligible Epic with synthetic content approved for workspace-wide
   visibility. Pick a distinctive phrase in its description, such as `copper
   lantern validation corridor`, to look for later. If it has an eligible direct
   child, note a different phrase unique to that child's title. Record the
   actual Epic key and the phrases you found, not the example phrase unless
   it's in your fixture. Prefer an Epic that has not already been published
   so an older Search result cannot match your query.
3. Follow [deployed-test configuration][inputs] for that site's sync webtrigger,
   scoped Jira token, and `WORKDOWN_TEST_ISSUE`. Use an approved test identity
   that can read the Epic and administer its project. This particular test
   does not run the global-admin discovery or export checks. Keep credentials
   and the webtrigger URL in their approved providers.

**Before you proceed:** the next step writes retained app state and may publish
content to Teamwork Graph. Source Jira permissions don't carry over. Text in
allowed fields is shared as written; Workdown does not redact it. Proceed only
with approval for both writes and the destination workspace's audience. See the
[disclosure decision][disclosure].

## 2. Run an Exchange and check retention and Publication

From the repository root, run:

```sh
npm run test:deployed:publication
```

The test uses `exchange.start` to start or repeat a `development-loopback`
Exchange. It does not edit the Jira Epic. It reads `publication.status` for the
returned document and prints two sequence numbers in a `Publication acknowledgment`
line without printing document content or credentials:

- **`retainedSequence`** identifies the current version stored by the app. The
  test checks that it is at least the sequence returned by the Exchange.
- **`publishedSequence`** identifies the version whose ingestion Teamwork Graph
  acknowledged. For this test to pass, it must be non-null and match the current
  `retainedSequence`. The values themselves can vary across runs.

If the output shows retention but not a matching acknowledgment, you have a
retained Workdown, not evidence that the current version was published. Stop
here and [troubleshoot Publication][troubleshoot]. If the test fails before it
prints the sequences, don't infer retention or Publication from the failure.

## 3. Find the published document

Open Rovo Search for the same site and use an authorized account. Search for
the phrase from the Epic description and apply **Type: Document**. Identify the
Workdown for your Epic, not just the Jira issue or another matching document.
If you noted a child-title phrase, search for it and check that it finds the
same Workdown. The result links to the source Epic, not to a Workdown viewer.

You have completed the lesson when you can point to the retained sequence, the
matching Publication acknowledgment, and the actual Workdown Search result.
If the document hasn't appeared, record Search as **not yet observed** and
follow the [Search guide][search]. A matching acknowledgment does not tell you
when the result will appear. Neither this test nor the Search result proves
cross-site delivery or Automation.

For a repeatable content and usability review, use the
[single-site evaluation checklist][evaluation]. Agree on any cleanup before
removing test artifacts; don't disconnect the connector as a reset.

[install]: ../../README.md#set-up-a-development-installation
[inputs]: ../../DEVELOPMENT.md#configure-deployed-test-inputs
[disclosure]: ../../specs/adr/0002-workdown-disclosure-boundary.md
[troubleshoot]: ../../DEVELOPMENT.md#troubleshoot-retained-but-unpublished-documents
[search]: ../how-to/find-a-published-workdown-in-rovo-search.md
[evaluation]: ../how-to/evaluate-a-shared-workdown-artifact.md
