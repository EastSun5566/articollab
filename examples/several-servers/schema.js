// @ts-check
import { defineDocument, list } from "@articollab/core";

/** The longest note, in code points. */
export const MAX_NOTE = 200;

/** @type {import("@articollab/core").PayloadSchema<string>} */
const note = { "~standard": { version: 1, vendor: "example", validate: (value) =>
  typeof value === "string" && value.trim() !== "" && Array.from(value).length <= MAX_NOTE
    ? { value } : { issues: [{ message: `Expected a note of 1 to ${MAX_NOTE} characters` }] } } };

/** A shared list of notes. */
export const Notes = defineDocument({ notes: list(note) });
