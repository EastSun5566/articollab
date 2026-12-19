import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { templateManifest } from "../scripts/update-templates.ts";

const manifest = (dependencies: Record<string, string>, devDependencies: Record<string, string> = {}) =>
  `${JSON.stringify({ name: "starter", private: true, dependencies, devDependencies }, null, 2)}\n`;

describe("update-templates", () => {
  it("raises only the Articollab ranges and keeps the rest of the manifest as it was", () => {
    const before = manifest(
      { "@articollab/core": "^0.17.0", react: "^19.3.1", "@articollab/sync": "^0.17.0" },
      { "@articollab/react": "^0.16.0", vite: "^8.4.0" });
    assert.equal(templateManifest(before, "0.18.2"), manifest(
      { "@articollab/core": "^0.18.2", react: "^19.3.1", "@articollab/sync": "^0.18.2" },
      { "@articollab/react": "^0.18.2", vite: "^8.4.0" }));
  });

  it("leaves a manifest that already asks for the version unchanged", () => {
    assert.equal(templateManifest(manifest({ "@articollab/core": "^0.18.2", react: "^19.3.1" }), "0.18.2"), undefined);
    assert.equal(templateManifest(manifest({ react: "^19.3.1" }), "0.18.2"), undefined);
  });

  it("accepts only a stable version", () => {
    for (const version of ["0.18.0-beta.1", "v0.18.0", "0.18", "^0.18.0", "01.2.3"]) {
      assert.throws(() => templateManifest(manifest({ "@articollab/core": "^0.17.0" }), version), RangeError, version);
    }
  });

  it("finds every starter already formatted the way it writes them", () => {
    const starters = readdirSync(new URL("../templates/", import.meta.url), { withFileTypes: true })
      .filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    assert.ok(starters.length >= 2);
    for (const starter of starters) {
      const text = readFileSync(new URL(`../templates/${starter}/package.json`, import.meta.url), "utf8");
      const { dependencies } = JSON.parse(text) as { dependencies: Record<string, string> }; // oxlint-disable-line typescript/no-unsafe-type-assertion -- A starter manifest has dependencies.
      const range = dependencies["@articollab/core"];
      assert.ok(range !== undefined && range.startsWith("^"), starter);
      assert.equal(templateManifest(text, range.slice(1)), undefined, starter);
      assert.equal(templateManifest(text, "99.0.0")?.replaceAll("^99.0.0", range), text, starter);
    }
  });
});
