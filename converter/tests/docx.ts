import { crc32 } from "node:zlib";

const OFFICE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PACKAGE = "http://schemas.openxmlformats.org/package/2006";
const WORD = "application/vnd.openxmlformats-officedocument.wordprocessingml";

/** A zip of these files, each stored as it is. */
const zip = (files: Record<string, string>) => {
  const stored: Buffer[] = [];
  const directory: Buffer[] = [];
  let at = 0;
  for (const [path, text] of Object.entries(files)) {
    const name = Buffer.from(path);
    const data = Buffer.from(text);
    const head = Buffer.alloc(26);
    head.writeUInt32LE(crc32(data), 10);
    head.writeUInt32LE(data.length, 14);
    head.writeUInt32LE(data.length, 18);
    head.writeUInt16LE(name.length, 22);
    const place = Buffer.alloc(14);
    place.writeUInt32LE(at, 10);
    directory.push(Buffer.from("PK\x01\x02\x14\x00"), head, place, name);
    at += stored[stored.push(Buffer.concat([Buffer.from("PK\x03\x04"), head, name, data])) - 1].length;
  }
  const end = Buffer.alloc(18);
  end.writeUInt16LE(stored.length, 6);
  end.writeUInt32LE(Buffer.concat(directory).length, 8);
  end.writeUInt32LE(at, 12);
  return Buffer.concat([...stored, ...directory, Buffer.from("PK\x05\x06"), end]);
};

const part = (name: string, content: string) =>
  `<w:${name} xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">${content}</w:${name}>`;

/** A Word file with this body and these notes, as the converter takes one. */
export const docx = (body: string, { footnotes = "", endnotes = "" } = {}) =>
  zip({
    "[Content_Types].xml": `<Types xmlns="${PACKAGE}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="${WORD}.document.main+xml"/><Override PartName="/word/footnotes.xml" ContentType="${WORD}.footnotes+xml"/><Override PartName="/word/endnotes.xml" ContentType="${WORD}.endnotes+xml"/></Types>`,
    "_rels/.rels": `<Relationships xmlns="${PACKAGE}/relationships"><Relationship Id="rId1" Type="${OFFICE}/officeDocument" Target="word/document.xml"/></Relationships>`,
    "word/_rels/document.xml.rels": `<Relationships xmlns="${PACKAGE}/relationships"><Relationship Id="rId1" Type="${OFFICE}/footnotes" Target="footnotes.xml"/><Relationship Id="rId2" Type="${OFFICE}/endnotes" Target="endnotes.xml"/></Relationships>`,
    "word/document.xml": part("document", `<w:body>${body}</w:body>`),
    "word/footnotes.xml": part("footnotes", footnotes),
    "word/endnotes.xml": part("endnotes", endnotes),
  }).toString("base64");

export const text = (words: string) => `<w:r><w:t xml:space="preserve">${words}</w:t></w:r>`;
