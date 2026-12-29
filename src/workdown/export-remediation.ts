import { commandErrors } from "../errors/command-errors";

const possibleTransientReads = new Set<number>([
  commandErrors["field-unreadable"].code,
  commandErrors["eligibility-undetermined"].code,
  commandErrors["children-unreadable"].code,
]);

export function exportRemediation(code: number, transient: boolean) {
  if (transient && possibleTransientReads.has(code))
    return {
      action: "retry_later",
      message: "Jira could not complete the read. Try again later.",
    };
  if (code === -32602)
    return {
      action: "correct_input",
      message: "Provide a local Jira issue key, ID, or canonical issue URL.",
    };
  if (code === commandErrors["profile-mismatch"].code)
    return {
      action: "review_profile",
      message:
        "The work item did not match a supported Workdown profile. Choose another eligible local work item.",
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
