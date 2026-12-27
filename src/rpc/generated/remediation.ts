// Generated from openrpc.json; do not edit.
export const remediationActions = {
  "workdown.export": [
    "correct_input",
    "review_profile",
    "check_reference_and_access",
    "retry_later"
  ]
} as const;
export const remediationDescriptions = {
  "workdown.export": {
    "correct_input": "Invalid params (-32602): supply a Jira issue key or ID and a supported profile.",
    "review_profile": "Profile mismatch (-32002): review the supported profile rules; the error does not identify a specific mismatch cause.",
    "check_reference_and_access": "Forbidden, issue ineligible, or unreadable or indeterminate export (-32001, -32004 through -32007): check the local Jira reference and access. This action does not indicate whether an issue exists.",
    "retry_later": "Unreadable field, indeterminate eligibility, or unreadable children (-32004, -32006, -32007) with an observed transient Jira read failure: try the read-only export again later. Never infer this action solely from the code."
  }
} as const;
