// @ts-check
// Shared by the page, the server and the tests: no DOM and no network.
import { defineActions, defineDocument, defineIndex, map } from "@articollab/core";

/** The parent of top-level nodes. It is not a node itself. */
export const ROOT = "root";
const MAX_NAME_LENGTH = 100;

/** @typedef {"folder" | "file"} Kind */
/** `parent` is a folder's ID, or `ROOT`. @typedef {{ parent: string, kind: Kind, name: string }} TreeNode */

/** @returns {value is string} @param {unknown} value */
const isId = (value) => typeof value === "string" && value.length > 0 && value.length <= 100;
/** @returns {value is Kind} @param {unknown} value */
const isKind = (value) => value === "folder" || value === "file";
/** @returns {value is string} @param {unknown} value */
export const isName = (value) => typeof value === "string" && value === value.trim() && value.length > 0 &&
  value.length <= MAX_NAME_LENGTH && !value.includes("/");

const NAME_RULE = `a name needs 1–${MAX_NAME_LENGTH} characters, no "/" and no surrounding spaces`;

/**
 * A hand-written Standard Schema for an object with exactly these fields; Zod, Valibot or ArkType
 * schemas work the same way.
 * @template {Record<string, import("@articollab/core").JsonValue>} T
 * @param {{ [K in keyof T]: (value: unknown) => value is T[K] }} fields @param {string} message
 * @returns {import("@articollab/core").StandardSchemaV1<T>}
 */
function object(fields, message) {
  /** @type {ReadonlyMap<string, (value: unknown) => boolean>} */
  const checks = new Map(Object.entries(fields));
  /** @returns {input is T} @param {unknown} input */
  const accepts = (input) => {
    if (typeof input !== "object" || input === null) return false;
    const given = new Map(Object.entries(input));
    return given.size === checks.size && [...given].every(([name, value]) => checks.get(name)?.(value) === true);
  };
  return { "~standard": { version: 1, vendor: "articollab-file-tree",
    validate: (input) => accepts(input) ? { value: input } : { issues: [{ message }] } } };
}

/** Every node names its parent, so a move writes one field however much the folder holds. */
export const Tree = defineDocument({
  nodes: map(object({ parent: isId, kind: isKind, name: isName }, `A node has a parent, a kind and a name; ${NAME_RULE}`)),
});
/** @typedef {typeof Tree.definition} Shape */
/** A writer's `doc.state`, or the state in an action, a check or `server.write()`. @typedef {import("@articollab/core").DocumentState<Shape>} State */
/** @typedef {import("@articollab/core").DocumentOperation<Shape>} TreeOperation */

const names = new Intl.Collator(undefined, { numeric: true });
/** @type {import("@articollab/core").MapIndex<TreeNode>} */
const byParent = defineIndex({
  by: (node) => node.parent,
  compare: (a, b) => Number(a.kind === "file") - Number(b.kind === "file") || names.compare(a.name, b.name),
});

/** The IDs in a folder, folders first, then by name. @param {State} state @param {string} folder */
export function childrenOf(state, folder) {
  return state.nodes.group(byParent, folder);
}

/** @param {State} state @param {string} id */
export function isFolder(state, id) {
  return id === ROOT || state.nodes.get(id)?.kind === "folder";
}

/** Whether `id` is `ancestor` or lies below it. @param {State} state @param {string} id @param {string} ancestor */
export function isWithin(state, id, ancestor) {
  const seen = new Set();
  for (let at = /** @type {string | undefined} */ (id); at !== undefined; at = state.nodes.get(at)?.parent) {
    // Seen twice, it is a cycle: a page can hold one for a moment, until the server refuses an edit.
    if (at === ancestor || seen.has(at)) return true;
    if (at === ROOT) return false;
    seen.add(at);
  }
  return false;
}

/** "docs/notes.md", or undefined if the node or a folder above it is gone. @param {State} state @param {string} id */
export function pathOf(state, id) {
  const path = [], seen = new Set();
  for (let at = id; at !== ROOT;) {
    const node = state.nodes.get(at);
    if (node === undefined || seen.has(at)) return undefined;
    seen.add(at);
    path.unshift(node.name);
    at = node.parent;
  }
  return path.join("/");
}

/**
 * `name`, or the first of `name (2)`, `name (3)`… that is not taken. The number goes before the
 * extension. To keep within the length limit, the part before the extension is shortened, or the
 * whole name when the extension leaves no room for even one character.
 * @param {ReadonlySet<string>} taken @param {string} name
 */
