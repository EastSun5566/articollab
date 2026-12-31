// Checks the TLA+ models in test/tla with TLC, which needs Java 11 or later. Each must hold as the
// code is, and break without what the code does to keep it: a model that cannot break shows nothing.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const models = join(root, "test/tla");
const TLC = {
  url: "https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar",
  sha256: "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88",
};
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** The path of TLC, downloaded the first time and checked every time. */
async function tools(): Promise<string> {
  const cache = join(root, "node_modules/.cache/tla"), path = join(cache, "tla2tools-1.7.4.jar");
  const cached = await readFile(path).catch(() => undefined);
  if (cached !== undefined && sha256(cached) === TLC.sha256) return path;
  const response = await fetch(TLC.url);
  assert.ok(response.ok, `Downloading TLC: ${response.status}`);
  const jar = new Uint8Array(await response.arrayBuffer());
  assert.equal(sha256(jar), TLC.sha256, "The downloaded TLC is not the expected one");
  await mkdir(cache, { recursive: true });
  // A download that stops halfway leaves no jar.
  await writeFile(`${path}.${process.pid}`, jar);
  await rename(`${path}.${process.pid}`, path);
  return path;
}

/** Runs TLC on a model with its constants changed, and returns its exit status and output. */
async function check(jar: string, model: string, constants: Readonly<Record<string, string>> = {}) {
  const directory = await mkdtemp(join(tmpdir(), "articollab-tla-"));
  try {
    let config = await readFile(join(models, `${model}.cfg`), "utf8");
    for (const [name, value] of Object.entries(constants)) {
      const changed = config.replace(new RegExp(`^( *${name} = ).*$`, "m"), `$1${value}`);
      assert.notEqual(changed, config, `${model}.cfg sets no other ${name}`);
      config = changed;
    }
    // TLC writes its states and traces next to the model.
    await writeFile(join(directory, `${model}.cfg`), config);
    await copyFile(join(models, `${model}.tla`), join(directory, `${model}.tla`));
    const { status, stdout, stderr, error } = spawnSync("java", ["-XX:+UseParallelGC", "-cp", jar, "tlc2.TLC", "-workers", "auto",
      model],
    { cwd: directory, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    if (error !== undefined) throw new Error("TLC needs Java 11 or later on the PATH", { cause: error });
    return { status, output: stdout + stderr };
  } finally { await rm(directory, { recursive: true, force: true }); }
}

const jar = await tools();

for (const model of ["Lease", "GroupCommit"]) {
  const result = await check(jar, model);
  assert.equal(result.status, 0, result.output);
  console.log(`${model} holds: ${/^\d+ states generated.*$/m.exec(result.output)?.[0]}`);
}

// Check the named failure too, so an unrelated violation cannot pass a negative test.
for (const guard of ["Locks", "CheckOwner"]) {
  const result = await check(jar, "Lease", { [guard]: "FALSE" });
  assert.equal(result.status, 13, result.output); // TLC action property violation.
  assert.match(result.output, /Action property OnlyHolderWrites is violated/, result.output);
  console.log(`Lease without ${guard} violates OnlyHolderWrites, as expected.`);
}
const retry = await check(jar, "GroupCommit", { CheckGroupStart: "FALSE" });
assert.equal(retry.status, 12, retry.output); // TLC invariant violation.
assert.match(retry.output, /Invariant SuccessSaved is violated/, retry.output);
console.log("A retry compared with the previous request violates SuccessSaved, as expected.");
