// What an editor binding needs to know of a document besides its public API.
import { clientSchemas } from "./runtime.ts";
import type { CollectionSchema } from "./schema.ts";
import { RuntimeText } from "./text.ts";

/** The schema of the collection at `path`, or undefined when the document has none there. */
export function collectionSchema(document: object, path: string): CollectionSchema | undefined {
  const definition = clientSchemas.get(document)?.definition;
  return definition !== undefined && Object.hasOwn(definition, path) ? definition[path] : undefined;
}

/** An object that stands for a Text as it is now: the same one until the Text changes. */
export function textVersion(text: object): object {
  if (!(text instanceof RuntimeText)) throw new TypeError("Not a Text of a document");
  return text.state;
}