export function uniqueName(taken, name) {
  if (!taken.has(name)) return name;
  const dot = name.lastIndexOf(".");
  const [base, extension] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  for (let n = 2; ; n++) {
    const number = ` (${n})`;
    const shortBase = shorten(base, MAX_NAME_LENGTH - number.length - extension.length);
    const candidate = shortBase === ""
      ? `${shorten(name, MAX_NAME_LENGTH - number.length)}${number}`
      : `${shortBase}${number}${extension}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** The start of `text` within `length` UTF-16 units, without splitting a character. @param {string} text @param {number} length */
function shorten(text, length) {
  let result = "";
  for (const character of text) {
    if (result.length + character.length > length) break;
    result += character;
  }
  return result;
}

/** `name`, or a free one like it, for the node `id` in a folder. @param {State} state @param {string} folder @param {string} id @param {string} name */
function freeName(state, folder, id, name) {
  return uniqueName(new Set(childrenOf(state, folder).filter((other) => other !== id)
    .map((other) => state.nodes.get(other)?.name ?? "")), name);
}

/** Puts a new node in a folder, inside an action or `server.write()`.
 * @param {State} state @param {{ id: string } & TreeNode} node */
export function addNode(state, { id, parent, kind, name }) {
  state.nodes.set(id, { parent, kind, name: freeName(state, parent, id, name) });
}

/**
 * What writers do to the tree. The page runs an action at once, and the server runs it again on the
 * tree as it has it then: a deletion takes what others have put in the folder since, and a name that
 * was taken meanwhile gets a number. `describeEdit()` puts the codes into words.
 */
export const actions = defineActions(Tree, {
  /** The page makes the ID: a random one made here would differ on the server. */
  createNode: {
    args: object({ id: isId, parent: isId, kind: isKind, name: isName }, `Not a new node: ${NAME_RULE}`),
    run(state, node, { refuse }) {
      if (state.nodes.has(node.id)) refuse("nodeExists", { name: node.name });
      if (!isFolder(state, node.parent)) refuse("folderGone", { name: node.name });
      addNode(state, node);
    },
  },
  moveNode: {
    args: object({ id: isId, parent: isId }, "Not a move"),
    run(state, { id, parent }, { refuse }) {
      const node = state.nodes.get(id) ?? refuse("nodeGone");
      if (!isFolder(state, parent)) refuse("folderGone", { name: node.name });
      if (isWithin(state, parent, id)) refuse("insideItself", { name: node.name });
      if (node.parent === parent) return;
      const name = freeName(state, parent, id, node.name);
      state.nodes.update(id, name === node.name ? { parent } : { parent, name });
    },
  },
  renameNode: {
    args: object({ id: isId, name: isName }, `Not a new name: ${NAME_RULE}`),
    run(state, { id, name }, { refuse }) {
      const node = state.nodes.get(id) ?? refuse("nodeGone", { name });
      const free = freeName(state, node.parent, id, name);
      if (free !== node.name) state.nodes.update(id, { name: free });
    },
  },
  /** Deletes a node and everything below it. */
  deleteNode: {
    args: object({ id: isId }, "Not a node to delete"),
    run(state, { id }) {
      if (!state.nodes.has(id)) return;
      const doomed = new Set([id]);
      for (const at of doomed) for (const child of childrenOf(state, at)) doomed.add(child);
      for (const at of doomed) state.nodes.delete(at);
    },
  },
});

/** @type {Readonly<Record<string, string>>} */
const DONE = { createNode: "created", moveNode: "moved", renameNode: "renamed" };
/** For each code an action refuses with, and each check in `policy.ts`. @type {Readonly<Record<string, string>>} */
const WHY = {
  nodeExists: "It is there already.",
  nodeGone: "Another writer deleted it.",
  folderGone: "The folder was deleted.",
  insideItself: "A folder cannot go inside itself.",
  folderNotEmpty: "Another writer put something in the folder.",
};

/** What to tell a writer about an edit that was refused, on the page or by the server.
 * @param {string | undefined} action The action's name; without one, the edit was an undo.
 * @param {import("@articollab/core").CommitReason} reason */
export function describeRefusal(action, { code, detail }) {
  const name = typeof detail === "object" && detail !== null && "name" in detail && isName(detail.name) ? `: “${detail.name}”` : "";
  return `Not ${DONE[action ?? ""] ?? "undone"}${name}. ${WHY[code] ?? "The server refused it."}`;
}

/** The name the last of the operations gives a node. @param {readonly TreeOperation[]} operations @param {string} id */
function nameGiven(operations, id) {
  const last = operations.findLast((operation) => operation.key === id && operation.type !== "map/delete" &&
    (operation.type === "map/set" || operation.fields.name !== undefined));
  const name = last?.type === "map/set" ? last.value.name : last?.type === "map/update" ? last.fields.name : undefined;
  return isName(name) ? name : undefined;
}

/**
 * What to tell this writer about an edit of its own that the server refused or changed.
 * @param {import("@articollab/core").TransformEvent<TreeOperation>} event
 * @returns {string[]}
 */
export function describeEdit({ batch, commit, reason }) {
  const action = batch.action?.name;
  if (reason !== undefined) return [describeRefusal(action, reason)];
  // An undo is a plain edit. The server refuses an update of a node that is gone without a reason.
  if (action === undefined && commit.operations.length === 0) return [describeRefusal(action, { code: "nodeGone" })];
  return [...new Set(commit.operations.map(({ key }) => key))].flatMap((id) => {
    const name = nameGiven(commit.operations, id), args = batch.action?.args;
    if (name === undefined || name === nameGiven(batch.operations, id)) return [];
    // The page had found the name taken, and the server did not.
    if (typeof args === "object" && args !== null && "name" in args && args.name === name) return [];
    return [`Renamed to “${name}”: the name was taken.`];
  });
}
