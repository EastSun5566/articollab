// Pin every starter's Articollab dependencies to the same release, even on a fresh
// install without the starter's lockfile.
//
//   node scripts/update-templates.ts <version>
//
// Use a published version. The workflow reads one changed starter path per output line.

import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const STABLE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

/** Return the updated manifest, or `undefined` if all Articollab dependencies already match. */
export function templateManifest(text: string, version: string): string | undefined {
  if (!STABLE_VERSION.test(version)) throw new RangeError(`Expected a stable version such as 1.2.3: ${version}`);
  const manifest = JSON.parse(text) as Record<string, unknown>; // oxlint-disable-line typescript/no-unsafe-type-assertion -- package.json is a JSON object; fields are checked before use.
  let changed = false;
  for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
    const dependencies = manifest[field];
    if (typeof dependencies !== "object" || dependencies === null) continue;
    for (const [name, current] of Object.entries(dependencies)) {
      if (!name.startsWith("@articollab/") || current === version) continue;
      Reflect.set(dependencies, name, version);
      changed = true;
    }
  }
  return changed ? `${JSON.stringify(manifest, null, 2)}\n` : undefined;
}

function main(version: string | undefined): void {
  if (version === undefined) throw new Error("Usage: node scripts/update-templates.ts <version>");
  const templates = resolve(fileURLToPath(import.meta.url), "../../templates");
  for (const entry of readdirSync(templates, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const directory = join(templates, entry.name), path = join(directory, "package.json");
    const next = templateManifest(readFileSync(path, "utf8"), version);
    if (next === undefined) continue;
    writeFileSync(path, next);
    // Keep unrelated versions in the lockfile.
    execFileSync("npm", ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"],
      { cwd: directory, stdio: ["ignore", "ignore", "inherit"] });
    console.log(`templates/${entry.name}`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main(process.argv[2]);
