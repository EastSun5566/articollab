import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { report } from "../scripts/api-diff.ts";

test("API report follows public re-exports and ignores private changes", t => {
  const root = mkdtempSync(join(tmpdir(), "articollab-api-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  function build(version: string, method: string, connection: string) {
    const dir = join(root, version, "packages", "sync");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({
      name: "@articollab/sync",
      exports: { "./node": { types: "./index.d.ts" } },
    }));
    writeFileSync(join(dir, "index.d.ts"), `
      export { type Client as SyncClient, Store, ${version} } from "./client.ts";
      export ${connection} from "./client.ts";
    `);
    writeFileSync(join(dir, "client.d.ts"), `
      export interface Client { ${method} }
      export declare class Connection {}
      export declare class Store { private ${version}; /** ${version} */ close(): void; }
      export declare const ${version}: string;
      export type Internal = "${version}";
    `);
    return join(root, version);
  }

  const before = build("oldName", "sync(): void;", "{ Connection }");
  const after = build("newName", "sync(): void; flushLocal(): Promise<void>;", "type { Connection }");
  assert.equal(report(before, after), [
    "## Public TypeScript declarations",
    "",
    "- Changed `@articollab/sync/node / Connection`",
    "- Changed `@articollab/sync/node / SyncClient`",
    "- Added `@articollab/sync/node / newName`",
    "- Removed `@articollab/sync/node / oldName`",
  ].join("\n"));
});
