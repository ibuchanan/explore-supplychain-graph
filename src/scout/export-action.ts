import { runReadAction } from "./command-action";

export const previewWorkdown = (
  payload: unknown,
  context: Parameters<typeof runReadAction>[2],
) => runReadAction("workdown.export", payload, context);
