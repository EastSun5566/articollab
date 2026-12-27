import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { describe, it, type TestContext } from "node:test";
import { WebSocketServer } from "ws";

import * as workspaceCore from "@articollab/core";
import * as workspaceSync from "@articollab/sync";
import { toFetchRequest, toNodeListener } from "@articollab/sync/node";
import * as core020 from "core-020";
import * as sync020 from "sync-020";
import * as core024 from "core-024";
import * as sync024 from "sync-024";
import * as core025 from "core-025";
import * as sync025 from "sync-025";

// Keep each release's schema and runtime together. Only messages and saved data cross versions.
function release(name: string, modules: { core: unknown; sync: unknown }) {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The releases' classes have distinct private fields.
  const { core, sync } = modules as {
    core: Pick<typeof workspaceCore, "defineDocument" | "value" | "defineActions" | "createServer">;
    sync: Pick<typeof workspaceSync, "createSyncHandler" | "createHttpTransport" | "createWebSocketTransport" | "connectSync">;
  };
  const args: workspaceCore.PayloadSchema<string> = {
    "~standard": { version: 1, vendor: "test", validate: value => {
      assert(typeof value === "string");
      return { value };
    } },
  };
  const schema = core.defineDocument({ title: core.value("initial") });
  const actions = name === "0.20" ? undefined : core.defineActions(schema, {
    rename: {
      args,
      run({ title }, value) { title.set(value); },
    },
  });
  return { name, core, sync, schema, actions };
}

const current = release("workspace", { core: workspaceCore, sync: workspaceSync });
const v020 = release("0.20", { core: core020, sync: sync020 });
const v024 = release("0.24", { core: core024, sync: sync024 });
const v025 = release("0.25", { core: core025, sync: sync025 });

type Release = typeof current;
type Shape = typeof current.schema.definition;

async function connect(
  t: TestContext, kind: string, client: Release, host: Release,
  options: workspaceCore.CreateServerOptions<Shape> = host.actions ? { actions: host.actions } : {},
  checkpoint?: workspaceCore.ClientCheckpoint<Shape>,
) {
  const plainEdits: number[] = [];
  const server = host.core.createServer(host.schema, {
    resolve({ batch }) {
      plainEdits.push(batch.seq);
      return batch.operations;
    },
    ...options,
  });
  // A restored client can start sending as soon as it connects.
  if (options.checkpoint) assert.deepEqual(server.snapshot(), options.checkpoint.snapshot);
  const handler = host.sync.createSyncHandler(host.schema, server);
  const http = createServer(toNodeListener(handler));
  const sockets = new WebSocketServer({ server: http });
  sockets.on("connection", (ws, req) => {
    const connection = handler.accept(ws, toFetchRequest(req));
    ws.on("message", data => connection.message(Array.isArray(data) ? Buffer.concat(data) : data));
    ws.on("close", () => connection.close());
  });
  let writer: workspaceSync.SyncClient<Shape> | undefined;
  t.after(async () => {
    writer?.close();
    for (const ws of sockets.clients) ws.terminate();
    sockets.close();
    await handler.close();
    await http[Symbol.asyncDispose]();
  });

  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const bound = http.address();
  assert(bound && typeof bound !== "string");
  const address = "127.0.0.1:" + bound.port;
  const transport = kind === "HTTP"
    ? client.sync.createHttpTransport({ url: "http://" + address + "/api/" })
    : client.sync.createWebSocketTransport({ url: "ws://" + address + "/socket" });
  writer = await client.sync.connectSync(client.schema, { transport, ...(checkpoint && { checkpoint }), pollInterval: 0, push: false });
  return { server, writer, plainEdits };
}

for (const kind of ["HTTP", "WebSocket"]) {
  describe("mixed releases over " + kind, { timeout: 20_000 }, () => {
    for (const published of [v020, v024, v025]) {
      for (const [client, host] of [[published, current], [current, published]] as const) {
        it(client.name + " client and " + host.name + " server exchange edits", async t => {
          const { server, writer, plainEdits } = await connect(t, kind, client, host);
          writer.doc.state.title.value = "local";
          assert.equal(await writer.sync(), true);
          assert.equal(server.snapshot().data.title, "local");

          server.write(({ title }) => { title.set("remote"); });
          assert.equal(await writer.sync(), true);
          assert.equal(writer.doc.state.title.value, "remote");

          if (client === v020) {
            // An old page sees the result of a server action as an ordinary commit.
            server.act(host.actions!.rename, "renamed");
            assert.equal(await writer.sync(), true);
            assert.equal(writer.doc.state.title.value, "renamed");
          } else if (host !== v020) {
            const change = writer.doc.act(client.actions!.rename, "renamed");
            assert.equal(await writer.sync(), true);
            assert.equal((await change.settled)?.status, "accepted");
            assert.equal(server.snapshot().data.title, "renamed");
          }
          assert.deepEqual(plainEdits, [1], "only the first edit should reach the plain edit resolver");
        });
      }
    }

    it("keeps the refused action until the 0.20 server upgrades", async t => {
      const { server, writer } = await connect(t, kind, current, v020);
      writer.doc.state.title.value = "committed";
      assert.equal(await writer.sync(), true);
      const committed = server.snapshot();
      assert.equal(committed.data.title, "committed");
      assert.equal(committed.serverSeq, 1);

      const change = writer.doc.act(current.actions!.rename, "pending");
      await assert.rejects(writer.sync(), { code: "protocol_version" });
      assert.equal(writer.status, "failed");
      assert.deepEqual(server.snapshot(), committed);
      const saved = workspaceCore.decodeClientCheckpoint(current.schema, JSON.parse(JSON.stringify(writer.doc.checkpoint())));
      assert.deepEqual(saved.pendingBatches, [change.batch]);
      writer.close();

      const checkpoint = workspaceCore.decodeServerCheckpoint(current.schema, JSON.parse(JSON.stringify(server.checkpoint())));
      assert.deepEqual(checkpoint.snapshot, committed);
      const resumed = await connect(t, kind, current, current, { actions: current.actions!, checkpoint }, saved);
      assert.equal(await resumed.writer.sync(), true);
      assert.equal(resumed.server.snapshot().data.title, "pending");
      assert.equal(resumed.server.snapshot().serverSeq, 2);
      assert.deepEqual(resumed.plainEdits, [], "the server should run the restored action");
      assert.deepEqual(resumed.writer.doc.checkpoint().pendingBatches, []);
    });

    it("lets the server refuse a retired 0.24 action and accept the next edit", async t => {
      const { server, writer } = await connect(t, kind, v024, current, {
        resolve({ batch, explain }) {
          if (!batch.action) return batch.operations;
          explain("unsupportedAction");
          return [];
        },
      });
      const change = writer.doc.act(v024.actions!.rename, "retired");
      assert.equal(await writer.sync(), true);
      const outcome = await change.settled;
      assert.equal(outcome?.status, "rejected");
      assert.equal(outcome.reason?.code, "unsupportedAction");
      assert.equal(writer.doc.state.title.value, "initial");
      writer.doc.state.title.value = "later";
      assert.equal(await writer.sync(), true);
      assert.equal(server.snapshot().data.title, "later");
    });
  });
}
