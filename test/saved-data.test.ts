import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import * as api from "@articollab/core";
import { actionsSchema, refusalsSchema, savedActions, savedSchema, savedView } from "../scripts/saved-data.ts";

// Data saved by earlier releases, written by scripts/saved-data.ts with each release's own package.
// Every release must keep restoring it the way the release that saved it did.

const Saved = savedSchema(api);
const directory = join(import.meta.dirname, "saved");
const releases = readdirSync(directory).filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -".json".length));
const json = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

interface SavedRelease {
  readonly snapshot: unknown;
  readonly clientCheckpoint: unknown;
  readonly serverCheckpoint: unknown;
  readonly serverLog: { readonly base: unknown; readonly entries: readonly unknown[] };
  readonly replay: readonly unknown[];
  readonly views: { readonly server: unknown; readonly offline: unknown; readonly replayed: unknown };
  /** From 0.19 on: saved commits that carry a reason. */
  readonly refusals?: {
    readonly serverCheckpoint: unknown;
    readonly serverLog: { readonly base: unknown; readonly entries: readonly unknown[] };
    readonly commits: readonly unknown[];
  };
  /** From 0.21 on: a writer whose pending edits include actions. */
  readonly actions?: {
    readonly clientCheckpoint: unknown;
    readonly serverCheckpoint: unknown;
    readonly commits: readonly unknown[];
    readonly views: { readonly offline: unknown; readonly replayed: unknown };
  };
}

function load(release: string): SavedRelease {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Written by scripts/saved-data.ts; each field is decoded before use.
  return JSON.parse(readFileSync(join(directory, `${release}.json`), "utf8")) as SavedRelease;
}

describe("data saved by earlier releases", () => {
  it("has data from 0.17.1 on", () => {
    for (const release of ["0.17.1", "0.18.0", "0.19.0", "0.20.0", "0.21.0", "0.22.0", "0.23.0", "0.24.0", "0.25.0"]) assert.ok(releases.includes(release), release);
  });

  for (const release of releases) {
    describe(release, () => {
      const saved = load(release);

      it("restores a snapshot", () => {
        const snapshot = api.decodeSnapshot(Saved, saved.snapshot);
        const doc = api.createClient(Saved, { clientId: "reader", snapshot, onBatch() {} });
        assert.deepEqual(json(savedView(doc)), saved.views.server);
        assert.deepEqual(json(doc.checkpoint().snapshot), saved.snapshot);
      });

      it("restores a server checkpoint and saves it unchanged", () => {
        const server = api.createServer(Saved, { checkpoint: api.decodeServerCheckpoint(Saved, saved.serverCheckpoint) });
        assert.deepEqual(json(server.checkpoint()), saved.serverCheckpoint);
        assert.deepEqual(json(server.snapshot()), saved.snapshot);
      });

      it("restores a server from an earlier checkpoint and the log after it", () => {
        const server = api.createServer(Saved, {
          checkpoint: api.decodeServerCheckpoint(Saved, saved.serverLog.base),
          log: saved.serverLog.entries.map((entry) => api.decodeServerLogEntry(Saved, entry)),
        });
        assert.deepEqual(json(server.checkpoint()), saved.serverCheckpoint);
      });

      it("restores an offline writer and saves it unchanged", () => {
        const checkpoint = api.decodeClientCheckpoint(Saved, saved.clientCheckpoint);
        const doc = api.createClient(Saved, { clientId: checkpoint.clientId, checkpoint, onBatch() {} });
        assert.equal(doc.replayConflict, null);
        assert.deepEqual(json(savedView(doc)), saved.views.offline);
        assert.deepEqual(json(doc.checkpoint()), saved.clientCheckpoint);
      });

      it("replays the offline writer's edits as the release did, and keeps going", () => {
        const server = api.createServer(Saved, { checkpoint: api.decodeServerCheckpoint(Saved, saved.serverCheckpoint) });
        const checkpoint = api.decodeClientCheckpoint(Saved, saved.clientCheckpoint);
        const sent: api.ClientBatch<api.DocumentOperation<typeof Saved.definition>>[] = [];
        const offline = api.createClient(Saved, { clientId: checkpoint.clientId, checkpoint, onBatch(batch) { sent.push(batch); } });
        const reader = api.createClient(Saved, { clientId: "reader", snapshot: server.snapshot(), onBatch() {} });

        const replay = checkpoint.pendingBatches.map((batch) => {
          const { commit } = server.receive(batch);
          offline.receive(commit);
          reader.receive(commit);
          return commit;
        });
        assert.deepEqual(json(replay), saved.replay);
        assert.equal(offline.replayConflict, null);
        assert.deepEqual(json(savedView(offline)), saved.views.replayed);
        assert.deepEqual(json(savedView(reader)), saved.views.replayed);

        // Sequences and new IDs continue after the restored ones.
        offline.transact(() => {
          offline.state.cards.push({ id: "c5", label: "Next" });
          offline.state.body.insert(0, "New ");
        });
        assert.equal(sent.length, 1);
        assert.equal(sent[0]!.seq, checkpoint.lastLocalSeq + 1);
        const { commit } = server.receive(sent[0]!);
        offline.receive(commit);
        reader.receive(commit);
        assert.deepEqual(savedView(reader), savedView(offline));
        assert.equal(reader.state.body.toString().startsWith("New "), true);
        assert.deepEqual(reader.state.cards.toArray().at(-1), { id: "c5", label: "Next" });
      });

      const { refusals, actions } = saved;
      if (refusals !== undefined) it("restores refused batches with their reasons, from a checkpoint and from a log", () => {
        const Refusals = refusalsSchema(api);
        for (const server of [
          api.createServer(Refusals, { checkpoint: api.decodeServerCheckpoint(Refusals, refusals.serverCheckpoint) }),
          api.createServer(Refusals, {
            checkpoint: api.decodeServerCheckpoint(Refusals, refusals.serverLog.base),
            log: refusals.serverLog.entries.map((entry) => api.decodeServerLogEntry(Refusals, entry)),
          }),
        ]) {
          assert.deepEqual(json(server.checkpoint()), refusals.serverCheckpoint);
          assert.deepEqual(json(server.commitsSince(0)), refusals.commits);
          assert.deepEqual(server.commitsSince(0)?.map((commit) => commit.reason),
            [undefined, { code: "limit", detail: { limit: 5 } }, undefined]);
        }
      });

      if (actions !== undefined) it("restores pending actions, and the server runs them again as the release did", () => {
        const Actions = actionsSchema(api);
        const checkpoint = api.decodeClientCheckpoint(Actions, actions.clientCheckpoint);
        const doc = api.createClient(Actions, { clientId: checkpoint.clientId, checkpoint, onBatch() {} });
        assert.deepEqual(json(doc.checkpoint()), actions.clientCheckpoint);
        const view = () => ({ numbers: doc.state.numbers.toArray(), titles: doc.state.titles.toArray() });
        assert.deepEqual(view(), actions.views.offline);
        assert.deepEqual(checkpoint.pendingBatches.map((batch) => batch.action?.name), ["addTicket", undefined, "addTicket"]);

        const server = api.createServer(Actions, {
          checkpoint: api.decodeServerCheckpoint(Actions, actions.serverCheckpoint), actions: savedActions(api),
        });
        for (const batch of checkpoint.pendingBatches) server.receive(batch);
        const commits = server.commitsSince(0);
        assert.deepEqual(json(commits), actions.commits);
        for (const commit of commits ?? []) doc.receive(commit);
        assert.deepEqual(view(), actions.views.replayed);
      });
    });
  }
});
