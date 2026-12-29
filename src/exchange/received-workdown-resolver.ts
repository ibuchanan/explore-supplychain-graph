import type { Commands } from "../rpc/generated/contract";
import { readWorkdown } from "../workdown/workdown-validation";

export function presentReceivedBug(result: unknown) {
  const retained = result as Commands["document.get"]["result"];
  try {
    const parsed = readWorkdown(retained.workdown);
    if (parsed?.metadata.work_type !== "Bug")
      return { error: { code: -32001, message: "Forbidden" } };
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
    return { error: { code: -32603, message: "Internal error" } };
  }
}
