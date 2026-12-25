// Writes the saved data of one Articollab release, for test/saved-data.test.ts to restore with
// later releases. Run it with that release's package, not this checkout:
//
//   npm install --prefix /tmp/articollab-0.17 @articollab/core@0.17.1
//   node scripts/saved-data.ts /tmp/articollab-0.17/node_modules/@articollab/core
//
// It writes test/saved/<version>.json. Keep the files of earlier releases: each is what a user of
// that release may still have stored. The test restores every file with `savedSchema`, so neither
// the schema nor the edits may change; cover a newer feature with a schema and edits of its own.

import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import type { ClientDocument, DocumentSchema, StandardSchemaV1 } from "@articollab/core";

type Api = typeof import("@articollab/core");

export function savedSchema(api: Api) {
  return api.defineDocument({
    title: api.value("Untitled"),
    settings: api.value<{ theme: string; sizes: number[] }>({ theme: "light", sizes: [] }),
    cards: api.list<{ id: string; label: string }>(),
    tags: api.map<{ label: string; color?: string }>(),
    votes: api.counter(),
    scores: api.counterMap(),
    body: api.text({
      marks: { bold: { expand: "after" }, link: { expand: "none" } },
      blocks: { heading: {} },
      embeds: { image: {} },
    }),
  }, { version: 1 });
}

type SavedSchema = ReturnType<typeof savedSchema>;
type Client = ClientDocument<SavedSchema extends DocumentSchema<infer S> ? S : never>;

/** What a writer shows: the same after restoring, whichever release restores it. */
export function savedView(doc: Client) {
  const { state } = doc;
  return {
    title: state.title.value,
    settings: state.settings.value,
    cards: state.cards.toArray(),
    tags: state.tags.toObject(),
    votes: state.votes.value,
    scores: state.scores.toObject(),
    body: { delta: state.body.toDelta(), blocks: state.body.blocks() },
  };
}

/** The release's own data, made by the same edits each time. */
function savedData(api: Api) {
  const schema = savedSchema(api);
  const server = api.createServer(schema, { maxHistory: 100 });
  const log: unknown[] = [];
  server.on("entry", (entry) => { log.push(entry); });
  const writers: Client[] = [];
  const connect = (clientId: string) => {
    const writer: Client = api.createClient(schema, { clientId, snapshot: server.snapshot(), onBatch(batch) {
      const { commit } = server.receive(batch);
      for (const other of writers) other.receive(commit);
    } });
    writers.push(writer);
    return writer;
  };
  const a = connect(server.openClient());
  const b = connect(server.openClient());

  a.transact(() => {
    a.state.title.set("Launch plan");
    a.state.settings.set({ theme: "dark", sizes: [12, 14] });
    a.state.cards.push({ id: "c1", label: "Design" });
    a.state.cards.push({ id: "c2", label: "Build" });
    a.state.cards.push({ id: "c3", label: "Ship" });
    a.state.tags.set("urgent", { label: "Urgent" });
    a.state.tags.set("later", { label: "Later", color: "grey" });
    a.state.votes.add(3);
    a.state.scores.add("ann", 2);
    a.state.body.insert(0, "Overview\nWe ship in May 😀\nRisks\nNone yet\n");
    a.state.body.formatBlocks(0, 1, "heading", 1);
    a.state.body.formatBlocks(26, 1, "heading", 2);
  });
  a.state.body.format(9, 7, "bold", true);
  a.state.body.format(13, 4, "link", "https://example.com");
  a.state.body.insertEmbed(9, "image", { src: "cover.png", alt: "Cover" });
  b.transact(() => {
    b.state.cards.move(0, 2);
    b.state.tags.update("urgent", { color: "red" });
    b.state.scores.add("bob", -1);
  });
  // The server checkpoint a log continues from.
  const base = server.checkpoint();
  const fromBase = log.length;

  b.state.body.moveBlocks(2, 2, 0);
  b.state.tags.delete("later");
  a.state.cards.set(1, { id: "c3", label: "Ship it" });
  const { commit: written } = server.write((state) => { state.votes.add(10); });
  assert.ok(written !== undefined);
  for (const writer of writers) writer.receive(written);
  const c = connect(server.openClient());
  c.state.scores.add("cat", 5);
  server.closeClient(c.clientId);
  writers.splice(writers.indexOf(c), 1);

  // An offline writer: its pending batches stay in its checkpoint.
  const offline = api.createClient(schema, { clientId: a.clientId, checkpoint: a.checkpoint(), onBatch() {} });
  writers.splice(writers.indexOf(a), 1, offline);
  offline.transact(() => {
    offline.state.title.set("Launch plan v2");
    offline.state.cards.insert(0, { id: "c4", label: "Test" });
    offline.state.cards.move(3, 1);
  });
  offline.transact(() => {
    offline.state.cards.delete(2);
    offline.state.tags.set("new", { label: "New" });
    offline.state.tags.update("urgent", { label: "Very urgent" });
    offline.state.votes.add(-1);
    offline.state.scores.add("ann", 1);
    offline.state.scores.delete("bob");
  });
  offline.transact(() => {
    offline.state.body.insert(offline.state.body.length - 1, "Late rain");
    offline.state.body.delete(0, 2);
    offline.state.body.format(0, 4, "bold", true);
    offline.state.body.setEmbed(offline.state.body.toString().indexOf(api.EMBED_CHARACTER), { src: "cover-2.png" });
    offline.state.body.moveBlocks(0, 1, 2);
  });
  // Meanwhile another writer goes on.
  b.state.body.insert(0, "Draft: ");
  b.state.scores.add("ann", 4);

  const clientCheckpoint = offline.checkpoint();
  assert.equal(clientCheckpoint.pendingBatches.length, 3);
  const views = { server: savedView(b), offline: savedView(offline) };
  const serverCheckpoint = server.checkpoint();
  const snapshot = server.snapshot();

  // What the release does with the offline writer's batches once it reconnects.
  const replay = clientCheckpoint.pendingBatches.map((batch) => {
    const { commit } = server.receive(batch);
    for (const writer of writers) writer.receive(commit);
    return commit;
  });
  assert.equal(offline.replayConflict, null);
  assert.deepEqual(savedView(offline), savedView(b));

  return {
    snapshot,
    clientCheckpoint,
    serverCheckpoint,
    serverLog: { base, entries: log.slice(fromBase, log.length - replay.length) },
    replay,
    views: { ...views, replayed: savedView(b) },
  };
}

