import { createDeployedRpc } from "../test/deployed-harness.ts";

export async function exportWorkdown(
  issue = "MOBL-4",
  env = process.env,
  request = fetch,
) {
  const response = await createDeployedRpc(env, request)("workdown.export", {
    profile: "jira-epic",
    issue,
  });
  if (response.status !== 200)
    throw new Error(`Export failed with HTTP status ${response.status}`);
  if (typeof response.result !== "string" || response.result.length === 0)
    throw new Error("Export returned an invalid Workdown document");
  return response.result;
}

if (import.meta.main) {
  try {
    process.stdout.write(await exportWorkdown(process.argv[2]));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
