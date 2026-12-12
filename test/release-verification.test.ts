import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { it } from "node:test";
import { runInNewContext } from "node:vm";

const workflow = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
const match = workflow.match(/- name: Publish and verify in dependency order[\s\S]*?<<'NODE'\n([\s\S]*?)\n          NODE/);
assert.ok(match);
// Execute the actual workflow block with only its I/O and clock replaced.
const source = match[1]!.replace(/^ {10}/gm, "").replace(/^import .*;\n/gm, "");
const version = "0.1.0-beta.1";
const tarball = "fixture tarball";
const integrity = "sha512-" + createHash("sha512").update(tarball).digest("base64");
const ready = { version, "dist-tags": { beta: version }, dist: { integrity } };
const stale = JSON.stringify({ ...ready, "dist-tags": { beta: "0.1.0-beta.0" } });
const missing = Object.assign(new Error("not available"), {
  stdout: JSON.stringify({ error: { code: "E404" } }),
});
const registry = "--registry=https://registry.npmjs.org/";

function fixture(responses: readonly (string | Error)[], packageOrder = "core", publishedThrough?: string) {
  const reads: string[] = [];
  const operations: string[] = [];
  const reports: string[] = [];
  let waits = 0;

  async function run() {
    try {
      const execution: unknown = runInNewContext(`(async () => {\n${source}\n})()`, {
        assert,
        process: { env: {
          NPM_DIST_TAG: "beta", RELEASE_DIRECTORY: "/release", RELEASE_PACKAGES: packageOrder,
          GITHUB_EVENT_NAME: publishedThrough === undefined ? "push" : "workflow_dispatch",
          PUBLISHED_THROUGH: publishedThrough,
        } },
        console: { log() {}, error(message: string) { reports.push(message); } },
        join,
        createHash,
        readdirSync() { return ["package.tgz"]; },
        readFileSync(path: string, encoding?: string) {
          if (encoding === undefined) return tarball;
          const name = path.split("/")[1];
          return JSON.stringify({ name: "@articollab/" + name, version });
        },
        execFileSync(command: string, args: string[], options: Record<string, unknown>) {
          assert.equal(command, "npm");
          if (args[0] === "publish") {
            const pkg = args[1]?.split("/")[2];
            const preview = args[2] === "--dry-run";
            assert.ok(pkg !== undefined && packageOrder.split(" ").includes(pkg));
            assert.equal(JSON.stringify(args), JSON.stringify([
              "publish", "/release/" + pkg + "/package.tgz", ...(preview ? ["--dry-run"] : []),
              "--ignore-scripts", "--tag", "beta", "--access", "public", registry,
            ]));
            operations.push((preview ? "preview " : "publish ") + pkg);
            return undefined;
          }
          const release = args[1];
          assert.ok(release !== undefined && release.startsWith("@articollab/") && release.endsWith("@" + version));
          assert.equal(JSON.stringify(args), JSON.stringify([
            "view", release, "--json", "--prefer-online", registry,
          ]));
          assert.equal(options.timeout, 15_000);
          const response = responses[reads.length];
          const pkg = release.split("/")[1]!.split("@")[0]!;
          reads.push(pkg);
          operations.push("read " + pkg);
          assert.notEqual(response, undefined, "Unexpected extra registry read");
          if (response instanceof Error) throw response;
          return response;
        },
        setTimeout(resolve: () => void, milliseconds: number) {
          assert.equal(milliseconds, 30_000);
          waits++;
          resolve();
        },
      });
      await Promise.resolve(execution);
    } finally {
      assert.equal(reads.length, responses.length);
    }
  }
  return { run, operations, reports, waits: () => waits };
}

it("bounds registry reads without retrying publication or hiding errors", async () => {
  const denied = Object.assign(new Error("unauthorized"), {
    stdout: JSON.stringify({ error: { code: "E401" } }),
  });
  for (const [responses, waits] of [
    [[JSON.stringify(ready)], 0],
    [[missing, stale, JSON.stringify([ready])], 2],
    [[...Array.from({ length: 24 }, () => missing), ...Array.from({ length: 6 }, () => stale), JSON.stringify(ready)], 30],
  ] as const) {
    const attempt = fixture(responses);
    await attempt.run();
    assert.equal(attempt.waits(), waits);
    assert.deepEqual(attempt.operations.slice(0, 2), ["preview core", "publish core"]);
    assert.ok(attempt.operations.slice(2).every((operation) => operation === "read core"));
  }
  for (const response of [missing, stale]) {
    const attempt = fixture(Array.from({ length: 31 }, () => response));
    await assert.rejects(attempt.run(), /Registry verification timed out/);
    assert.equal(attempt.waits(), 30);
    assert.deepEqual(attempt.operations.filter((operation) => operation.startsWith("publish")), ["publish core"]);
  }
  const interrupted = fixture([JSON.stringify(ready), denied], "core sync react");
  await assert.rejects(interrupted.run(), (error: unknown) => error === denied);
  assert.deepEqual(interrupted.operations, [
    "preview core", "preview sync", "preview react", "publish core", "read core", "publish sync", "read sync",
  ]);
  assert.match(interrupted.reports[0] ?? "", /Verified before failure: @articollab\/core/);
  assert.match(interrupted.reports[1] ?? "", /Check the registry for @articollab\/sync/);
  for (const response of [
    JSON.stringify({ ...ready, dist: { integrity: "different" } }),
    JSON.stringify({ ...ready, version: "old" }),
    "not JSON", "null", new Error("request timed out"),
  ]) {
    const attempt = fixture([response]);
    await assert.rejects(attempt.run());
    assert.equal(attempt.waits(), 0);
    assert.deepEqual(attempt.operations, ["preview core", "publish core", "read core"]);
  }

  const publishJob = workflow.match(/^  publish:\n[\s\S]*?timeout-minutes: (\d+)/m);
  assert.ok(publishJob);
  // Leave time for build and pack after six packages use all 31 reads and 30 waits.
  assert.ok(Number(publishJob[1]) * 60 > 6 * (31 * 15 + 30 * 30));
});

it("resumes only after checking the attempted prefix and the entire unpublished suffix", async () => {
  const resumed = fixture([JSON.stringify([ready]), missing, missing, JSON.stringify(ready), JSON.stringify(ready)], "core sync react", "core");
  await resumed.run();
  assert.deepEqual(resumed.operations, [
    "read core", "read sync", "read react", "preview sync", "preview react", "publish sync", "read sync", "publish react", "read react",
  ]);

  const complete = fixture([JSON.stringify(ready), JSON.stringify(ready)], "core sync", "sync");
  await complete.run();
  assert.deepEqual(complete.operations, ["read core", "read sync"]);

  const beforeUploads = fixture([missing, missing, JSON.stringify(ready), JSON.stringify(ready)], "core sync", "none");
  await beforeUploads.run();
  assert.deepEqual(beforeUploads.operations, [
    "read core", "read sync", "preview core", "preview sync", "publish core", "read core", "publish sync", "read sync",
  ]);

  for (const [responses, through, reason] of [
    [[missing], "core", /must be verified/],
    [[stale], "core", /must be verified/],
    [[JSON.stringify({ ...ready, dist: { integrity: "different" } })], "core", /different/],
    [[JSON.stringify(ready), missing, JSON.stringify(ready)], "core", /already exists/],
    [[JSON.stringify(ready)], "none", /already exists/],
    [[], "", /Unknown last attempted package/],
  ] as const) {
    const rejected = fixture(responses, "core sync react", through);
    await assert.rejects(rejected.run(), reason);
    assert.ok(rejected.operations.every((operation) => operation.startsWith("read ")));
  }
});
