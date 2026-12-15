import { runReadAction } from "./command-action";

export const checkPublicationStatus = (
  payload: unknown,
  context: Parameters<typeof runReadAction>[2],
) => runReadAction("publication.status", payload, context);
