import api, { getAppContext, route } from "@forge/api";
import type { Binding } from "../../exchange/retained-state";
import { uuid } from "../../peer-connection/peer-wire";

export async function receivedWorkdownUrl(binding: Binding, document: string) {
  const runtime = getAppContext();
  const { appId } = runtime.appAri;
  const { environmentId } = runtime.environmentAri;
  if (
    !uuid.test(appId) ||
    !uuid.test(environmentId) ||
    !runtime.installation?.contexts.some(
      ({ cloudId }) => cloudId === binding.cloudId,
    )
  )
    throw new Error("Viewer installation unavailable");

  const response = await api
    .asApp()
    .requestJira(route`/rest/api/3/serverInfo`, {
      signal: AbortSignal.timeout(4000),
    });
  if (!response.ok) throw response;
  const { baseUrl } = await response.json();
  if (typeof baseUrl !== "string") throw new Error("Viewer site unavailable");
  const origin = new URL(baseUrl);
  if (origin.protocol !== "https:" || origin.username || origin.password)
    throw new Error("Viewer site unavailable");

  const url = new URL(`/jira/apps/${appId}/${environmentId}`, origin.origin);
  url.searchParams.set("connection", binding.connection);
  url.searchParams.set("document", document);
  return url.href;
}
