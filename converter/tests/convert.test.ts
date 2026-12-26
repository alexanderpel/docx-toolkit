import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { convertDocxBase64 } from "../src/convert";

test("a non-breaking space comes back as one, in the text and in a footnote", async () => {
  const { json, footnotes } = await convertDocxBase64(readFileSync(new URL("./nbsp.docx", import.meta.url), "base64"));

  assert.match(JSON.stringify(json), /Subject to Clause\u00A024, the Borrower shall pay\./);
  assert.deepEqual(footnotes, { "1": "Insert if paragraph\u00A0(f) is included." });
});
