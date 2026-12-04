import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { context7DocsTool } from "./lib/tools/use-context7";

function context7(pi: ExtensionAPI): void {
  pi.registerTool(context7DocsTool);
}

export default context7;