export function refusalsSchema(api: Api) {
  return api.defineDocument({ votes: api.counter() });
}

/** The server's side of a document with refused batches, whose reasons 0.19 and later save. */
function refusalsData(api: Api) {
  const schema = refusalsSchema(api);
  const server = api.createServer(schema, {
    checks: { limit: { paths: ["votes"], test({ after, reject }) { if (after.votes.value > 5) reject({ limit: 5 }); } } },
  });
  const entries: unknown[] = [];
  const base = server.checkpoint();
  server.on("entry", (entry) => { entries.push(entry); });
  const doc = api.createClient(schema, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch(batch) {
    doc.receive(server.receive(batch).commit);
  } });
  for (const amount of [3, 4, 2]) doc.state.votes.add(amount); // The second is refused.
  assert.equal(doc.state.votes.value, 5);
  return { serverCheckpoint: server.checkpoint(), serverLog: { base, entries }, commits: server.commitsSince(0) };
}

export function actionsSchema(api: Api) {
  return api.defineDocument({ numbers: api.list<number>(), titles: api.list<string>() });
}

const titleSchema: StandardSchemaV1<string> = { "~standard": { version: 1, vendor: "saved-data",
  validate: (input) => typeof input === "string" ? { value: input } : { issues: [{ message: "Not a title" }] } } };

export function savedActions(api: Api) {
  return api.defineActions(actionsSchema(api), {
    addTicket: {
      args: titleSchema,
      run(state, title) {
        state.numbers.push(state.numbers.length + 1);
        state.titles.push(title);
      },
    },
  });
}

/** A writer that went offline with actions, which 0.21 and later save with their name and arguments. */
function actionsData(api: Api) {
  const schema = actionsSchema(api), actions = savedActions(api);
  const server = api.createServer(schema, { actions });
  const doc = api.createClient(schema, { clientId: server.openClient(), snapshot: server.snapshot(), onBatch() {} });
  doc.act(actions.addTicket, "Offline");
  doc.state.titles.set(0, "Offline, edited"); // The server's run gives the title the ID it has here.
  doc.act(actions.addTicket, "Offline too");
  // Another writer takes the first number, so the server's runs differ from the page's.
  const { commit } = server.write((state) => { state.numbers.push(1); state.titles.push("Online"); });
  assert.ok(commit !== undefined);
  const clientCheckpoint = doc.checkpoint(), serverCheckpoint = server.checkpoint();
  const view = () => ({ numbers: doc.state.numbers.toArray(), titles: doc.state.titles.toArray() });
  const offline = view();
  const commits = [commit, ...clientCheckpoint.pendingBatches.map((batch) => server.receive(batch).commit)];
  for (const each of commits) doc.receive(each);
  const replayed = view();
  assert.deepEqual(offline, { numbers: [1, 2], titles: ["Offline, edited", "Offline too"] });
  assert.deepEqual(replayed, { numbers: [1, 2, 3], titles: ["Online", "Offline, edited", "Offline too"] });
  return { clientCheckpoint, serverCheckpoint, commits, views: { offline, replayed } };
}

async function main(packageDirectory: string) {
  const manifest: unknown = JSON.parse(await readFile(join(packageDirectory, "package.json"), "utf8"));
  assert.ok(typeof manifest === "object" && manifest !== null && "name" in manifest && "version" in manifest);
  assert.equal(manifest.name, "@articollab/core");
  assert.ok(typeof manifest.version === "string" && /^\d+\.\d+\.\d+$/.test(manifest.version), "Use a released version");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The release's public entry point, checked by its manifest.
  const api = await import(pathToFileURL(join(packageDirectory, "dist", "index.js")).href) as Api;
  const output = join(import.meta.dirname, "..", "test", "saved", `${manifest.version}.json`);
  const data = {
    version: manifest.version, ...savedData(api),
    // Releases before 0.19 have no checks.
    ...("SAVED_DATA_FORMAT" in api ? { refusals: refusalsData(api) } : {}),
    // Releases before 0.21 have no actions.
    ...("defineActions" in api ? { actions: actionsData(api) } : {}),
  };
  // Never replace a release's file: this checkout's own package may carry the same version.
  await writeFile(output, `${JSON.stringify(data, null, 2)}\n`, { flag: "wx" });
  console.log(output);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [packageDirectory] = process.argv.slice(2);
  assert.ok(packageDirectory !== undefined, "Pass the directory of a released @articollab/core");
  await main(packageDirectory);
}
