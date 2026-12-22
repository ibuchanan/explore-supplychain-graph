import { commandErrors } from "../errors/command-errors";

const possibleTransientReads = new Set<number>([
  commandErrors["field-unreadable"].code,
  commandErrors["eligibility-undetermined"].code,
  commandErrors["children-unreadable"].code,
]);

export function exportRemediation(
  code: number,
  transient: boolean,
  surface: "rpc" | "scout" = "rpc",
) {
  if (
    transient &&
    (possibleTransientReads.has(code) ||
      (surface === "scout" && code === -32602))
  )
    return {
      action: "retry_later",
      message: "Jira could not complete the read. Try again later.",
    };
  if (code === -32602)
    return {
      action: "correct_input",
      message:
        surface === "scout"
          ? "Provide a local Jira issue key, ID, or canonical issue URL."
          : "Pass a Jira issue key or ID as `issue` and a supported Workdown profile as `profile`.",
    };
  if (code === -32002)
    return {
      action: "review_profile",
      message:
        surface === "scout"
          ? "This preview did not match a supported Workdown profile. Choose another eligible local work item."
          : "The work item did not meet the requested profile's rules. Review the supported Workdown profiles before trying again.",
    };
  if (
    code === -32001 ||
    code === commandErrors["issue-ineligible"].code ||
    possibleTransientReads.has(code)
  )
    return {
      action: "check_reference_and_access",
      message: "Check the local Jira issue reference and your access to it.",
    };
  return undefined;
}
