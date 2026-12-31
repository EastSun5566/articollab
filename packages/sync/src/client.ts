import {
  createClient,
  decodeClientCheckpoint,
  decodeServerCommit,
  decodeSnapshot,
  type ClientBatch,
  type ClientCheckpoint,
  type ClientDocument,
  type DocumentOperation,
  type DocumentSnapshot,
  type DocumentSchema,
  type JsonValue,
  type SchemaShape,
  type ServerCommit,
} from "@articollab/core";
import {
  pauseClientEdits,
  readClientProgress,
  setReadOnly,
  isJsonObject,
  integerOption,
} from "@articollab/core/adapter";
import { READ_ONLY, SyncRequestError, WATERMARK_AHEAD } from "./errors.ts";
import { createPresence, type PresenceController, type SyncPresenceOptions, type SyncPresence } from "./presence.ts";
import type { CheckpointStore } from "./store.ts";

/**
 * The network operations a sync client needs. Each method resolves when the request completed;
 * a submission that resolves is not yet an acknowledgement. Throw an error with
 * `retryable: false` for failures that must not be retried, such as an authorization error.
 */
export interface SyncTransport {
  /** Opens a new writer session and returns its ID with an encoded snapshot, and `readOnly` for one that may not edit. */
  register(): Promise<{ readonly clientId: string; readonly snapshot: unknown; readonly readOnly?: boolean }>;
  /** May return catch-up after the supplied server sequence. Without a reply the client calls commitsSince. */
  submit(batch: ClientBatch, watermark?: number): Promise<void | { readonly commits: unknown; readonly readOnly: boolean }>;
  reject(batch: ClientBatch): Promise<void>;
  /**
   * Parsed JSON: the commits after `watermark`, or null when history no longer covers them. A
   * transport that hears the writer's access answers `{ commits, readOnly }` with them instead.
   */
  commitsSince(watermark: number): Promise<unknown>;
  /**
   * Optional, for after a history gap: the server's encoded snapshot and the last batch sequence it
   * processed from `clientId`. Without it, a gap stops the client.
   */
  resume?(clientId: string): Promise<{ readonly snapshot: unknown; readonly lastSeq: number }>;
  /**
   * Optional push channel: delivers commits after `watermark` as the server saves them until the
   * returned function closes it. Without it the client polls.
   */
  subscribe?(watermark: number, handlers: SyncSubscription): () => void;
  /** Optional presence: shares a writer's ephemeral state, or null to leave. Needed for `presence`. */
  publishPresence?(clientId: string, state: JsonValue | null): Promise<void>;
  /** Optional: releases a connection the transport holds. `close()` calls it; the transport is not used again. */
  close?(): void;
}

/** Callbacks a transport's push channel reports to. */
export interface SyncSubscription {
  /** The channel is connected. */
  onOpen(): void;
  /** Parsed JSON commits, normally the ones after the last delivered. */
  onCommits(commits: unknown): void;
  /** History no longer covers the watermark; the channel ends after this. */
  onGap(): void;
  /** Parsed JSON `{ clientId, state }`: one writer's presence, or its departure with a null state. */
  onPresence?(update: unknown): void;
  /** Parsed JSON `{ readOnly }`: whether this writer may only read now. */
  onAccess?(update: unknown): void;
  /** Any traffic, including heartbeats; proves the channel is alive. */
  onActivity(): void;
  /** The channel ended, with the reason when it failed. */
  onEnd(error?: unknown): void;
}

/** `"read-only"`: the writer has unsent edits, and may only read; without such edits it is `"idle"`. */
export type SyncStatus = "idle" | "syncing" | "retrying" | "blocked" | "read-only" | "gap" | "closed" | "failed";

/** The push channel: closed, opening, or delivering commits (polling pauses while open). */
export type SyncPushState = "off" | "connecting" | "open";

export interface SyncRetryOptions {
  /** Delay before the first retry, in milliseconds. Default 500. */
  readonly initialDelay?: number;
  /** Upper bound for the exponentially growing delay, in milliseconds. Default 30000. */
  readonly maxDelay?: number;
}

