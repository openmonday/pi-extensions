import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseLsappinfoBundle } from "./format.ts";

const sources = fileURLToPath(new URL("../toast/", import.meta.url));
const NAME = "pi-notify-toast";
let preparation: Promise<string> | undefined;
let ready: string | undefined;
let current: ChildProcess | undefined;

/** Bundle id of the frontmost macOS app, or undefined if it cannot be determined. */
export function frontmostBundleId(): Promise<string | undefined> {
  if (process.platform !== "darwin") return Promise.resolve(undefined);
  return new Promise((resolve) => {
    execFile("lsappinfo", ["info", "-only", "bundleID", "front"], { timeout: 1500 }, (err, out) => {
      if (!err && parseLsappinfoBundle(out)) return resolve(parseLsappinfoBundle(out));
      // `front` as an argument is not supported everywhere; resolve the ASN first.
      execFile("lsappinfo", ["front"], { timeout: 1500 }, (e1, asn) => {
        if (e1 || !asn.trim()) return resolve(undefined);
        execFile("lsappinfo", ["info", "-only", "bundleID", asn.trim()], { timeout: 1500 }, (e2, o2) => resolve(e2 ? undefined : parseLsappinfoBundle(o2)));
      });
    });
  });
}

/** Same approach as pi-trans: prebuilt toast/bin/<platform-arch>/, else `cargo build` once into `directory`, keyed by source hash. */
export function prepareToast(directory: string): Promise<string> {
  preparation ??= (async () => {
    if (process.platform !== "darwin") throw new Error("toast helper is macOS-only");
    const bundled = join(sources, "bin", `${process.platform}-${process.arch}`, NAME);
    try { await access(bundled); return bundled; } catch {}
    const hash = createHash("sha256");
    for (const f of ["Cargo.toml", "Cargo.lock", "src/main.rs", "toast.html"]) hash.update(await readFile(join(sources, f)));
    const target = join(directory, "toast", hash.digest("hex").slice(0, 16), "target");
    const binary = join(target, "release", NAME);
    try { await access(binary); return binary; } catch {}
    await mkdir(target, { recursive: true });
    await new Promise<void>((resolve, reject) => {
      const child = spawn("cargo", ["build", "--release", "--locked", "--manifest-path", join(sources, "Cargo.toml"), "--target-dir", target], { stdio: "ignore" });
      child.on("error", reject);
      child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`cargo exited ${code}`))));
    });
    await access(binary);
    return binary;
  })();
  preparation.then((b) => { ready = b; }, () => {});
  return preparation;
}

/** Run `onClick` once as soon as the toast helper prints `click`, without waiting for it to exit. */
export function onToastClick(stdout: NodeJS.ReadableStream | null | undefined, onClick: () => void): void {
  if (!stdout) return;
  let out = "";
  let fired = false;
  stdout.on("data", (d) => {
    if (fired) return;
    out += String(d);
    if (out.includes("click")) {
      fired = true;
      onClick();
    }
  });
}

/** Show the toast if the helper is ready; returns false so the caller can fall back. Replaces any visible toast. */
export function showToast(payload: { title: string; meta: string; body: string; timeout?: number }, activateBundle?: string): boolean {
  if (!ready) return false;
  current?.kill();
  const child = spawn(ready, [JSON.stringify(payload)], { stdio: ["ignore", activateBundle ? "pipe" : "ignore", "ignore"] });
  current = child;
  if (activateBundle) onToastClick(child.stdout, () => execFile("open", ["-b", activateBundle], () => {}));
  child.on("error", () => { ready = undefined; });
  child.on("exit", () => {
    if (current === child) current = undefined;
  });
  child.unref();
  return true;
}
