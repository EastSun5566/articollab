// Two writers, their stores, the network, and a host with its store, where the test decides when each
// request, answer, push, save and timer happens. It tries every run that departs from the usual order
// a few times: something happens early or late, gets lost or arrives twice, fails, or a process ends.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import {
  createClient, createServer, defineActions, defineDocument, list,
  type PayloadSchema, type ServerCheckpoint, type ServerDocument, type ServerLogEntry,
} from "@articollab/core";
import { readClientProgress, readServerSequence } from "@articollab/core/adapter";
import {
  connectSync, createHttpTransport, createSyncHost, createWebSocketTransport, openServer,
  type CheckpointStore, type SyncClient, type SyncHost, type SyncTransport, type WebSocketLike,
} from "@articollab/sync";

import { everyRun } from "./every-run.ts";

const Board = defineDocument({ items: list<string>() });
type Client = SyncClient<typeof Board.definition>;
/** The server refuses to add this item. */
const REFUSED = "refused";
/** A writer removes this item, which was there at the start. */
const REMOVED = "removed";
const string: PayloadSchema<string> = {
  "~standard": { version: 1, vendor: "test", validate: (value) => typeof value === "string" ? { value } : { issues: [{ message: "expected a string" }] } },
};
const isClaim = (item: string) => item.startsWith("claim");
const actions = defineActions(Board, {
  /** Only the first one gets it. */
  claim: {
    args: string,
    run({ items }, by, { refuse }) {
      if (items.toArray().some(isClaim)) refuse("taken");
      items.push(`claim of ${by}`);
    },
  },
});

// oxlint-disable-next-line typescript/no-unsafe-type-assertion, typescript/no-unnecessary-type-parameters -- Only for JSON that the packages wrote.
const parse = <T>(text: string) => JSON.parse(text) as T;
const { setImmediate } = globalThis;
/** Waits until all that follows from the last step has happened: the rest waits for another one. */
const settle = () => new Promise<void>((resolve) => { setImmediate(resolve); });
/** Tells the host's timer from those of writers. */
const IDLE_TIMEOUT = 60_000;

interface Outcome {
  readonly name: string;
  readonly run: () => void;
}
interface Happening extends Outcome {
  /** What can go wrong with it instead. */
  readonly faults?: readonly Outcome[];
  /** Happens only after the earlier ones of the same channel. */
  readonly channel?: object;
}

/** All that can happen next, in the order in which it came up. */
class Schedule {
  #waiting: (Happening & { late: boolean })[] = [];
  readonly #timers = new Map<number, { readonly run: () => void; readonly delay: number }>();
  #nextTimer = 1;