export interface ConnectSyncOptions<S extends SchemaShape, U = unknown> {
  readonly transport: SyncTransport;
  /**
   * Who writes, for the page's own run of an action: needed for `doc.act()` when the document
   * declares a `user`. It is never sent. The server uses the user that `authorize` returns.
   */
  readonly user?: U;
  /** Resume this writer. Without it, a new session is registered. */
  readonly checkpoint?: ClientCheckpoint<S>;
  /**
   * Persists the checkpoint after every local edit, before pending work is sent and after commits
   * are received. Saves run one at a time and always save the latest checkpoint.
   */
  readonly save?: (checkpoint: ClientCheckpoint<S>) => void | Promise<void>;
  /**
   * Loads, saves and closes this writer's checkpoint: a saved checkpoint is restored, otherwise a
   * session is registered. `close()` closes the store too. Not with `checkpoint` or `save`.
   */
  readonly store?: CheckpointStore;
  /** Milliseconds between catch-up polls while idle or blocked. Default 1000; 0 disables polling. */
  readonly pollInterval?: number;
  readonly retry?: SyncRetryOptions;
  /** Receive commits over the transport's push channel when it has one. Default true. */
  readonly push?: boolean;
  /** Milliseconds to open a push channel or wait for traffic once open. Default 45000; 0 disables both. */
  readonly pushTimeout?: number;
  /** Shares ephemeral per-writer state over the push channel; requires a transport with `publishPresence`. */
  readonly presence?: SyncPresenceOptions;
  /**
   * After a history gap, start again from the server's current document and replay the edits it has
   * not processed, in the same session, when the transport has `resume`. Default true; false stops
   * in "gap" instead.
   */
  readonly resume?: boolean;
}

export interface SyncClient<S extends SchemaShape> {
  readonly doc: ClientDocument<S>;
  readonly status: SyncStatus;
  /** Why the client failed, while `status` is "failed". */
  readonly error: unknown;
  /** The push channel's state; always "off" without push. */
  readonly push: SyncPushState;
  /** Whether the server lets this writer only read. Editing `doc` throws then; commits still arrive. */
  readonly readOnly: boolean;
  /** Catches up and submits pending work now; true when everything pending was acknowledged. */
  sync(): Promise<boolean>;
  /** Waits for local saves through the edits already made, without waiting for the network. Requires store or save. */
  flushLocal(): Promise<void>;
  /** Confirms cancellation of the pending batches that exist when it is called. */
  rejectPending(): Promise<boolean>;
  /**
   * Goes on after "blocked": cancels only the batches that cannot apply, of those pending when it is
   * called, and submits the others. True when everything pending was acknowledged, as for `sync()`.
   */
  rejectConflicting(): Promise<boolean>;
  /** After a history gap with no pending work, registers a new session and closes this client. */
  restartFromSnapshot(): Promise<SyncClient<S>>;
  on(event: "status", listener: (status: SyncStatus) => void): () => void;
  on(event: "push", listener: (push: SyncPushState) => void): () => void;
  on(event: "readOnly", listener: (readOnly: boolean) => void): () => void;
  /** Stops sync immediately and attempts a final local save. Await flushLocal() first to confirm the save. */
  close(): void;
}

class ClosedSignal extends Error {}

/** A protocol violation or local failure: never retried. */
class SyncFailure extends Error {
  readonly retryable = false;
}

/** Runs every cleanup even if a callback or resource throws, including `throw undefined`. */
function finishCleanup(...steps: (() => void)[]): void {
  let first: { readonly cause: unknown } | undefined;
  for (const step of steps) {
    try { step(); } catch (cause) { first ??= { cause }; }
  }
  if (first !== undefined) throw first.cause;
}

/**
 * Decodes what the server holds now. Saved data may lack a collection the schema gained since, but a
 * server that lacks it still runs the old schema and would refuse edits to it.
 */
function decodeServerSnapshot<S extends SchemaShape>(schema: DocumentSchema<S>, input: unknown): DocumentSnapshot<S> {
  const snapshot = decodeSnapshot(schema, input);
  const { data } = input as { readonly data: object }; // oxlint-disable-line typescript/no-unsafe-type-assertion -- decodeSnapshot accepted it.
  const missing = Object.keys(snapshot.data).find((path) => !Object.hasOwn(data, path));
  if (missing !== undefined) throw new TypeError(`The server's document has no ${JSON.stringify(missing)}: deploy the server's schema first`);
  return snapshot;
}

/** Cancellation needs only the batch identity and operations. Keep action arguments local. */
function withoutAction({ action: _action, ...batch }: ClientBatch): ClientBatch {
  return batch;
}

function isRetryable(error: unknown): boolean {
  return !(error instanceof ClosedSignal) &&
    !(typeof error === "object" && error !== null && "retryable" in error && error.retryable === false);
}

