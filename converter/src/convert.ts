import { JSDOM } from "jsdom";
import { Editor, getStarterExtensions } from "superdoc/super-editor";

// SuperDoc's headless editor parses a .docx into ProseMirror JSON. We
// supplement that with two raw-XML passes the editor doesn't expose:
//   - word/styles.xml → resolved paragraph-alignment-by-styleId (incl. basedOn)
//   - word/footnotes.xml → footnote-id → plain-text content

type DocxFileEntry = { name: string; content: string };

const STYLE_BLOCK_RE = /<w:style[^>]*w:styleId="([^"]+)"[^>]*>([\s\S]*?)<\/w:style>/g;
const JC_RE = /<w:jc\s+w:val="([^"]+)"/;
const BASED_ON_RE = /<w:basedOn\s+w:val="([^"]+)"/;

const extractStyleAlignments = (entries: DocxFileEntry[]): Record<string, string> => {
  const stylesEntry = entries.find(
    (e) => e.name === "word/styles.xml" || e.name === "word\\styles.xml",
  );
  if (!stylesEntry) return {};

  const xml = stylesEntry.content;
  const directJc: Record<string, string> = {};
  const basedOn: Record<string, string> = {};

  for (const match of xml.matchAll(STYLE_BLOCK_RE)) {
    const styleId = match[1];
    const body = match[2];

    const jcMatch = body.match(JC_RE);
    if (jcMatch) directJc[styleId] = jcMatch[1];

    const boMatch = body.match(BASED_ON_RE);
    if (boMatch) basedOn[styleId] = boMatch[1];
  }

  const resolved: Record<string, string> = {};

  const resolve = (id: string, depth = 0): string | undefined => {
    if (depth > 10) return undefined;
    if (resolved[id]) return resolved[id];
    if (directJc[id]) {
      resolved[id] = directJc[id];
      return directJc[id];
    }
    if (basedOn[id]) {
      const parentJc = resolve(basedOn[id], depth + 1);
      if (parentJc) {
        resolved[id] = parentJc;
        return parentJc;
      }
    }
    return undefined;
  };

  for (const id of new Set([...Object.keys(directJc), ...Object.keys(basedOn)])) {
    resolve(id);
  }

  return resolved;
};

const FOOTNOTE_BLOCK_RE = /<w:footnote\b([^>]*)>([\s\S]*?)<\/w:footnote>/g;
const FOOTNOTE_ID_RE = /w:id="([^"]+)"/;
const FOOTNOTE_TYPE_RE = /w:type="([^"]+)"/;
const FOOTNOTE_TEXT_RE = /<w:t[^>]*>([^<]*)<\/w:t>/g;

const extractFootnoteContents = (entries: DocxFileEntry[]): Record<string, string> => {
  const fnEntry = entries.find(
    (e) => e.name === "word/footnotes.xml" || e.name === "word\\footnotes.xml",
  );
  if (!fnEntry) return {};

  const xml = fnEntry.content;
  const result: Record<string, string> = {};

  for (const match of xml.matchAll(FOOTNOTE_BLOCK_RE)) {
    const attrs = match[1];
    const body = match[2];

    // Skip system footnotes (separator, continuationSeparator)
    if (attrs.match(FOOTNOTE_TYPE_RE)) continue;

    const idMatch = attrs.match(FOOTNOTE_ID_RE);
    if (!idMatch) continue;
    const id = idMatch[1];

    const textParts: string[] = [];
    for (const t of body.matchAll(FOOTNOTE_TEXT_RE)) {
      textParts.push(t[1]);
    }

    const text = textParts.join("").trim();
    if (text) {
      // Strip the leading footnote number Word often prefixes.
      const stripped = text.replace(/^\d+\s+/, "");
      result[id] = stripped || text;
    }
  }

  return result;
};

export type ConvertResult = {
  json: unknown;
  styleAlignments: Record<string, string>;
  images: Record<string, string>;
  footnotes: Record<string, string>;
};

// SuperDoc drops a run whose only text is a non-breaking space, gluing "Exhibit" and "C" into "ExhibitC". It
// reads a private-use character in its place, given back as the space in the JSON.
const NBSP_STAND_IN = "\uE000";
const NBSP_IN_XML = /&#160;|&#xA0;|&nbsp;|\u00A0/gi;

// SuperDoc drops Word's symbol characters (w:sym), losing the "•" of "DATED [•]", ticks and boxes: each is written
// as the Unicode character its font draws.
const SYMBOLS: Record<string, Record<string, string>> = {
  wingdings: { F09F: "•", F06C: "●", F06E: "■", F0A7: "▪", F0A8: "□", F06F: "□", F0FE: "☒", F0FD: "☒", F0FC: "✓", F0FB: "✗", F0D8: "➢", F0E0: "→" },
  symbol: { F0B7: "•", F0B0: "°", F0B1: "±", F0A3: "≤", F0B3: "≥", F0D7: "⋅", F0B4: "×", F0AE: "→", F0D3: "©", F0D2: "®", F0E2: "®", F0E3: "©" },
};
const SYM_IN_XML = /<w:sym\b[^>]*?w:font="([^"]+)"[^>]*?w:char="([0-9A-Fa-f]{4})"[^>]*\/>/g;
const withSymbolText = (xml: string) =>
  xml.replace(SYM_IN_XML, (whole, font: string, char: string) => {
    const text = SYMBOLS[font.toLowerCase()]?.[char.toUpperCase()];
    return text ? `<w:t xml:space="preserve">${text}</w:t>` : whole;
  });

const withNbspStandIns = (entries: DocxFileEntry[]) =>
  entries.map((entry) =>
    /^word[\\/][^\\/]+\.xml$/.test(entry.name) ? { ...entry, content: withSymbolText(entry.content.replace(NBSP_IN_XML, NBSP_STAND_IN)) } : entry
  );

const restoreNbsp = (node: unknown): unknown => {
  if (Array.isArray(node)) return node.map(restoreNbsp);
  if (!node || typeof node !== "object") return node;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    out[key] = typeof value === "string" ? value.replaceAll(NBSP_STAND_IN, "\u00A0") : restoreNbsp(value);
  }
  return out;
};

export const convertDocxBase64 = async (base64Raw: string): Promise<ConvertResult> => {
  const buffer = Buffer.from(base64Raw, "base64");

  const { window } = new JSDOM("<!DOCTYPE html><html><body></body></html>");
  const { document } = window;

  const [loaded, media, mediaFiles, fonts] = await (Editor as any).loadXmlData(buffer, true);
  const content = withNbspStandIns(loaded as DocxFileEntry[]);

  const editor = new (Editor as any)({
    mode: "docx",
    documentId: "headless-import",
    element: document.createElement("div"),
    extensions: getStarterExtensions(),
    fileSource: buffer,
    content,
    media,
    mediaFiles,
    fonts,
    isHeadless: true,
    document,
  });

  const json = restoreNbsp(editor.getJSON());
  const styleAlignments = extractStyleAlignments(content as DocxFileEntry[]);
  const footnotes = extractFootnoteContents(content as DocxFileEntry[]);

  editor.destroy();
  window.close();

  const images: Record<string, string> = {};
  if (mediaFiles && typeof mediaFiles === "object") {
    for (const [key, value] of Object.entries(mediaFiles)) {
      if (typeof value === "string" && value.length > 0) {
        images[key] = value;
      }
    }
  }

  return { json, styleAlignments, images, footnotes };
};
