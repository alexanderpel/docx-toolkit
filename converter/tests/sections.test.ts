import assert from "node:assert/strict";
import { test } from "node:test";

import { convertDocxBase64 } from "../src/convert";
import { docx, text } from "./docx";

const element = (name: string, attributes?: Record<string, string>, elements?: unknown[]) => ({
  type: "element",
  name,
  ...(attributes ? { attributes } : {}),
  ...(elements ? { elements } : {}),
});

type Json = {
  attrs: { bodySectPr: unknown };
  content: { attrs: { paragraphProperties: { sectPr?: unknown } } }[];
};

// HERO reads from this shape where Word starts its footnotes again at 1 (its docxImport.test.ts holds the same).
test("a section's properties come as they stand in the file, its footnotes' restart with them", async () => {
  const xml =
    '<w:sectPr w:rsidR="00837281" w:rsidRPr="00F05A8F"><w:footnotePr><w:numRestart w:val="eachSect"/></w:footnotePr>' +
    '<w:endnotePr><w:numFmt w:val="decimal"/></w:endnotePr><w:pgSz w:w="11909" w:h="16834" w:code="9"/>' +
    '<w:pgMar w:top="1440" w:right="1440" w:bottom="1800" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>' +
    '<w:pgNumType w:start="1"/><w:cols w:space="720"/><w:noEndnote/></w:sectPr>';
  const { json } = await convertDocxBase64(
    docx(`<w:p><w:pPr>${xml}</w:pPr>${text("It has no branch.")}</w:p><w:p>${text("English law governs.")}</w:p>${xml}`)
  );

  const { attrs, content } = json as Json;
  const section = element("w:sectPr", { "w:rsidR": "00837281", "w:rsidRPr": "00F05A8F" }, [
    element("w:footnotePr", undefined, [element("w:numRestart", { "w:val": "eachSect" })]),
    element("w:endnotePr", undefined, [element("w:numFmt", { "w:val": "decimal" })]),
    element("w:pgSz", { "w:w": "11909", "w:h": "16834", "w:code": "9" }),
    element("w:pgMar", {
      "w:top": "1440",
      "w:right": "1440",
      "w:bottom": "1800",
      "w:left": "1440",
      "w:header": "720",
      "w:footer": "720",
      "w:gutter": "0",
    }),
    element("w:pgNumType", { "w:start": "1" }),
    element("w:cols", { "w:space": "720" }),
    element("w:noEndnote"),
  ]);
  assert.deepEqual(content[0].attrs.paragraphProperties.sectPr, section);
  assert.deepEqual(attrs.bodySectPr, section);
});
