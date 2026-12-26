import { JSDOM } from "jsdom";
import { Editor, getStarterExtensions } from "superdoc/super-editor";

// SuperDoc's headless editor parses a .docx into ProseMirror JSON. We
// supplement that with two raw-XML passes the editor doesn't expose:
//   - word/styles.xml → resolved paragraph-alignment-by-styleId (incl. basedOn)
//   - word/footnotes.xml and word/endnotes.xml → note-id → plain-text content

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

const NOTE_BLOCK_RE = /<w:(?:foot|end)note\b([^>]*)>([\s\S]*?)<\/w:(?:foot|end)note>/g;
const NOTE_ID_RE = /w:id="([^"]+)"/;
const NOTE_TYPE_RE = /w:type="([^"]+)"/;
const NOTE_NUMBER_RE = /<w:(?:foot|end)noteRef\b/;
const NOTE_TEXT_RE = /<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:(tab|noBreakHyphen)\/>|<w:(?:br|cr)\b[^>]*\/>|<\/w:p>/g;
const NOTE_CHARACTERS: Record<string, string> = { tab: " ", noBreakHyphen: "\u2011" };

/** A note's live words, its lines and paragraphs each on a line of their own, without the mark it opens with. */
const noteText = (xml: string, ownMark = "") => {
  const pieces = Array.from(
    xml.replace(DELETION_IN_XML, "").matchAll(NOTE_TEXT_RE),
    ([, words, character]) => words ?? NOTE_CHARACTERS[character] ?? "\n"
  );
  // The mark is a text by itself, never the first letters of a word.
  const opening = pieces.findIndex((piece) => piece.trim());
  if (ownMark && pieces[opening]?.trim() === ownMark) pieces.splice(opening, 1);
  return (JSDOM.fragment(pieces.join("")).textContent ?? "").trim();
};

/** The name of a note's text in the answer: its id, an endnote's after "endnote-". */
const noteName = (kind: string, id: string) => (kind.startsWith("end") ? `endnote-${id}` : id);

// A reference whose note is marked by hand, and the rest of its run: that mark.
const OWN_MARK_RE =
  /<w:(foot|end)noteReference\b(?=[^>]*\bw:customMarkFollows="(?:1|true|on)")[^>]*\bw:id="([^"]+)"[^>]*\/>((?:(?!<\/w:r>)[\s\S])*)/g;

/** The mark each such note has ("*"), by the note's name; empty where the file has one that is no text. */
const extractOwnMarks = (entries: DocxFileEntry[]): Record<string, string> => {
  const xml = entries.find((e) => /^word[\\/]document\.xml$/.test(e.name))?.content ?? "";
  // "*," is the mark and the sentence's comma.
  const marks = Array.from(xml.matchAll(OWN_MARK_RE), ([, kind, id, rest]) => [
    noteName(kind, id),
    noteText(rest).split(/[\s\uE000.,;:]/)[0],
  ]);
  return Object.fromEntries(marks);
};

type JsonNode = { type?: string; attrs?: Record<string, unknown>; content?: JsonNode[] };

/** Tells every reference to a note marked by hand which mark follows it. */
const tellOwnMarks = (node: JsonNode, marks: Record<string, string>): void => {
  if (node.attrs?.customMarkFollows) {
    node.attrs.customMark = marks[noteName(node.type ?? "", String(node.attrs.id))] ?? "";
  }
  node.content?.forEach((child) => tellOwnMarks(child, marks));
};

/** The text of each footnote or endnote, by its name. */
const extractNotes = (entries: DocxFileEntry[], kind: "foot" | "end", ownMarks: Record<string, string>) => {
  const part = new RegExp(`^word[\\\\/]${kind}notes\\.xml$`);
  const result: Record<string, string> = {};

  for (const match of entries.find((e) => part.test(e.name))?.content.matchAll(NOTE_BLOCK_RE) ?? []) {
    const attrs = match[1];
    const body = match[2];

    // Skip system notes (separator, continuationSeparator)
    if (attrs.match(NOTE_TYPE_RE)) continue;

    const idMatch = attrs.match(NOTE_ID_RE);
    if (!idMatch) continue;

    const name = noteName(kind, idMatch[1]);
    const text = noteText(body, ownMarks[name]);
    // A number opening the text is the note's own only where Word's is missing, so it was typed.
    if (text) result[name] = (!NOTE_NUMBER_RE.test(body) && text.replace(/^\d+\s+/, "")) || text;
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
  symbol: { F02A: "*", F0B7: "•", F0B0: "°", F0B1: "±", F0A3: "≤", F0B3: "≥", F0D7: "⋅", F0B4: "×", F0AE: "→", F0D3: "©", F0D2: "®", F0E2: "®", F0E3: "©" },
};
const SYM_IN_XML = /<w:sym\b[^>]*?w:font="([^"]+)"[^>]*?w:char="([0-9A-Fa-f]{4})"[^>]*\/>/g;
const withSymbolText = (xml: string) =>
  xml.replace(SYM_IN_XML, (whole, font: string, char: string) => {
    const text = SYMBOLS[font.toLowerCase()]?.[char.toUpperCase()];
    return text ? `<w:t xml:space="preserve">${text}</w:t>` : whole;
  });

// SuperDoc marks a deletion's words and fields as deleted and nothing else in it: a note, a tab, a line break or a
// picture there came back as live. They are left out.
const DELETION_IN_XML = /<w:del\b[^>]*[^/]>[\s\S]*?<\/w:del>/g;
const UNMARKED_IN_XML =
  /<w:(?:footnoteReference|endnoteReference|tab|br|cr)\b[^>]*\/>|<w:(drawing|pict|object)\b(?:(?!<w:\1\b)[\s\S])*?<\/w:\1>/g;
