import assert from "node:assert/strict";
import { test } from "node:test";

import { convertDocxBase64 } from "../src/convert";
import { docx, text } from "./docx";

const CHANGE = 'w:id="9" w:author="A" w:date="2026-01-01T00:00:00Z"';
const deleted = (words: string) => `<w:r><w:delText xml:space="preserve">${words}</w:delText></w:r>`;

type Node = { type: string; text?: string; marks?: { type: string }[]; content?: Node[] };
/** What a reader of the accepted text sees: the words not marked as deleted, anything else by its name. */
const liveIn = (node: Node): string[] =>
  node.marks?.some((mark) => mark.type === "trackDelete")
    ? []
    : node.content
      ? node.content.flatMap(liveIn)
      : [node.text ?? node.type];

test("nothing in a deletion comes back as live: not its note, its line break or its picture", async () => {
  const note = '<w:r><w:footnoteReference w:id="1"/></w:r>';
  const picture = '<w:r><w:pict><v:shape xmlns:v="urn:schemas-microsoft-com:vml" id="logo"/></w:pict></w:r>';
  const { json } = await convertDocxBase64(
    docx(
      `<w:p>${text("The fee is due")}<w:del ${CHANGE}>${deleted(" monthly")}${note}<w:r><w:br/></w:r>${picture}</w:del>${text(" on Closing.")}</w:p>`,
      { footnotes: `<w:footnote w:id="1"><w:p>${text("Old note.")}</w:p></w:footnote>` }
    )
  );

  assert.deepEqual(liveIn(json as Node), ["The fee is due", " on Closing."]);
});

test("moved text comes back as live once, where it was moved to", async () => {
  const moved = (way: "moveFrom" | "moveTo") => `<w:${way} ${CHANGE}>${text("The fee is due on Closing.")}</w:${way}>`;
  const { json } = await convertDocxBase64(
    docx(`<w:p>${moved("moveFrom")}</w:p><w:p>${text("Costs are shared. ")}${moved("moveTo")}</w:p>`)
  );

  assert.deepEqual(liveIn(json as Node), ["Costs are shared. ", "The fee is due on Closing."]);
});
