import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerTokenFluxImageProviders } from "./providers.ts";
import { createGenerateImageTool } from "./tool.ts";

export default function (pi: ExtensionAPI) {
  registerTokenFluxImageProviders(pi, getAgentDir());
  pi.registerTool(createGenerateImageTool() as any);
}
