import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { ExtensionAPI, ExtensionUIContext } from "@earendil-works/pi-coding-agent";

// Zed premultiplies OSC 11 by alpha, so transparent terminals always report black.
// Observe macOS without polling. The stdin pipe closes even if Pi exits abruptly.
const observer = String.raw`
ObjC.import("Foundation");
const report = () => {
    const style = $.NSUserDefaults.standardUserDefaults.stringForKey("AppleInterfaceStyle").js;
    const line = style === "Dark" ? "dark\n" : "light\n";
    $.NSFileHandle.fileHandleWithStandardOutput.writeData($(line).dataUsingEncoding($.NSUTF8StringEncoding));
};
const observer = $.NSDistributedNotificationCenter.defaultCenter.addObserverForNameObjectQueueUsingBlock(
    "AppleInterfaceThemeChangedNotification", $(), $(), report);
const input = $.NSFileHandle.fileHandleWithStandardInput;
let running = true;
const eof = $.NSNotificationCenter.defaultCenter.addObserverForNameObjectQueueUsingBlock(
    $.NSFileHandleDataAvailableNotification, input, $(), () => { running = false; });
input.waitForDataInBackgroundAndNotify;
report();
while (running) $.NSRunLoop.currentRunLoop.runModeBeforeDate($.NSDefaultRunLoopMode, $.NSDate.distantFuture);
void 0;
`;

export function watchSystemAppearance(pi: ExtensionAPI, ui: ExtensionUIContext): (() => void) | undefined {
	if (process.platform !== "darwin" || process.env.TERM_PROGRAM !== "zed") return;
	const setting = pi.getSettings?.().theme;
	const pair = setting?.split("/").map(name => name.trim());
	if (pair?.length !== 2 || !pair[0] || !pair[1]) return;
	const [light, dark] = pair;
	const child = spawn("/usr/bin/osascript", ["-l", "JavaScript", "-e", observer], {
		stdio: ["pipe", "pipe", "ignore"],
	});
	const lines = createInterface({ input: child.stdout });
	function stop() {
		lines.close();
		child.stdin.end();
	}
	child.once("error", stop);
	lines.on("line", appearance => {
		if (appearance !== "light" && appearance !== "dark") return;
		if (pi.getSettings().theme !== setting) return stop();
		const theme = ui.getTheme(appearance === "light" ? light : dark);
		// Passing a name instead would overwrite the user's automatic theme pair.
		if (theme) ui.setTheme(theme);
	});
	return stop;
}
