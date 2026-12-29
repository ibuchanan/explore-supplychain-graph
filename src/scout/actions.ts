import { createReadAction } from "./command-action";

export const readDocumentation = createReadAction("docs.read");
export const previewWorkdown = createReadAction("workdown.export");
export const checkExchangeStatus = createReadAction("exchange.status");
export const checkPublicationStatus = createReadAction("publication.status");
export const readReceivedWorkdown = createReadAction("document.get");
