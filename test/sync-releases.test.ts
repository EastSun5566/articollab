import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { describe, it, type TestContext } from "node:test";
import { WebSocketServer } from "ws";

import * as workspaceCore from "@articollab/core";
import * as workspaceSync from "@articollab/sync";
import { toFetchRequest, toNodeListener } from "@articollab/sync/node";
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
  const actions = core.defineActions(schema, {
    rename: {
      args,
      run({ title }, value) { title.set(value); },
    },
  });
  return { name, core, sync, schema, actions };
}

const current = release("workspace", { core: workspaceCore, sync: workspaceSync });
const v025 = release("0.25", { core: core025, sync: sync025 });

type Release = typeof current;
type Shape = typeof current.schema.definition;

async function connect(
  t: TestContext, kind: string, client: Release, host: Release,
  options: workspaceCore.CreateServerOptions<Shape> = { actions: host.actions },
) {
  const server = host.core.createServer(host.schema, options);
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
  writer = await client.sync.connectSync(client.schema, { transport, pollInterval: 0, push: false });
  return { server, writer };
}

for (const kind of ["HTTP", "WebSocket"]) {
  describe("mixed releases over " + kind, { timeout: 20_000 }, () => {
    for (const [client, host] of [[v025, current], [current, v025]] as const) {
      it(client.name + " client and " + host.name + " server refuse each other at registration", async t => {
        await assert.rejects(connect(t, kind, client, host), { code: "protocol_version", status: 409, retryable: false });
      });
    }

    it("lets the server refuse a retired action and accept the next edit", async t => {
      const { server, writer } = await connect(t, kind, current, current, {
        resolve({ batch, explain }) {
          if (!batch.action) return batch.operations;
          explain("unsupportedAction");
          return [];
        },
      });
      const change = writer.doc.act(current.actions.rename, "retired");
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
