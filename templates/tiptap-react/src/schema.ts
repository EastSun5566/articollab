import { defineDocument, text } from "@articollab/core";

/**
 * One shared note: a Text with the marks and paragraph attributes that Tiptap's StarterKit uses.
 * The browser and the server import the same schema.
 */
export const Note = defineDocument({
  body: text({
    marks: {
      bold: { expand: "after" }, italic: { expand: "after" }, strike: { expand: "after" }, underline: { expand: "after" },
      code: { expand: "after" }, link: { expand: "none" },
    },
    blocks: { heading: {}, list: {}, indent: {}, quote: {}, code: {} },
  }),
}, { version: 1 });

export type Shape = typeof Note.definition;
