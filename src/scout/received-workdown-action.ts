import { runReadAction } from "./command-action";

export const readReceivedWorkdown = (
  payload: unknown,
  context: Parameters<typeof runReadAction>[2],
) => runReadAction("document.get", payload, context);
