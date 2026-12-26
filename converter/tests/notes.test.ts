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

test("a note reads as in Word: its lines apart, its hyphens and signs kept, words moved out of it gone", async () => {
  const mark = (name: string) => `<w:r><w:${name}/></w:r>`;
  const moved = `<w:moveFrom w:id="9" w:author="A" w:date="2026-01-01T00:00:00Z">${text(" Old place.")}</w:moveFrom>`;
  const lines = [
    `<w:p>${mark("footnoteRef")}${text(" Banks &amp; funds may:")}${moved}</w:p>`,
    `<w:p>${text("(a)")}${mark("tab")}${text("use the term")}${mark("noBreakHyphen")}${text("out;")}${mark("br")}${text("(b) prepay.")}</w:p>`,
  ];
  const { footnotes } = await convertDocxBase64(
    docx(`<w:p>${text("The fee")}${reference("footnote", 2)}</w:p>`, {
      footnotes: `<w:footnote w:id="2">${lines.join("")}</w:footnote>`,
    })
  );

  assert.deepEqual(footnotes, { "2": "Banks & funds may:\n(a) use the term\u2011out;\n(b) prepay." });
});

type Node = { attrs?: Record<string, unknown>; content?: Node[] };
/** The marks the references say they have, in order. */
const marksIn = (node: Node): unknown[] => [
  ...(node.attrs?.customMarkFollows ? [node.attrs.customMark] : []),
  ...(node.content ?? []).flatMap(marksIn),
];
const marked = (kind: "footnote" | "endnote", id: number, mark: string) =>
  `<w:r><w:${kind}Reference w:customMarkFollows="1" w:id="${id}"/>${mark}</w:r>`;

test("the asterisk of Word's Symbol font comes back, as a note's mark", async () => {
  const asterisk = '<w:sym w:font="Symbol" w:char="F02A"/>';
  const { json, footnotes } = await convertDocxBase64(
    docx(`<w:p>${text("[is]/[is not]")}${marked("footnote", 2, asterisk)}${text(" resident")}</w:p>`, {
      footnotes: `<w:footnote w:id="2"><w:p><w:r>${asterisk}</w:r>${text(" Delete as applicable.")}</w:p></w:footnote>`,
    })
  );

  assert.deepEqual(marksIn(json as Node), ["*"]);
  assert.deepEqual(footnotes, { "2": "Delete as applicable." });
});

test("a note marked by hand says its mark, and its text comes without it", async () => {
  const words = (value: string) => `<w:t xml:space="preserve">${value}</w:t>`;
  const picture = '<w:pict><v:shape xmlns:v="urn:schemas-microsoft-com:vml" id="star"/></w:pict>';
  const written = (kind: "footnote" | "endnote", id: number, ...runs: string[]) =>
    `<w:${kind} w:id="${id}"><w:p>${runs.map(text).join("")}</w:p></w:${kind}>`;
  const { json, footnotes } = await convertDocxBase64(
    docx(
      `<w:p>${text("resident in [ ]")}${marked("footnote", 2, words("*,"))}${text(" a Lender")}${marked("footnote", 3, words("a"))}` +
        `${text(" or an Agent")}${marked("footnote", 4, words("a"))}${text(" at Closing")}${marked("endnote", 2, picture)}</w:p>`,
      {
        footnotes:
          written("footnote", 2, "*", " Insert the country.") +
          written("footnote", 3, "a", "Delete as applicable.") +
          // Not typed in front of the note: its first word only starts with the same letter.
          written("footnote", 4, "applicable to an Agent."),
        endnotes: written("endnote", 2, "To be agreed."),
      }
    )
  );

  assert.deepEqual(marksIn(json as Node), ["*", "a", "a", ""]);
  assert.deepEqual(footnotes, {
    "2": "Insert the country.",
    "3": "Delete as applicable.",
    "4": "applicable to an Agent.",
    "endnote-2": "To be agreed.",
  });
});
