import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerImageProviders } from "./providers.ts";
import { createGenerateImageTool } from "./tool.ts";

export default function (pi: ExtensionAPI) {
  registerImageProviders(pi, getAgentDir());
  pi.registerTool(createGenerateImageTool() as any);
}
