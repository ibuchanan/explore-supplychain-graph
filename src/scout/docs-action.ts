import { runReadAction } from "./command-action";

export const readDocumentation = (
  payload: unknown,
  context: Parameters<typeof runReadAction>[2],
) => runReadAction("docs.read", payload, context);
