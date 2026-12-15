import { runReadAction } from "./command-action";

export const checkExchangeStatus = (
  payload: unknown,
  context: Parameters<typeof runReadAction>[2],
) => runReadAction("exchange.status", payload, context);
