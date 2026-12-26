import assert from "node:assert/strict";
import { test } from "node:test";

import { convertDocxBase64 } from "../src/convert";
import { docx, text } from "./docx";

const reference = (kind: "footnote" | "endnote", id: number) => `<w:r><w:${kind}Reference w:id="${id}"/></w:r>`;
/** A note as Word writes one: its number, then its text. */
const note = (kind: "footnote" | "endnote", id: number, words: string) =>
  `<w:${kind} w:id="${id}"><w:p><w:r><w:${kind}Ref/></w:r>${text(` ${words}`)}</w:p></w:${kind}>`;

test("a footnote and an endnote of one number each come back with their own text", async () => {
  const { footnotes } = await convertDocxBase64(
    docx(`<w:p>${text("The fee")}${reference("footnote", 2)}${text(" is due")}${reference("endnote", 2)}</w:p>`, {
      footnotes: note("footnote", 2, "In euros."),
      endnotes: note("endnote", 2, "See the tax paper."),
    })
  );

  assert.deepEqual(footnotes, { "2": "In euros.", "endnote-2": "See the tax paper." });
});

test("a note that opens with a figure keeps it; a number typed where Word's is missing is left out", async () => {
  const typed = `<w:footnote w:id="3"><w:p>${text("12 Please provide your tax number.")}</w:p></w:footnote>`;
  const { footnotes } = await convertDocxBase64(
    docx(`<w:p>${text("The fee")}${reference("footnote", 2)}${reference("footnote", 3)}</w:p>`, {
      footnotes: note("footnote", 2, "30 days after signing.") + typed,
    })
  );

  assert.deepEqual(footnotes, { "2": "30 days after signing.", "3": "Please provide your tax number." });
});
