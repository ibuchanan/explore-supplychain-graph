import { readWorkdown } from "../workdown/workdown-validation";
import type { Commands } from "./generated/contract";
import { resolverError } from "./native";

/**
 * Present a validated `document.get` result for the Received Workdown viewer.
 * The frontend's `ReceivedBug` type mirrors this shape.
 */
export function presentReceivedBug(
  retained: Commands["document.get"]["result"],
) {
  try {
    const parsed = readWorkdown(retained.workdown);
    if (parsed?.metadata.work_type !== "Bug") return resolverError.forbidden;
    const { title, resource, key, work_status, priority, updated_at } =
      parsed.metadata;
    const source = new URL(resource);
    const heading = "\n## Description\n\n";
    return {
      result: {
        state: "ready",
        ...retained,
        title,
        sourceUrl:
          source.protocol === "https:" && !source.username && !source.password
            ? source.href
            : undefined,
        key,
        status: work_status?.name,
        priority,
        updatedAt: updated_at,
        description: parsed.body
          .slice(parsed.body.indexOf(heading) + heading.length)
          .trim(),
      },
    };
  } catch {
    return resolverError.internal;
  }
}