/** A sync client with presence enabled. */
export interface PresenceSyncClient<S extends SchemaShape, P extends JsonValue = JsonValue> extends SyncClient<S> {
  readonly presence: SyncPresence<P>;
}

/**
 * Creates or restores a document and keeps it synchronized through `transport`.
 * The client owns the document's `onBatch`: local edits are scheduled for submission automatically.
 * If startup fails, calls `close()` on the supplied store and transport and rejects with the startup error.
 */
export function connectSync<S extends SchemaShape, P extends JsonValue = JsonValue, U = unknown>(
  schema: DocumentSchema<S, U>,
  options: ConnectSyncOptions<S, U> & { readonly presence: SyncPresenceOptions<P> }
): Promise<PresenceSyncClient<S, P>>;
export function connectSync<S extends SchemaShape, U = unknown>(
  schema: DocumentSchema<S, U>,
  options: ConnectSyncOptions<S, U>
): Promise<SyncClient<S>>;
export async function connectSync<S extends SchemaShape, U = unknown>(
  schema: DocumentSchema<S, U>,
  options: ConnectSyncOptions<S, U>
): Promise<SyncClient<S>> {
  try {
    return await start(schema, options);
  } catch (cause) {
    try { options.store?.close(); } catch { /* Preserve the startup error. */ }
    try { options.transport.close?.(); } catch { /* Preserve the startup error. */ }
    throw cause;
  }
}

/** A replacement borrows the resources until its first save succeeds. */
interface RestartHandoff {
  check(): void;
  complete(): void;
}

