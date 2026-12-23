#!/usr/bin/env node
/**
 * Publish all non-private workspace packages under @openmonday/pi-* to npm.
 * Skips packages whose current version is already published on the registry.
 *
 * Usage:
 *   node scripts/publish-npm.mjs            # publish all new versions
 *   node scripts/publish-npm.mjs --dry-run  # preview without publishing
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const rootDir = resolve(import.meta.dirname, "..");
const dryRun = process.argv.includes("--dry-run");
const rootPkg = JSON.parse(readFileSync(join(rootDir, "package.json"), "utf8"));
const workspaces = rootPkg.workspaces ?? [];

let published = 0;
let skipped = 0;
let failed = 0;

for (const ws of workspaces) {
  const wsDir = join(rootDir, ws);
  const pkg = JSON.parse(readFileSync(join(wsDir, "package.json"), "utf8"));
  if (pkg.private) {
    console.log(`skip  ${pkg.name} (private)`);
    skipped++;
    continue;
  }

  const spec = `${pkg.name}@${pkg.version}`;
  let alreadyPublished = false;
  try {
    execFileSync("npm", ["view", spec, "version"], {
      cwd: wsDir,
      stdio: "pipe",
    });
    alreadyPublished = true;
  } catch {
    alreadyPublished = false;
  }

  if (alreadyPublished) {
    console.log(`skip  ${spec} (already published)`);
    skipped++;
    continue;
  }

  const args = ["publish", "--access", "public"];
  if (dryRun) args.push("--dry-run");

  console.log(`${dryRun ? "check" : "pub  "} ${spec}`);
  try {
    execFileSync("npm", args, { cwd: wsDir, stdio: "inherit" });
    published++;
  } catch (err) {
    console.error(`fail  ${spec}: ${err.message}`);
    failed++;
  }
}

console.log(`\nSummary: ${published} ${dryRun ? "checked" : "published"}, ${skipped} skipped, ${failed} failed.`);
if (failed > 0) process.exit(1);