  /** With `late`, it usually happens only once nothing else does. */
  add(happening: Happening, late = false): void { this.#waiting.push({ ...happening, late }); }
  /** Forgets what was still to come through `channel`. */
  drop(channel: object): void { this.#waiting = this.#waiting.filter((each) => each.channel !== channel); }
  setTimer(run: () => void, delay: number): number {
    this.#timers.set(this.#nextTimer, { run, delay });
    return this.#nextTimer++;
  }
  clearTimer(timer: number | undefined): void { if (timer !== undefined) this.#timers.delete(timer); }
  dropHostTimers(): void { for (const [timer, { delay }] of this.#timers) if (delay === IDLE_TIMEOUT) this.#timers.delete(timer); }

  /** What can happen now, first what usually does. */
  ready(late: boolean): Happening[] {
    const channels = new Set<object>();
    return this.#waiting.filter((each) => {
      if (each.channel === undefined) return each.late === late;
      const first = !channels.has(each.channel);
      channels.add(each.channel);
      return first && each.late === late;
    }).map((each) => {
      const taking = ({ name, run }: Outcome): Outcome => ({ name, run: () => {
        this.#waiting.splice(this.#waiting.indexOf(each), 1);
        run();
      } });
      return { ...taking(each), faults: [
        ...(each.faults ?? []).map(taking),
        ...(late ? [] : [{ name: `(${each.name}: later)`, run: () => { each.late = true; } }]),
      ] };
    });
  }
  /** Timers that can end: any of them, as a step can take any time. */
  timers(ofHost: boolean): Happening[] {
    return [...this.#timers].filter(([, { delay }]) => (delay === IDLE_TIMEOUT) === ofHost).map(([timer, { run, delay }]) => ({
      name: `${ofHost ? "the host's" : "a"} timer of ${Math.round(delay)} ms ends`, run: () => { this.#timers.delete(timer); run(); },
    }));
  }
}

/** What the host's store holds. */
class Disk {
  #checkpoint: string;
  #entries: string[] = [];
  #server: ServerDocument<typeof Board.definition> | undefined;
  constructor(checkpoint: string) { this.#checkpoint = checkpoint; }
  append(entries: readonly string[]): void { this.#entries.push(...entries); this.#server = undefined; }
  compact(checkpoint: string): void { this.#checkpoint = checkpoint; this.#entries = []; this.#server = undefined; }
  load() {
    return parse<{ readonly checkpoint: ServerCheckpoint<typeof Board.definition>; readonly entries: ServerLogEntry<typeof Board.definition>[] }>(
      `{"checkpoint":${this.#checkpoint},"entries":[${this.#entries.join()}]}`);
  }
  #open() {
    const { checkpoint, entries } = this.load();
    return createServer(Board, { checkpoint, log: entries });
  }
  /** The server as it would be after a crash now. */
  get server() { return this.#server ??= this.#open(); }
  lastSeq(clientId: string): number { return this.server.listClients().find((client) => client.clientId === clientId)!.lastSeq; }
}

/** One process of the host. */
interface Host {
  readonly handle: SyncHost<typeof Board.definition>;
  dead: boolean;
  /** Makes the save in progress land. */
  landing: (() => void) | undefined;
  /** The channel of its saves. */
  readonly saves: object;
  /** Breaks each connection to it. */
  readonly connections: Set<() => void>;
}

/** One page of a writer: a client with its store and connections, until it closes or its tab goes away. */
interface Page {
  client: Client | undefined;
  dead: boolean;
}

interface Writer {
  readonly name: string;
  readonly clientId: string;
  /** What its store holds. */
  saved: string;
  page: Page | undefined;
  /** Items it added and did not lose. */
  readonly added: string[];
  /** Its claims that it did not lose. The host may refuse them. */
  readonly claims: string[];
  /** What the host answers when asked. */
  readOnly: boolean;
}

interface Edit {
  readonly by: 0 | 1;
  readonly name: string;
  readonly run?: (items: Client["doc"]["state"]["items"]) => void;
  /** The item it adds for good. */
  readonly adds?: string;
  /** It is the action `claim`. */
  readonly claims?: true;
  /** It is no edit: the writer's access changes. */
  readonly readOnly?: boolean;
  /** It is no edit either: the host cleans the document. */
  readonly cleans?: true;
}
interface Scenario {
  readonly edits: readonly Edit[];
  /** How many commits the host keeps. */
  readonly maxHistory?: number;
  /** The items at the start. */
  readonly items?: readonly string[];
}

type Connection = "HTTP" | "HTTP and events" | "WebSocket";

/** The checkpoints of a server and its two writers before a run. */
function beginning({ items = [] }: Scenario) {
  const server = createServer(Board);
  server.write((state) => { for (const item of items) state.items.push(item); });
  const clients = [server.openClient(), server.openClient()];
  return {
    server: JSON.stringify(server.checkpoint()),
    writers: clients.map((clientId) => ({
      clientId, saved: JSON.stringify(createClient(Board, { clientId, snapshot: server.snapshot(), onBatch() {} }).checkpoint()),
    })),
  };
}

class World {
  readonly schedule = new Schedule();
  readonly steps: string[] = [];
  readonly #disk: Disk;
  readonly #writers: readonly Writer[];
  readonly #connection: Connection;
  readonly #edits: Edit[];
  readonly #maxHistory: number;
  #host: Host;
  /** Whose stores the run made fail. */
  readonly #failed = new Set<"host" | Writer>();
  /** Broken promises noticed outside a step. */
  readonly #problems: Error[] = [];

  constructor(start: ReturnType<typeof beginning>, connection: Connection, { edits, maxHistory = 1000 }: Scenario) {
    this.#disk = new Disk(start.server);
    this.#connection = connection;
    this.#edits = [...edits];
    this.#maxHistory = maxHistory;
    this.#host = this.#startHost();
    this.#writers = start.writers.map(({ clientId, saved }, index) => ({ name: "AB"[index]!, clientId, saved, page: undefined, added: [], claims: [], readOnly: false }));
    for (const writer of this.#writers) this.#openPage(writer);
  }

  // The host and its store.

  #startHost(): Host {
    const disk = this.#disk;
    const save = (what: string, land: () => void) => new Promise<void>((resolve, reject) => {
      if (host.dead) return;
      host.landing = land;
      const end = (name: string, lands: boolean, fails: boolean): Outcome => ({ name, run: () => {
        host.landing = undefined;
        if (lands) land();
        if (!fails) { resolve(); return; }
        this.#failed.add("host");
        reject(new Error("The disk failed"));
      } });
      this.schedule.add({ ...end(`the host saves ${what}`, true, false), channel: host.saves, faults: [
        end(`the host fails to save ${what}`, false, true), end(`the host saves ${what} but hears that it failed`, true, true),
      ] });
    });
    const host: Host = {
      dead: false, landing: undefined, saves: {}, connections: new Set(),
      handle: createSyncHost(Board, {
        heartbeatInterval: 0, reauthorizeInterval: 0, idleTimeout: IDLE_TIMEOUT, allowRejections: true,
        authorize: (request) => ({ readOnly: this.#writers.find(({ name }) => name === request.headers.get("x-writer"))!.readOnly }),
        open: () => openServer(Board, {
          load: () => Promise.resolve(disk.load()),
          append(entries) { const lines = entries.map((entry) => JSON.stringify(entry)); return save("an entry", () => { disk.append(lines); }); },
          compact(checkpoint) { const text = JSON.stringify(checkpoint); return save("a checkpoint", () => { disk.compact(text); }); },
          close() {},
        }, {
          compactEvery: 2, maxHistory: this.#maxHistory, actions,
          resolve: ({ batch: { operations } }) => operations.some((each) => each.type === "list/insert" && each.value === REFUSED) ? [] : operations,
        }),
        onError: (cause) => {
          // It refuses a batch that arrives again after later ones. If its writer still waited for the answer, that would fail.
          const [, expected, received] = /^Expected client sequence (\d+) for .*, received (\d+)$/.exec(cause instanceof Error ? cause.message : "") ?? [];
          if (!host.dead && !this.#failed.has("host") && !(Number(received) < Number(expected))) this.#problems.push(new Error("The host reports an error", { cause }));
        },
      }),
    };
    return host;
  }
  /** The host's process ends at once, and another one starts. */
  #crash(lands: boolean): void {
    const host = this.#host;
    if (lands) host.landing!();
    host.dead = true;
    this.schedule.drop(host.saves);
    this.schedule.dropHostTimers();
    this.#host = this.#startHost();
    for (const end of [...host.connections]) end();
  }
  /** The host tells a writer that it has a batch: a crash must not lose it. `barred` says that the writer could only read when it arrived. */
  #acknowledge(writer: Writer, batch: string, barred: boolean): void {
    if (barred && writer.readOnly) this.#problems.push(new Error("The host accepted a batch of a writer that may only read"));
    const { clientId, seq } = parse<{ readonly clientId: string; readonly seq: number }>(batch);
    if (this.#disk.lastSeq(clientId) < seq) this.#problems.push(new Error("The host accepted a batch that it did not save"));
  }

  // The network.

  #fetch(page: Page, writer: Writer): typeof fetch {
    const { schedule } = this;
    return (address, init = {}) => new Promise<Response>((resolve, reject) => {
      if (page.dead) return;
      const url = typeof address === "string" ? address : address instanceof URL ? address.href : address.url;
      const route = new URL(url).pathname.split("/").at(-1)!, { signal, ...rest } = init;
      const body = typeof init.body === "string" ? init.body : undefined;
      const what = `${writer.name}'s request for ${route}`;
      const fail = () => { reject(new TypeError("The network failed")); };
      const arrive = (answer: (response: Response) => void, broken: () => void) => {
        const host = this.#host;
        const gone = new AbortController(), barred = writer.readOnly;
        host.connections.add(broken);
        void host.handle(new Request(url, { ...rest, headers: { ...Object.fromEntries(new Headers(init.headers)), "x-writer": writer.name }, ...(signal ? { signal: gone.signal } : {}) })).then((response) => {
          host.connections.delete(broken);
          if (host.dead) return;
          if (route === "batches" && response.ok) this.#acknowledge(writer, body!, barred);
          if (route === "events" && response.status === 200) this.#stream(writer, host, response, gone, signal!, resolve);
          else answer(response);
        });
      };
      const answered = (response: Response) => {
        schedule.add({ name: `${what} is answered with ${response.status}`, run: () => { resolve(response); }, faults: [{ name: `the answer to ${what} is lost`, run: fail }] });
      };
      const broken = () => { schedule.add({ name: `${what} fails`, run: fail }); };
      const ignored = () => {};
      schedule.add({ name: `${what} arrives`, run: () => { arrive(answered, broken); }, faults: [
        { name: `${what} is lost`, run: fail },
        ...(body === undefined ? [] : [
          { name: `${what} arrives twice`, run: () => { arrive(answered, broken); arrive(ignored, ignored); } },
          { name: `${what} seems lost`, run: () => { fail(); schedule.add({ name: `${what} arrives after all`, run: () => { arrive(ignored, ignored); } }, true); } },
        ]),
      ] });
    });
  }
  /** Passes on an event stream, one chunk at a time. */
  #stream(writer: Writer, host: Host, response: Response, gone: AbortController, signal: AbortSignal, resolve: (response: Response) => void): void {
    const { schedule } = this, channel = {};
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const events = new Response(new ReadableStream<Uint8Array>({ start(started) { controller = started; } }), { status: 200 });
    let open = true;
    const hangUp = () => { schedule.add({ name: `the host sees that ${writer.name}'s events ended`, run: () => { gone.abort(); } }); };
    const start = () => { resolve(events); };
    const end = () => {
      if (!open) return;
      open = false;
      schedule.drop(channel);
      host.connections.delete(end);
      start(); // It may not have started.
      controller.error(new TypeError("The network failed"));
    };
    const faults = [{ name: `${writer.name}'s events break off`, run: () => { end(); hangUp(); } }];
    host.connections.add(end);
    const left = () => { if (open) { end(); hangUp(); } };
    if (signal.aborted) { left(); return; }
    signal.addEventListener("abort", left);
    schedule.add({ name: `${writer.name}'s events start`, run: start, channel, faults });
    void (async () => {
      const reader = response.body!.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (!open || host.dead) return;
        if (done) {
          schedule.add({ name: `${writer.name}'s events end`, run: () => { open = false; host.connections.delete(end); controller.close(); }, channel });
          return;
        }
        schedule.add({ name: `${writer.name} gets an event`, run: () => { controller.enqueue(value); }, channel, faults });
      }
    })();
  }

  #socket(page: Page, writer: Writer): new (url: string) => WebSocketLike {
    // oxlint-disable-next-line typescript/no-this-alias -- For the class below.
    const world = this;
    const { schedule } = this;
    return class {
      readonly #listeners = new Map<string, ((event: unknown) => void)[]>();
      readonly #up = {};
      readonly #down = {};
      /** The writer has not heard that it closed. */
      #open = true;
      #server: { message(data: string): void; close(): void } | undefined;
      #peer: Host | undefined;
      readonly #submits = new Map<number, { readonly batch: string; barred: boolean }>();

      constructor(address: string) {
        if (page.dead) { this.#open = false; return; }
        schedule.add({ name: `${writer.name}'s socket opens`, channel: this.#up, run: () => { this.#accept(address); },
          faults: [{ name: `${writer.name}'s socket cannot open`, run: () => { this.#end(1006); } }] });
      }
      #accept(address: string): void {
        const host = this.#peer = world.#host;
        host.connections.add(this.#crashed);
        this.#server = host.handle.accept({
          send: (data) => {
            if (host.dead || !this.#open) return;
            const { id, status } = parse<{ readonly id?: number; readonly status?: number }>(data);
            const submit = id === undefined ? undefined : this.#submits.get(id);
            if (submit !== undefined && status === 204) world.#acknowledge(writer, submit.batch, submit.barred);
            schedule.add({ name: `${writer.name} receives ${data.slice(0, 40)}`, channel: this.#down, run: () => { this.#emit("message", { data }); }, faults: this.#breaks });
          },
          close: (code = 1005, reason = "") => {
            if (host.dead || !this.#open) return;
            schedule.drop(this.#up);
            schedule.add({ name: `${writer.name}'s socket closes with ${code}`, channel: this.#down, run: () => { this.#end(code, reason); } });
          },
        }, new Request(address.replace("ws:", "http:"), { headers: { "x-writer": writer.name } }));
        this.#emit("open", {});
      }
      /** What was sent before still arrives. */
      readonly #crashed = () => {
        schedule.drop(this.#up);
        schedule.add({ name: `${writer.name}'s socket breaks`, channel: this.#down, run: () => { this.#end(1006); } });
      };
      get #breaks(): Outcome[] { return [{ name: `${writer.name}'s socket breaks`, run: () => { this.#end(1006); this.#hangUp(); } }]; }
      #hangUp(): void {
        const host = this.#peer, server = this.#server;
        if (host !== undefined && !host.dead) schedule.add({ name: `the host sees that ${writer.name}'s socket closed`, run: () => { if (!host.dead) server?.close(); } });
      }
      #end(code: number, reason = ""): void {
        if (!this.#open) return;
        this.#open = false;
        schedule.drop(this.#up);
        schedule.drop(this.#down);
        this.#peer?.connections.delete(this.#crashed);
        this.#emit("close", { code, reason });
      }
      #emit(type: string, event: unknown): void { for (const listener of this.#listeners.get(type) ?? []) listener(event); }
      addEventListener(type: string, listener: (event: unknown) => void): void { this.#listeners.set(type, [...this.#listeners.get(type) ?? [], listener]); }
      send(data: string): void {
        if (!this.#open || page.dead) return;
        const { id, type, batch } = parse<{ readonly id: number; readonly type: string; readonly batch?: unknown }>(data);
        if (type === "submit") this.#submits.set(id, { batch: JSON.stringify(batch), barred: false });
        schedule.add({ name: `${writer.name}'s ${type} arrives`, channel: this.#up, run: () => {
          const submit = this.#submits.get(id);
          if (submit !== undefined) submit.barred = writer.readOnly;
          this.#server!.message(data);
        }, faults: this.#breaks });
      }
      close(): void {
        if (!this.#open) return;
        this.#end(1000);
        this.#hangUp();
      }
    };
  }

  // The writers.

  #store(page: Page, writer: Writer): CheckpointStore {
    const { schedule } = this;
    let saving = 0, closed = false;
    const channel = {};
    const release = () => { if (closed && saving === 0 && writer.page === page) this.#leave(writer); };
    return {
      load: () => Promise.resolve(parse<unknown>(writer.saved)),
      save: (checkpoint) => new Promise<void>((resolve, reject) => {
        if (page.dead) return;
        const text = JSON.stringify(checkpoint);
        saving++;
        const end = (name: string, run: () => void): Outcome => ({ name, run: () => { if (page.dead) return; saving--; run(); release(); } });
        schedule.add({ ...end(`${writer.name} saves`, () => { writer.saved = text; resolve(); }), channel, faults: [
          end(`${writer.name} fails to save`, () => { this.#failed.add(writer); reject(new Error("The browser's storage failed")); }),
        ] });
      }),
      clear: () => Promise.resolve(),
      close() { closed = true; if (!page.dead) release(); },
    };
  }
  #openPage(writer: Writer): void {
    const page: Page = { client: undefined, dead: false };
    writer.page = page;
    const transport: SyncTransport = this.#connection === "WebSocket"
      ? createWebSocketTransport({ url: "ws://host/sync/board/socket", WebSocket: this.#socket(page, writer) })
      : createHttpTransport({ url: "http://host/sync/board", fetch: this.#fetch(page, writer) });
    connectSync(Board, { transport, store: this.#store(page, writer), push: this.#connection !== "HTTP", pushTimeout: 0 }).then((client) => {
      page.client = client;
      client.on("status", (status) => {
        if (status === "blocked") void client.rejectConflicting().catch(() => {});
      });
    }, (cause: unknown) => { if (!this.#failed.has(writer)) this.#problems.push(new Error(`${writer.name} cannot start`, { cause })); });
  }
  /** The page is gone, and its store is free for another one. */
  #leave(writer: Writer): void {
    const closed = !writer.page!.dead && !this.#failed.has(writer);
    writer.page = undefined;
    // What it had not saved is lost, unless the server has it. Closing the document saves it.
    const items = this.#disk.server.snapshot().data.items.values;
    const isKept = (item: string) => items.includes(item) || writer.saved.includes(`"${item}"`);
    const kept = writer.added.filter(isKept);
    // A claim that is gone was refused if there is another one.
    if (closed && (kept.length < writer.added.length || !(items.some(isClaim) || writer.claims.every(isKept)))) {
      this.#problems.push(new Error(`${writer.name} closed the document and lost an edit`));
    }
    writer.added.splice(0, writer.added.length, ...kept);
    writer.claims.splice(0, writer.claims.length, ...writer.claims.filter(isKept));
    this.schedule.add({ name: `${writer.name} opens the document again`, run: () => { this.#failed.delete(writer); this.#openPage(writer); } });
  }
  #edit(): Outcome | undefined {
    const [edit] = this.#edits;
    if (edit === undefined) return undefined;
    const writer = this.#writers[edit.by]!, client = writer.page?.client, name = `${writer.name} ${edit.name}`;
    if (edit.cleans) return { name: "the host cleans the document", run: () => {
      this.#edits.shift();
      const host = this.#host;
      host.handle.use("board", (server) => server.clean()).catch((cause: unknown) => {
        if (!host.dead && !this.#failed.has("host")) this.#problems.push(new Error("The cleaning failed", { cause }));
      });
    } };
    const { readOnly } = edit;
    if (readOnly !== undefined) return { name, run: () => {
      this.#edits.shift();
      writer.readOnly = readOnly;
      const host = this.#host;
      host.handle.reauthorize().catch((cause: unknown) => { if (!host.dead) this.#problems.push(new Error("reauthorize() failed", { cause })); });
    } };
    if (client === undefined || client.status === "closed" || client.status === "failed" || client.doc.replayConflict !== null || client.doc.readOnly) return undefined;
    return { name, run: () => {
      this.#edits.shift();
      edit.run?.(client.doc.state.items);
      if (edit.claims) this.#claim(writer, client);
      if (edit.adds !== undefined) this.#added(writer, client, edit.adds, writer.added);
    } };
  }
  /** Usually, a writer hears that it may only read before it may edit again. */
  #isEarly(): boolean {
    const [edit] = this.#edits;
    return edit?.readOnly === false && this.#writers[edit.by]!.page?.client?.readOnly !== true;
  }
  #claim(writer: Writer, client: Client): void {
    const { batch, settled } = client.doc.act(actions.claim, writer.name), item = `claim of ${writer.name}`;
    if (batch === undefined) return; // It saw the other one's.
    this.#added(writer, client, item, writer.claims);
    void settled.then((outcome) => {
      const got = this.#disk.server.snapshot().data.items.values.includes(item), status = outcome?.status;
      // It is "transformed" when the host put it elsewhere, as it had an item that this writer did not.
      const known = got ? status === "accepted" || status === "transformed" : status === "rejected";
      if (status !== "unknown" && !known) this.#problems.push(new Error(`${writer.name} hears that its claim was ${status}`));
    });
  }
  #added(writer: Writer, client: Client, item: string, to: string[]): void {
    to.push(item);
    client.flushLocal().then(() => {
      if (!writer.saved.includes(`"${item}"`)) this.#problems.push(new Error(`flushLocal() resolved before ${item} was saved`));
    }, () => {});
  }

  /** What can happen next: first what usually does. */
  next(eager: boolean): { readonly usual: Happening | undefined; readonly others: readonly Outcome[] } {
    const { schedule } = this;
    const edit = this.#edit(), early = this.#isEarly(), edits = edit === undefined || early ? [] : [edit];
    const stops: Outcome[] = [{ name: "the host crashes", run: () => { this.#crash(false); } }], reloads: Outcome[] = [];
    if (this.#host.landing !== undefined) stops.push({ name: "the host crashes just after saving", run: () => { this.#crash(true); } });
    for (const writer of this.#writers) {
      const { page } = writer, client = page?.client;
      if (page === undefined || client === undefined || client.status === "closed") continue;
      const close = { name: `${writer.name} closes the document`, run: () => { client.close(); } };
      if (client.status === "failed") { reloads.push(close); continue; }
      stops.push(close, { name: `${writer.name}'s tab ends`, run: () => {
        page.dead = true;
        client.close(); // Stops its timers; its store and network ignore the rest.
        this.#leave(writer);
      } });
    }
    const [usual, ...rest]: Happening[] = [
      ...(eager ? edits : []), ...schedule.ready(false), ...(eager ? [] : edits), ...schedule.ready(true), ...reloads, ...schedule.timers(false),
    ];
    return { usual, others: [...(usual?.faults ?? []), ...rest, ...(edit !== undefined && early ? [edit] : []), ...schedule.timers(true), ...stops] };
  }

  /** Checks what holds after every step. */
  check(): void {
    if (this.#problems.length > 0) throw this.#problems[0]!;
    const saved = readServerSequence(this.#disk.server);
    assert.ok(this.#disk.server.snapshot().data.items.values.filter(isClaim).length <= 1, "only one claim gets it");
    for (const writer of this.#writers) {
      const client = writer.page?.client;
      if (client === undefined || client.status === "closed") continue;
      const { name, clientId } = writer;
      if (client.status === "failed" && !this.#failed.has(writer)) throw new Error(`${name} failed`, { cause: client.error });
      assert.notEqual(client.status, "gap");
      const progress = readClientProgress(client.doc);
      assert.ok(progress.serverSeq <= saved, `${name} received a commit that the host had not saved`);
      const items = client.doc.state.items.toArray();
      // While an edit conflicts, the view leaves out the ones from it on.
      if (client.doc.replayConflict === null) for (const item of writer.added) assert.equal(items.filter((each) => each === item).length, 1, `${name} sees its own ${item} once`);
      if (client.status === "idle" && progress.nextPendingBatch === undefined) {
        assert.ok(this.#disk.lastSeq(clientId) >= progress.lastLocalSeq, `${name} is idle, but the host did not save all its edits`);
      }
    }
  }
  /** Whether every edit was made and everyone has them all. */
  done(): boolean {
    if (this.#edits.length > 0 || this.schedule.ready(false).length > 0 || this.schedule.ready(true).length > 0) return false;
    const { items } = this.#disk.server.snapshot().data;
    return this.#writers.every(({ page }) => page?.client?.status === "idle" && !page.client.readOnly &&
      page.client.push === (this.#connection === "HTTP" ? "off" : "open") &&
      readClientProgress(page.client.doc).nextPendingBatch === undefined &&
      JSON.stringify(page.client.doc.state.items.toArray()) === JSON.stringify(items.values));
  }
  /** Checks what holds at the end of a run. */
  end(): void {
    const { values } = this.#disk.server.snapshot().data.items;
    const added = this.#writers.flatMap((writer) => writer.added);
    assert.deepEqual(values.filter((item) => !isClaim(item) && item !== REMOVED).sort(), added.sort(), "every edit is there once");
    if (this.#writers.some(({ claims }) => claims.length > 0)) assert.ok(values.some(isClaim), "someone gets it");
    for (const { added: own } of this.#writers) assert.deepEqual(values.filter((item) => own.includes(item)), own, "in the order in which its writer made them");
  }
  stop(): void { for (const { page } of this.#writers) if (page !== undefined) { page.dead = true; page.client?.close(); } }
}

/** Every run of `scenario` that departs from the usual order at most `departures` times. */
async function check(connection: Connection, scenario: Scenario, departures: number): Promise<number> {
  const start = beginning(scenario);
  let runs = 0;
  for (const choices of everyRun()) {
    runs++;
    const world = new World(start, connection, scenario);
    ({ schedule } = world);
    try {
      // Usually, writers make all edits at once, or each one when nothing else goes on.
      const eager = choices.choose(2) === 1;
      for (let left = departures, steps = 0; ; steps++) {
        await settle();
        if (!choices.repeated) {
          world.check();
          if (world.done()) break;
        }
        assert.ok(steps < 400, "it goes on without end");
        const { usual, others } = world.next(eager);
        const choice = left === 0 ? 0 : choices.choose(others.length + 1);
        if (choice > 0) left--;
        const next = choice === 0 ? usual : others[choice - 1]!;
        assert.ok(next !== undefined, "nothing happens any more, but not everyone has every edit");
        world.steps.push(choice === 0 ? next.name : `* ${next.name}`);
        next.run();
      }
      world.end();
    } catch (cause) {
      throw new Error(`After:\n${world.steps.join("\n")}`, { cause });
    } finally { world.stop(); }
  }
  return runs;
}

const add = (by: 0 | 1, item: string): Edit => ({ by, name: `adds ${item}`, run: (items) => { items.push(item); }, adds: item });
/** After an item that the host refuses, it would need that one too. */
const first = (by: 0 | 1, item: string): Edit => ({ by, name: `adds ${item} at the start`, run: (items) => { items.insert(0, item); }, adds: item });
const claim = (by: 0 | 1): Edit => ({ by, name: "claims the item", claims: true });
const claims = [claim(0), claim(1), first(0, "a1")];
const scenarios: Readonly<Record<string, Scenario>> = {
  "edits by both": { edits: [add(0, "a1"), add(1, "b1"), add(0, "a2")] },
  "an edit that needs a refused one": { edits: [
    { by: 0, name: "adds an item that the host refuses, and changes it", run: (items) => { items.insert(0, REFUSED); items.set(0, "changed"); } },
    add(1, "b1"),
    first(0, "a1"),
  ] },
  // No edit follows: it would send a1 too, if that had been forgotten.
  "a change of access": { edits: [
    add(0, "a1"), { by: 0, name: "may only read", readOnly: true }, add(1, "b1"), { by: 0, name: "may edit again", readOnly: false },
  ] },
  "actions that only one can win": { edits: claims },
  "a short history": { edits: claims, maxHistory: 1 },
  // B adds its item after the one that A removes.
  "a cleaning": { items: [REMOVED], edits: [
    add(1, "b1"),
    { by: 0, name: "removes an item", run: (items) => { items.delete(0); } },
    { by: 0, name: "cleans", cleans: true },
  ] },
};

let schedule: Schedule;
describe("sync in every order", () => {
  const { setTimeout, clearTimeout } = globalThis;
  before(() => {
    Object.assign(globalThis, {
      setTimeout: (run: () => void, delay: number) => schedule.setTimer(run, delay),
      clearTimeout: (timer: number | undefined) => { schedule.clearTimer(timer); },
    });
  });
  after(() => { Object.assign(globalThis, { setTimeout, clearTimeout }); });

  const departures = process.env.EXHAUSTIVE === "all" ? 2 : 1;
  for (const connection of ["HTTP", "HTTP and events", "WebSocket"] as const) {
    for (const [name, scenario] of Object.entries(scenarios)) {
      it(`${connection}: ${name}`, async (t) => {
        const began = performance.now();
        const runs = await check(connection, scenario, departures);
        t.diagnostic(`${runs} runs in ${Math.round(performance.now() - began)} ms`);
      });
    }
  }
});