async function start<S extends SchemaShape>(
  schema: DocumentSchema<S>,
  options: ConnectSyncOptions<S>,
  handoff?: RestartHandoff
): Promise<SyncClient<S>> {
  const { store } = options;
  if (store !== undefined && (options.checkpoint !== undefined || options.save !== undefined)) {
    throw new TypeError("store cannot be combined with checkpoint or save");
  }
  const pollInterval = integerOption(options.pollInterval ?? 1000, "pollInterval", 0);
  const initialDelay = integerOption(options.retry?.initialDelay ?? 500, "retry.initialDelay", 0);
  const maxDelay = integerOption(options.retry?.maxDelay ?? 30_000, "retry.maxDelay", 0);
  const pushTimeout = integerOption(options.pushTimeout ?? 45_000, "pushTimeout", 0);
  const { transport } = options;
  if (options.presence !== undefined && transport.publishPresence === undefined) {
    throw new TypeError("presence requires a transport with publishPresence");
  }
  const writes = options.user === undefined ? {} : { user: options.user };
  const save = store === undefined ? options.save : (checkpoint: ClientCheckpoint<S>) => store.save(checkpoint);
  let ownsStore = store !== undefined && handoff === undefined;
  let ownsTransport = handoff === undefined;
  let pendingHandoff = handoff;
  let disposed = false;
  let mayPublishPresence = true;
  const subscribe = options.push === false ? undefined : transport.subscribe?.bind(transport);

  let doc: ClientDocument<S> | undefined;
  let status: SyncStatus = "idle";
  let error: unknown;
  let running: Promise<boolean> | undefined;
  let restart: Promise<SyncClient<S>> | undefined;
  let rerun = false;
  let scheduled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let attempt = 0;
  /** `rejectConflicting()` cancels conflicting batches up to this one, also in later passes. */
  let rejectThrough = 0;
  let savedVersion = "";
  let lastStartedLocalSeq = 0;
  let writing = false;
  let saving: Promise<void> = Promise.resolve();
  const listeners = new Set<(status: SyncStatus) => void>();
  let push: SyncPushState = "off";
  let closePush: (() => void) | undefined;
  let pushToken = 0;
  let pushAttempt = 0;
  let pushRetry: ReturnType<typeof setTimeout> | undefined;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  const pushListeners = new Set<(push: SyncPushState) => void>();
  const accessListeners = new Set<(readOnly: boolean) => void>();
  /** How often the server said what this writer may do, so that an answer sent before is not taken for news. */
  let accessHeard = 0;

  const onBatch = (): void => {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (status === "closed" || status === "failed") return;
      // Save local edits now rather than when a pass gets to them: a pass may be waiting on the network.
      void persist().catch(() => {});
      if (status !== "gap" && restart === undefined) void sync().catch(() => {});
    });
  };
  let restored = options.checkpoint;
  if (store !== undefined && handoff === undefined) {
    const saved = await store.load();
    if (saved !== undefined) restored = decodeClientCheckpoint(schema, saved);
  }
  let clientId: string;
  let startsReadOnly = false;
  if (restored !== undefined) {
    clientId = restored.clientId;
    doc = createClient(schema, { clientId, checkpoint: restored, onBatch, ...writes });
  } else {
    handoff?.check();
    const registration = await transport.register();
    handoff?.check();
    clientId = registration.clientId;
    startsReadOnly = registration.readOnly === true;
    doc = createClient(schema, {
      clientId, snapshot: decodeServerSnapshot(schema, registration.snapshot), onBatch, ...writes,
    });
  }
  const document = doc;
  if (startsReadOnly) setReadOnly(document, true);
  const presence: PresenceController<JsonValue> | undefined = options.presence === undefined ? undefined :
    createPresence(options.presence, clientId, (state) =>
      mayPublishPresence && (state === null || (!disposed && status !== "failed"))
        ? transport.publishPresence!(clientId, state) : Promise.resolve());

  function notifyStatus(next: SyncStatus): void {
    let thrown: { readonly cause: unknown } | undefined;
    for (const listener of [...listeners]) {
      if (status !== next) break;
      try { listener(next); } catch (cause) { thrown ??= { cause }; }
    }
    if (thrown !== undefined) throw thrown.cause;
  }
  function setStatus(next: Exclude<SyncStatus, "closed">): void {
    if (status === next || status === "closed" || status === "failed") return;
    status = next;
    if (next === "failed") {
      // Cleanup and notification must not replace the failure stored by fail().
      try { finishCleanup(shutdownPush, () => { presence?.close(); }, () => { notifyStatus(next); }); }
      catch { /* The original failure remains available as client.error. */ }
      return;
    }
    if (next === "gap") shutdownPush();
    // A listener failure is an application bug, not a network condition: never retry it.
    try { notifyStatus(next); }
    catch (cause) { fail(new SyncFailure("A status listener threw", { cause })); }
  }
  /** Nothing is being sent, or it has to wait: commits still arrive, by push or polling. */
  function receiving(): boolean { return status === "idle" || status === "blocked" || status === "read-only"; }
  /** Takes what the server said about this writer's access; whether that is news. */
  function setAccess(readOnly: boolean): boolean {
    accessHeard++;
    if (document.readOnly === readOnly) return false;
    setReadOnly(document, readOnly);
    let thrown: { readonly cause: unknown } | undefined;
    for (const listener of [...accessListeners]) {
      if (document.readOnly !== readOnly) break;
      try { listener(readOnly); } catch (cause) { thrown ??= { cause }; }
    }
    if (thrown !== undefined) throw new SyncFailure("A readOnly listener threw", thrown);
    usable(); // A listener may have closed the client.
    return true;
  }
  function decodeAccess(input: unknown): boolean {
    if (!isJsonObject(input) || typeof input.readOnly !== "boolean") throw new SyncFailure("Invalid access");
    return input.readOnly;
  }
  function clearTimer(): void {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  }
  function fail(cause: unknown): never {
    usable(); // Late failures cannot replace a terminal state or its first error.
    error = cause;
    clearTimer();
    setStatus("failed");
    throw error;
  }
  function usable(): void {
    if (status === "closed") throw new ClosedSignal("Sync client is closed");
    if (status === "failed") throw error;
    pendingHandoff?.check();
  }
  function schedule(delay: number): void {
    usable();
    clearTimer();
    timer = setTimeout(() => { timer = undefined; void sync().catch(() => {}); }, delay);
  }

  /**
   * Saves when pending work or the watermark changed since the last save. Saves run one at a time and
   * each reads the checkpoint when it starts, so an older checkpoint never overwrites a newer one.
   */
  function persist(): Promise<void> {
    try { usable(); } catch (cause) { return Promise.reject(cause); }
    if (save === undefined) return Promise.resolve();
    const next = saving.then(async () => {
      usable();
      const { lastLocalSeq, serverSeq } = readClientProgress(document);
      const version = `${lastLocalSeq}:${serverSeq}`;
      if (version === savedVersion) return;
      const checkpoint = document.checkpoint();
      lastStartedLocalSeq = lastLocalSeq;
      writing = true;
      try { await save(checkpoint); }
      catch (cause) { fail(cause); }
      finally { writing = false; }
      usable();
      savedVersion = version;
    });
    saving = next.catch(() => {});
    return next;
  }

  /** Capture before close listeners run. A write already started covers its own edits. */
  function finalCheckpoint(): ClientCheckpoint<S> | undefined {
    if (save === undefined || !ownsTransport || status === "failed") return undefined;
    try {
      if (readClientProgress(document).lastLocalSeq > lastStartedLocalSeq) return document.checkpoint();
    } catch { /* A transaction in progress cannot be checkpointed. Still release the resources. */ }
    return undefined;
  }

  function closePersistence(final: ClientCheckpoint<S> | undefined, closeStore: boolean): void {
    const release = () => { if (closeStore) store?.close(); };
    if (final !== undefined && save !== undefined) {
      // Queued passes stop at usable(). Only the frozen draft may follow an active write.
      if (writing) {
        void saving.then(() => save(final)).finally(release).catch(() => {});
        return;
      }
      // Start the write during pagehide. Stores finish started operations before unlocking.
      try { void Promise.resolve(save(final)).catch(() => {}); }
      catch { /* Only flushLocal() can report a save failure to the caller. */ }
    }
    release();
  }

  /** Applies every missing commit in order; false when history no longer covers the watermark. */
  async function catchUp(): Promise<boolean> {
    usable();
    const watermark = readClientProgress(document).serverSeq;
    const heard = accessHeard;
    return applyCatchUp(await transport.commitsSince(watermark), watermark, heard);
  }

  async function applyCatchUp(input: unknown, watermark: number, heard: number): Promise<boolean> {
    usable();
    if (isJsonObject(input)) {
      const readOnly = decodeAccess(input);
      if (heard === accessHeard) setAccess(readOnly);
      input = input.commits;
    }
    if (input === null) return resume();
    const commits = decodeCommits(input);
    // Validate the whole response before applying any of it; never reorder or skip.
    for (const [index, commit] of commits.entries()) {
      if (commit.serverSeq !== watermark + index + 1) throw new SyncFailure("Catch-up commits must be consecutive");
    }
    apply(commits);
    await persist();
    return true;
  }

  /**
   * After a history gap: rebases onto the server's snapshot, keeping the edits it has not processed.
   * False, so the client stops in "gap", without `resume` or when the server refuses or no longer
   * knows this session.
   */
  async function resume(): Promise<boolean> {
    if (options.resume === false || transport.resume === undefined) return false;
    let answer: { readonly snapshot: unknown; readonly lastSeq: number };
    try { answer = await transport.resume(clientId); }
    catch (cause) { if (isRetryable(cause)) throw cause; usable(); return false; }
    usable();
    let snapshot: DocumentSnapshot<S>;
    try { snapshot = decodeServerSnapshot(schema, answer.snapshot); }
    catch (cause) { throw new SyncFailure("Invalid resume snapshot", { cause }); }
    // A server behind this writer was rolled back: as for catch-up, keep everything and stop.
    if (snapshot.serverSeq < readClientProgress(document).serverSeq) throw new SyncRequestError(409, WATERMARK_AHEAD);
    try { document.rebase(snapshot, answer.lastSeq); }
    catch (cause) { throw new SyncFailure("Could not rebase onto the server's snapshot", { cause }); }
    await persist();
    return true;
  }

  function decodeCommits(input: unknown): ServerCommit<DocumentOperation<S>>[] {
    if (!Array.isArray(input)) throw new SyncFailure("Expected a commit array");
    try { return input.map((entry) => decodeServerCommit(schema, entry)); }
    catch (cause) { throw new SyncFailure("Invalid commit", { cause }); }
  }

  function apply(commits: readonly ServerCommit<DocumentOperation<S>>[]): void {
    for (const commit of commits) {
      usable();
      // The commit is applied before listeners run, so a listener bug cannot be retried away.
      try { document.receive(commit); }
      catch (cause) { throw new SyncFailure("A document listener or observer threw", { cause }); }
    }
  }

  /** Applies pushed commits that continue the watermark; anything else falls back to catch-up. */
  async function applyPushed(input: unknown): Promise<boolean> {
    try {
      usable();
      if (status === "gap") return false;
      const watermark = readClientProgress(document).serverSeq;
      // Duplicates and commits a pass already received are ignored.
      const commits = decodeCommits(input).filter((commit) => commit.serverSeq > watermark);
      if (commits.length === 0) return true;
      if (!commits.every((commit, index) => commit.serverSeq === watermark + index + 1)) return await runSync();
      apply(commits);
      await persist();
      // A scheduled retry keeps its backoff; otherwise acknowledged work may unblock the next batch.
      if (status !== "retrying" && readClientProgress(document).nextPendingBatch !== undefined) return await runSync();
      return true;
    } catch (cause) {
      if (cause instanceof ClosedSignal) return false;
      return fail(cause);
    }
  }

  function setPush(next: SyncPushState): void {
    if (push === next) return;
    push = next;
    let thrown: { readonly cause: unknown } | undefined;
    for (const listener of [...pushListeners]) {
      if (push !== next) break;
      try { listener(next); } catch (cause) { thrown ??= { cause }; }
    }
    if (thrown !== undefined && status !== "failed") {
      if (status === "closed") throw thrown.cause;
      fail(new SyncFailure("A push listener threw", thrown));
    }
  }
  function armWatchdog(): void {
    if (watchdog !== undefined) clearTimeout(watchdog);
    watchdog = pushTimeout === 0 ? undefined : setTimeout(() => { watchdog = undefined; lostPush(); }, pushTimeout);
  }
  /** Closes the channel and ignores anything its handlers report afterwards. */
  function dropPush(): void {
    pushToken++;
    const close = closePush;
    closePush = undefined;
    if (watchdog !== undefined) clearTimeout(watchdog);
    watchdog = undefined;
    finishCleanup(
      () => { close?.(); },
      () => { presence?.closed(); },
      () => { setPush("off"); },
    );
  }
  function shutdownPush(): void {
    if (pushRetry !== undefined) clearTimeout(pushRetry);
    pushRetry = undefined;
    dropPush();
  }
  /** Terminal push errors fail the client; a lost channel catches up and reconnects after backoff. */
  function lostPush(cause?: unknown): void {
    try {
      usable();
      if (cause !== undefined && !isRetryable(cause)) fail(cause);
      dropPush();
      usable();
      const delay = Math.min(maxDelay, initialDelay * 2 ** pushAttempt);
      pushAttempt = Math.min(pushAttempt + 1, 52);
      pushRetry = setTimeout(() => {
        pushRetry = undefined;
        try { ensurePush(); } catch (failure) { lostPush(failure); }
      }, delay / 2 + Math.random() * (delay / 2));
      if (receiving()) void sync().catch(() => {});
    } catch (failure) {
      if (failure instanceof ClosedSignal) return;
      // Push/timer callbacks have no promise to reject; expose the stored failure instead.
      try { fail(failure); } catch { /* The first failure remains available as client.error. */ }
    }
  }
  function ensurePush(): void {
    if (subscribe === undefined || closePush !== undefined || pushRetry !== undefined) return;
    if (!receiving()) return;
    const token = ++pushToken;
    const current = () => token === pushToken;
    setPush("connecting");
    usable();
    const close = subscribe(readClientProgress(document).serverSeq, {
      onOpen() {
        if (!current()) return;
        pushAttempt = 0;
        presence?.opened();
        setPush("open");
        if (!current()) return;
        armWatchdog();
        if (receiving()) clearTimer(); // Push replaces polling.
      },
      onActivity() { if (current() && push === "open") armWatchdog(); },
      onPresence(update) {
        if (!current()) return;
        if (push === "open") armWatchdog();
        presence?.received(update);
      },
      onAccess(update) {
        if (!current()) return;
        if (push === "open") armWatchdog();
        try {
          // Unsent edits go now, or their status says why they wait. A scheduled retry does it itself.
          if (setAccess(decodeAccess(update)) && receiving() && readClientProgress(document).nextPendingBatch !== undefined) {
            void sync().catch(() => {});
          }
        } catch (failure) { if (current()) lostPush(failure); }
      },
      onCommits(input) {
        if (!current()) return;
        if (push === "open") armWatchdog();
        void exclusive(() => applyPushed(input)).catch(() => {});
      },
      onGap() {
        if (!current()) return;
        dropPush();
        void sync().catch(() => {}); // Catch-up confirms the gap before reporting it.
      },
      onEnd(cause) { if (current()) lostPush(cause); },
    });
    // A transport may report synchronously; keep the channel only while it is current.
    if (!current()) { close(); return; }
    closePush = close;
    if (push === "connecting") armWatchdog();
  }
  /** Polls only while no push channel is open. */
  function afterPass(): void {
    usable();
    if (!receiving()) return;
    ensurePush();
    usable();
    if (pollInterval > 0 && push !== "open") schedule(pollInterval);
  }

  async function pass(): Promise<boolean> {
    usable();
    setStatus("syncing");
    await persist();
    if (!(await catchUp())) { clearTimer(); setStatus("gap"); return false; }
    while (true) {
      usable();
      const batch = readClientProgress(document).nextPendingBatch;
      // Work created before this check is sent by this pass; only later work needs a rerun.
      if (batch === undefined) { rerun = false; setStatus("idle"); return true; }
      // Batches before the conflicting one still replay; send them, then wait or cancel it.
      const conflicts = document.replayConflict?.batch.seq === batch.seq;
      const rejects = conflicts && batch.seq <= rejectThrough;
      if (document.readOnly && !rejects) { setStatus("read-only"); return false; }
      if (conflicts && !rejects) { setStatus("blocked"); return false; }
      await persist();
      usable();
      const heard = accessHeard;
      const watermark = readClientProgress(document).serverSeq;
      let reply: unknown;
      try {
        if (rejects) await transport.reject(withoutAction(batch));
        else reply = await transport.submit(batch, watermark);
      } catch (cause) {
        usable();
        if (!(cause instanceof SyncRequestError) || cause.code !== READ_ONLY) throw cause;
        // Unless the server said otherwise since it refused: then the batch is sent again.
        if (heard === accessHeard) setAccess(true);
        continue;
      }
      const caughtUp = reply === undefined ? await catchUp() : await applyCatchUp(reply, watermark, heard);
      if (!caughtUp) { clearTimer(); setStatus("gap"); return false; }
      if (readClientProgress(document).nextPendingBatch?.seq === batch.seq) {
        throw new SyncFailure("Submission completed without acknowledging the pending batch");
      }
    }
  }

  /** Runs `work` after any running pass; callers that join share its promise. */
  function exclusive(work: () => Promise<boolean>): Promise<boolean> {
    const previous = running;
    let current: Promise<boolean> | undefined;
    current = (async () => {
      try {
        if (previous !== undefined) await previous.catch(() => {});
        usable();
        return await work();
      } catch (cause) {
        if (cause instanceof ClosedSignal) return false;
        throw cause;
      } finally {
        // Cleared before callers resume, so a later sync() never joins a finished pass.
        if (running === current) running = undefined;
        // A sync() that joined after the final pending check would otherwise be lost. A retry
        // already scheduled will send that work; rerunning now would bypass the backoff.
        // So would news of its access that came after the pass decided to wait.
        const outdated = (status === "blocked" || status === "read-only") && settled() !== status;
        // The retry may have come while a pushed commit was being saved. Then nothing else would.
        const due = status === "retrying" && timer === undefined;
        if (rerun && (status === "idle" || outdated || due)) { rerun = false; onBatch(); }
      }
    })();
    running = current;
    return current;
  }

  async function runSync(): Promise<boolean> {
    try {
      let done: boolean;
      do { rerun = false; done = await pass(); } while (done && rerun);
      attempt = 0;
      afterPass();
      return done;
    } catch (cause) {
      if (status === "closed" || cause instanceof ClosedSignal) return false;
      if (status === "failed" || !isRetryable(cause)) fail(cause);
      // Transport errors leave the outcome unknown; the next pass catches up before resending.
      const delay = Math.min(maxDelay, initialDelay * 2 ** attempt);
      attempt = Math.min(attempt + 1, 52);
      setStatus("retrying");
      schedule(delay / 2 + Math.random() * (delay / 2));
      return false;
    }
  }

  function sync(): Promise<boolean> {
    try { usable(); requireNoRestart(); } catch (cause) { return Promise.reject(cause); }
    if (running !== undefined) { rerun = true; return running; }
    clearTimer();
    return exclusive(runSync);
  }

  /** Why pending work waits, if it does. */
  function settled(): "idle" | "blocked" | "read-only" {
    if (document.readOnly && readClientProgress(document).nextPendingBatch !== undefined) return "read-only";
    return document.replayConflict === null ? "idle" : "blocked";
  }

  async function rejectPending(): Promise<boolean> {
    usable();
    requireNoRestart();
    const cutoff = readClientProgress(document).lastLocalSeq;
    clearTimer();
    return exclusive(async () => {
      try {
        setStatus("syncing");
        await persist();
        if (!(await catchUp())) { setStatus("gap"); return false; }
        while (true) {
          usable();
          const batch = readClientProgress(document).nextPendingBatch;
          if (batch === undefined || batch.seq > cutoff) break;
          await transport.reject(withoutAction(batch));
          usable();
          if (!(await catchUp())) { setStatus("gap"); return false; }
          if (readClientProgress(document).nextPendingBatch?.seq === batch.seq) {
            throw new SyncFailure("Rejection completed without acknowledging the pending batch");
          }
        }
        const next = settled();
        setStatus(next);
        usable();
        // Send later batches when possible. A writer that has to wait still needs to receive commits.
        if (next === "idle" && readClientProgress(document).nextPendingBatch !== undefined) rerun = true;
        else afterPass();
        return true;
      } catch (cause) {
        if (status === "closed" || cause instanceof ClosedSignal) return false;
        if (status === "failed" || !isRetryable(cause)) fail(cause);
        // A transport error leaves the outcome unknown; the caller may retry rejectPending().
        setStatus(settled());
        afterPass();
        throw cause;
      }
    });
  }

  function rejectConflicting(): Promise<boolean> {
    try {
      usable();
      requireNoRestart();
      rejectThrough = readClientProgress(document).lastLocalSeq;
    } catch (cause) { return Promise.reject(cause); }
    clearTimer();
    return exclusive(runSync);
  }

  function requireNoRestart(): void {
    if (restart !== undefined) throw new Error("A sync restart is in progress");
  }

  function checkRestart(): void {
    if (status === "closed") throw new ClosedSignal("Sync client is closed");
    if (status !== "gap") throw new Error("restartFromSnapshot() requires a history gap");
    if (readClientProgress(document).nextPendingBatch !== undefined) {
      throw new Error("restartFromSnapshot() would discard pending work; preserve the checkpoint instead");
    }
  }

  async function replace(): Promise<SyncClient<S>> {
    checkRestart();
    const resumeEdits = pauseClientEdits(document);
    try {
      // A gap listener may start this while the pass that reported the gap is still finishing.
      await running;
      await saving;
      usable();
      checkRestart();
      const { checkpoint: _previous, ...rest } = options;
      return await start(schema, rest, {
        check() { usable(); checkRestart(); },
        complete() {
          ownsStore = false;
          ownsTransport = false;
          try { client.close(); } catch { /* The successful handoff must still return the new client. */ }
        },
      });
    } catch (cause) {
      usable();
      throw cause;
    } finally {
      resumeEdits();
    }
  }

  const client: SyncClient<S> & { presence?: SyncPresence } = {
    ...(presence === undefined ? {} : { presence: presence.api }),
    doc: document,
    get status() { return status; },
    get error() { return error; },
    get push() { return push; },
    get readOnly() { return document.readOnly; },
    sync,
    async flushLocal() {
      usable();
      requireNoRestart();
      if (save === undefined) throw new Error("flushLocal() requires a store or save callback");
      await persist();
    },
    rejectPending,
    rejectConflicting,
    restartFromSnapshot() {
      return restart ??= replace().finally(() => { restart = undefined; });
    },
    on(
      event: "status" | "push" | "readOnly",
      listener: ((status: SyncStatus) => void) | ((push: SyncPushState) => void) | ((readOnly: boolean) => void)
    ) {
      const sets = { status: listeners, push: pushListeners, readOnly: accessListeners };
      if (!Object.hasOwn(sets, event)) throw new Error(`Unknown event: ${event as string}`);
      // The overloads pair each event name with its listener type.
      const set = sets[event] as Set<typeof listener>;
      set.add(listener);
      return () => { set.delete(listener); };
    },
    close() {
      if (disposed) return;
      disposed = true;
      const final = finalCheckpoint();
      const notifyClosed = status !== "failed";
      if (notifyClosed) status = "closed";
      clearTimer();
      const closeStore = ownsStore, closeTransport = ownsTransport;
      ownsStore = false;
      ownsTransport = false;
      finishCleanup(
        shutdownPush,
        () => { presence?.close(); },
        () => { if (notifyClosed) notifyStatus("closed"); },
        () => { closePersistence(final, closeStore); },
        () => {
          mayPublishPresence = false;
          if (closeTransport) transport.close?.();
        },
      );
    },
  };

  await persist();
  if (pendingHandoff !== undefined) {
    pendingHandoff.check();
    ownsStore = store !== undefined;
    ownsTransport = true;
    pendingHandoff.complete();
    pendingHandoff = undefined;
  }
  if (readClientProgress(document).nextPendingBatch !== undefined) onBatch();
  else if (pollInterval > 0 || subscribe !== undefined) schedule(0);
  return client;
}
