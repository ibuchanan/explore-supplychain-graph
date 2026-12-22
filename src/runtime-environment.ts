import { getAppContext } from "@forge/api";

/** The Forge environment, or "UNKNOWN" when the runtime context is unreadable. */
export function environmentType(): string {
  try {
    return getAppContext().environmentType;
  } catch {
    return "UNKNOWN";
  }
}

/** Closed whenever the environment cannot be read. */
export const isDevelopment = () => environmentType() === "DEVELOPMENT";
