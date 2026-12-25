import type { ServerCheck, ServerResolveContext } from "@articollab/core";
import { childrenOf, isFolder, isName, isWithin, uniqueName, type Shape, type TreeNode, type TreeOperation } from "./tree.js";

/**
 * What keeps the tree a tree. The actions keep to it, but an undo is a plain edit, and a modified
 * page can send any. The tree was valid before the batch, so only the nodes it changed can break it.
 * Not authorization.
 */
export const checks = {
  /** A node in a folder that is gone, or in a file; the same code as the actions'. */
  folderGone: {
    paths: ["nodes"],
    test({ after, changedKeys, reject }) {
      for (const id of changedKeys("nodes")) {
        const node = after.nodes.get(id);
        if (node !== undefined && !isFolder(after, node.parent)) reject({ name: node.name });
      }
    },
  },
  /** A folder moved below itself; the same code as the actions'. */
  insideItself: {
    paths: ["nodes"],
    test({ after, changedKeys, reject }) {
      for (const id of changedKeys("nodes")) {
        const node = after.nodes.get(id);
        if (node !== undefined && isWithin(after, node.parent, id)) reject({ name: node.name });
      }
    },
  },
  /** A deletion that leaves nodes behind, such as undoing a folder that others have put files in. */
  folderNotEmpty: {
    paths: ["nodes"],
    test({ after, before, changedKeys, reject }) {
      for (const id of changedKeys("nodes")) {
        if (!isFolder(after, id) && childrenOf(after, id).length > 0) reject({ name: before.nodes.get(id)?.name ?? id });
      }
    },
  },
} satisfies Record<string, ServerCheck<Shape>>;

/**
 * Gives a node a number where a plain edit leaves its name taken, as the actions do. A check would
 * refuse the edit, and a refused undo cannot be repeated: a deleted folder could not come back once
 * another has its name.
 */
export function resolveNames({ batch, state }: ServerResolveContext<Shape>): readonly TreeOperation[] {
  /** The nodes the batch writes, as it leaves them. */
  const written = new Map<string, TreeNode | undefined>();
  for (const operation of batch.operations) {
    const { key } = operation, node = written.has(key) ? written.get(key) : state.nodes.get(key);
    written.set(key, operation.type === "map/set" ? operation.value : operation.type === "map/delete" || node === undefined
      ? undefined : { ...node, ...operation.fields });
  }
  for (const [id, node] of written) {
    const was = state.nodes.get(id);
    if (was !== undefined && was.parent === node?.parent && was.name === node.name) written.delete(id); // Stays as it is.
  }
  const taken = new Map<string, Set<string>>();
  const renames: TreeOperation[] = [];
  for (const [id, node] of written) {
    if (node === undefined || !isName(node.name)) continue; // Deleted, or refused by the schema.
    let names = taken.get(node.parent);
    if (names === undefined) {
      const others = childrenOf(state, node.parent).filter((other) => !written.has(other));
      taken.set(node.parent, names = new Set(others.map((other) => state.nodes.get(other)!.name)));
    }
    const name = uniqueName(names, node.name);
    names.add(name);
    if (name !== node.name) renames.push({ type: "map/update", path: "nodes", key: id, fields: { name } });
  }
  return renames.length === 0 ? batch.operations : [...batch.operations, ...renames];
}
