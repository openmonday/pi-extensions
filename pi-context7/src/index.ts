import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { queryDocsTool } from "./lib/tools/query-docs";

function context7(pi: ExtensionAPI): void {
  pi.registerTool(queryDocsTool);
}

export default context7;
