import type { RetainedDocument } from "../../exchange";

type Fixture = Pick<
  RetainedDocument,
  "document" | "updateSequenceNumber" | "publishedSequence"
>;

export function createDeletionProbe(deps: {
  runtime: () => { environment: string; cloudId: string } | undefined;
  target: () => string | undefined;
  read: (cloudId: string, document: string) => Promise<Fixture | undefined>;
  connector: (cloudId: string) => Promise<string | undefined>;
  claim: (document: string) => Promise<boolean>;
  remove: (request: {
    objectType: "atlassian:document";
    connectionId: string;
    externalIds: [string];
  }) => Promise<{ success: boolean }>;
}) {
  return async () => {
    try {
      const runtime = deps.runtime();
      const document = deps.target();
      const match = document?.match(
        /^ari:cloud:jira:([a-f0-9-]+):issue\/[1-9][0-9]*$/,
      );
      if (
        runtime?.environment !== "DEVELOPMENT" ||
        !document ||
        match?.[1] !== runtime.cloudId
      )
        return "inactive";
      const { cloudId } = runtime;
      const fixture = await deps.read(cloudId, document);
      if (
        fixture?.document !== document ||
        fixture.updateSequenceNumber !== 1 ||
        fixture.publishedSequence !== 1
      )
        return "fixture-not-ready";
      const connectionId = await deps.connector(cloudId);
      if (!connectionId) return "binding-unavailable";
      if (!(await deps.claim(document))) return "not-claimed";
      try {
        const result = await deps.remove({
          objectType: "atlassian:document",
          connectionId,
          externalIds: [document],
        });
        if (result.success === true) return "acknowledged";
      } catch {
        // A transport failure does not establish that TWG did not delete it.
      }
      return "unacknowledged";
    } catch {
      return "probe-error";
    }
  };
}
