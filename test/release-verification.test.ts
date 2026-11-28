import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { it } from "node:test";
import { runInNewContext } from "node:vm";

it("bounds registry reads without retrying publication or hiding errors", async () => {
  const workflow = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
  const match = workflow.match(/- name: Publish and verify in dependency order[\s\S]*?<<'NODE'\n([\s\S]*?)\n          NODE/);
  assert.ok(match);
  // Execute the actual workflow block with only its I/O and clock replaced.
  const source = match[1]!.replace(/^ {10}/gm, "").replace(/^import .*;\n/gm, "");
  const version = "0.1.0-beta.1";
  const tarball = "fixture tarball";
  const integrity = "sha512-" + createHash("sha512").update(tarball).digest("base64");
  const ready = { version, "dist-tags": { beta: version }, dist: { integrity } };
  const missing = Object.assign(new Error("not available"), {
    stdout: JSON.stringify({ error: { code: "E404" } }),
  });

  async function run(responses: readonly (string | Error)[], queryCount: number, waitCount: number, packageOrder = "core") {
    let queries = 0;
    let waits = 0;
    const published: string[] = [];
    const reports: string[] = [];
    try {
      const execution: unknown = runInNewContext(`(async () => {\n${source}\n})()`, {
        assert,
        process: { env: { NPM_DIST_TAG: "beta", RELEASE_DIRECTORY: "/release", RELEASE_PACKAGES: packageOrder } },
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
            const next = packageOrder.split(" ")[published.length];
            assert.equal(JSON.stringify(args), JSON.stringify([
              "publish", "/release/" + next + "/package.tgz", "--ignore-scripts", "--tag", "beta", "--access", "public",
              "--registry=https://registry.npmjs.org/",
            ]));
            published.push(next!);
            return undefined;
          }
          assert.equal(JSON.stringify(args), JSON.stringify([
            "view", `@articollab/${published.at(-1)}@${version}`, "--json", "--prefer-online", "--registry=https://registry.npmjs.org/",
          ]));
          assert.equal(options.timeout, 15_000);
          const response = responses[queries++];
          assert.notEqual(response, undefined, "Unexpected extra registry read");
          if (response instanceof Error) throw response;
          return response;
        },
        setTimeout(resolve: () => void, milliseconds: number) {
          assert.equal(milliseconds, 15_000);
          waits++;
          resolve();
        },
      });
      await Promise.resolve(execution);
    } catch (error) {
      if (packageOrder.startsWith("core sync ")) {
        assert.deepEqual(published, ["core", "sync"]);
        assert.match(reports[0] ?? "", /Verified before failure: @articollab\/core/);
        assert.match(reports[1] ?? "", /Check the registry for @articollab\/sync/);
      } else {
        assert.deepEqual(published, ["core"], "publication is not retried");
      }
      throw error;
    } finally {
      assert.equal(queries, queryCount);
      assert.equal(waits, waitCount);
    }
  }

  await run([JSON.stringify(ready)], 1, 0);
  await run([missing, JSON.stringify({ ...ready, "dist-tags": { beta: "0.1.0-beta.0" } }), JSON.stringify(ready)], 3, 2);
  // Processing can exceed the old 12-read window, then expose a stale dist-tag first.
  await run([...Array.from({ length: 12 }, () => missing),
    ...Array.from({ length: 8 }, () => JSON.stringify({ ...ready, "dist-tags": { beta: "old" } })),
    JSON.stringify(ready)], 21, 20);
  await run([...Array.from({ length: 23 }, () => missing), JSON.stringify(ready)], 24, 23);
  await assert.rejects(run(Array.from({ length: 24 }, () => missing), 24, 23), /Registry verification timed out/);
  await assert.rejects(run(Array.from({ length: 24 }, () => JSON.stringify({ ...ready, "dist-tags": { beta: "old" } })), 24, 23), /Registry verification timed out/);
  const denied = Object.assign(new Error("unauthorized"), {
    stdout: JSON.stringify({ error: { code: "E401" } }),
  });
  await assert.rejects(run([denied], 1, 0), (error: unknown) => error === denied);
  await assert.rejects(run([JSON.stringify(ready), denied], 2, 0, "core sync react prosemirror tiptap"),
    (error: unknown) => error === denied);
  await assert.rejects(run([JSON.stringify({ ...ready, dist: { integrity: "different" } })], 1, 0));
  await assert.rejects(run([JSON.stringify({ ...ready, version: "old" })], 1, 0));
  await assert.rejects(run(["not JSON"], 1, 0));
  await assert.rejects(run(["null"], 1, 0));
  const timedOut = new Error("request timed out");
  await assert.rejects(run([timedOut], 1, 0), (error: unknown) => error === timedOut);
  const publishJob = workflow.match(/^  publish:\n[\s\S]*?timeout-minutes: (\d+)/m);
  assert.ok(publishJob);
  // Allow five packages to use all 24 reads and 23 waits, with time left for build and pack.
  assert.ok(Number(publishJob[1]) * 60 > 5 * (24 + 23) * 15);
});
