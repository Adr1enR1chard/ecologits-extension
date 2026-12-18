import type { ProviderCapture } from "../../capture/types";
import { claudeCompletionEndpoint } from "./completion";
import { claudeTimelineEndpoint } from "./timeline";

export const claudeCapture: ProviderCapture = {
    endpoints: [claudeTimelineEndpoint, claudeCompletionEndpoint],
};

export default claudeCapture;