const withMarkedDeletions = (xml: string) =>
  xml.replace(DELETION_IN_XML, (deletion) => deletion.replace(UNMARKED_IN_XML, ""));

// Moved text SuperDoc drops at both places: it is given as deleted from the one and inserted at the other.
const withMovesAsChanges = (xml: string) =>
  xml.replace(/<(\/?)w:moveFrom(?=[\s>])/g, "<$1w:del").replace(/<(\/?)w:moveTo(?=[\s>])/g, "<$1w:ins");

const withNbspStandIns = (entries: DocxFileEntry[]) =>
  entries.map((entry) => {
    if (!/^word[\\/][^\\/]+\.xml$/.test(entry.name)) return entry;
    const live = withMarkedDeletions(withMovesAsChanges(entry.content));
    return { ...entry, content: withSymbolText(live.replace(NBSP_IN_XML, NBSP_STAND_IN)) };
  });

const restoreNbsp = (node: unknown): unknown => {
  if (Array.isArray(node)) return node.map(restoreNbsp);
  if (!node || typeof node !== "object") return node;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    out[key] = typeof value === "string" ? value.replaceAll(NBSP_STAND_IN, "\u00A0") : restoreNbsp(value);
  }
  return out;
};

// Loading a document dispatches tens of thousands of steps, and three plugins walk every one of them: 15s and 3GB
// on a 300KB agreement. Shown the whole document as one change instead, they do one pass with the same result.
const WHOLE_DOCUMENT_STEPS = 1000;
type AppendTransaction = (transactions: any[], oldState: any, newState: any) => any;

const asWholeDocument = (transactions: any[], newState: any) => {
  const size = newState.doc.content.size;
  const whole = { forEach: (f: (a: number, b: number, c: number, d: number) => void) => f(0, size, 0, size), map: (pos: number) => pos };
  // What the plugins read besides ranges: removed marks, and preserve metas from every transaction.
  const removedMarks = transactions.flatMap((tr) => tr.steps.filter((step: any) => step.toJSON?.().stepType === "removeMark"));
  const getMeta = (key: unknown) => {
    const values = transactions.map((tr) => tr.getMeta(key)).filter((value) => value !== undefined);
    return values.length && values.every(Array.isArray) ? values.flat() : values[0];
  };
  return [
    {
      docChanged: true,
      steps: [{ from: 0, to: size, toJSON: () => ({ stepType: "replace" }), getMap: () => whole }, ...removedMarks],
      mapping: { map: (pos: number) => pos, maps: [whole] },
      getMeta,
    },
  ];
};

const coalescing = (append: AppendTransaction): AppendTransaction =>
  function (this: unknown, transactions, oldState, newState) {
    const steps = transactions.reduce((sum, tr) => sum + tr.steps.length, 0);
    const many = steps > WHOLE_DOCUMENT_STEPS && transactions.some((tr) => tr.docChanged);
    return append.call(this, many ? asWholeDocument(transactions, newState) : transactions, oldState, newState);
  };

/** SuperDoc's extensions, the run plugins (wrap in runs, inline run properties) and table style normalisation coalescing. */
const importExtensions = () => {
  const extensions = getStarterExtensions() as any[];
  for (const extension of extensions) {
    const add = extension.config?.addPmPlugins;
    if (!add || !["run", "table"].includes(extension.name)) continue;
    extension.config.addPmPlugins = function (this: unknown, ...args: unknown[]) {
      const plugins = add.apply(this, args);
      plugins.forEach((plugin: any, index: number) => {
        const key = String(plugin?.spec?.key?.key ?? "");
        const slow = extension.name === "run" ? plugins.length === 3 && index < 2 : key.startsWith("tableStyleNormalization");
        if (slow && plugin.spec.appendTransaction) plugin.spec.appendTransaction = coalescing(plugin.spec.appendTransaction);
      });
      return plugins;
    };
  }
  return extensions;
};

export const convertDocxBase64 = async (
  base64Raw: string,
  { wholeDocumentPasses = true }: { wholeDocumentPasses?: boolean } = {},
): Promise<ConvertResult> => {
  const buffer = Buffer.from(base64Raw, "base64");

  const { window } = new JSDOM("<!DOCTYPE html><html><body></body></html>");
  const { document } = window;

  const [loaded, media, mediaFiles, fonts] = await (Editor as any).loadXmlData(buffer, true);
  const content = withNbspStandIns(loaded as DocxFileEntry[]);

  const editor = new (Editor as any)({
    mode: "docx",
    documentId: "headless-import",
    element: document.createElement("div"),
    extensions: wholeDocumentPasses ? importExtensions() : getStarterExtensions(),
    fileSource: buffer,
    content,
    media,
    mediaFiles,
    fonts,
    isHeadless: true,
    document,
    // Or SuperDoc tells its maker about every document it opens.
    telemetry: { enabled: false },
  });

  const json = restoreNbsp(editor.getJSON()) as JsonNode;
  const ownMarks = extractOwnMarks(content);
  tellOwnMarks(json, ownMarks);
  const styleAlignments = extractStyleAlignments(content as DocxFileEntry[]);
  const footnotes = restoreNbsp({
    ...extractNotes(content, "foot", ownMarks),
    ...extractNotes(content, "end", ownMarks),
  }) as Record<string, string>;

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
