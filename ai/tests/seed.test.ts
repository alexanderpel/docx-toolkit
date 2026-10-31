import { beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";

const { room, open, dispose, close, dispatchTool } = vi.hoisted(() => ({
  room: { doc: null as unknown as Y.Doc },
  open: vi.fn(),
  dispose: vi.fn(async () => {}),
  close: vi.fn(async () => {}),
  dispatchTool: vi.fn(),
}));

vi.mock("@superdoc-dev/sdk", () => ({
  createSuperDocClient: () => ({ connect: async () => {}, open, dispose }),
  dispatchSuperDocTool: dispatchTool,
}));

vi.mock("@hocuspocus/provider", () => ({
  HocuspocusProvider: class {
    hasUnsyncedChanges = false;
    constructor({ document }: { document: Y.Doc }) {
      Y.applyUpdate(document, Y.encodeStateAsUpdate(room.doc));
      document.on("update", (update: Uint8Array) => Y.applyUpdate(room.doc, update));
    }
    on(event: string, listener: () => void) {
      if (event === "synced") setTimeout(listener);
    }
    off() {}
    destroy() {}
  },
}));

process.env.SEED_URL_ORIGINS = "https://storage.example";
const { acquireRoom } = await import("../src/superdocClientPool");

const SEED_URL = "https://storage.example/file.docx";

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", async () => new Response(new Uint8Array([1, 2, 3])));
  open.mockResolvedValue({ close });
  room.doc = new Y.Doc();
  room.doc.getMap("meta").set("bootstrap", { source: "browser" });
  const blank = new Y.XmlElement("paragraph");
  room.doc.getXmlFragment("supereditor").insert(0, [blank]);
});

const seedMark = () => room.doc.getMap("meta").get("bootstrap");

describe("opening a room seeded from the stored file", () => {
  it("fails when the room is still empty, so the file is never marked seeded", async () => {
    dispatchTool.mockResolvedValue("  \n ");

    await expect(acquireRoom("empty-room", SEED_URL)).rejects.toThrow(/no content/);
    expect(close).toHaveBeenCalled();
    expect(dispose).toHaveBeenCalled();
  });

  it("empties a room left blank, so the next open can seed it", async () => {
    dispatchTool.mockResolvedValue("");

    await expect(acquireRoom("marked-room", SEED_URL)).rejects.toThrow(/no content/);

    expect(seedMark()).toBeUndefined();
    expect(room.doc.getXmlFragment("supereditor").length).toBe(0);
  });

  it("does so when the seed was cut off too", async () => {
    open.mockRejectedValue(new Error("cut off"));

    await expect(acquireRoom("cut-off-room", SEED_URL)).rejects.toThrow(/cut off/);

    expect(seedMark()).toBeUndefined();
  });

  it("leaves a room that has content alone", async () => {
    open.mockRejectedValue(new Error("cut off"));
    const text = new Y.XmlText();
    text.insert(0, "Services Agreement");
    (room.doc.getXmlFragment("supereditor").get(0) as Y.XmlElement).insert(0, [text]);

    await expect(acquireRoom("full-room", SEED_URL)).rejects.toThrow(/cut off/);

    expect(seedMark()).toBeDefined();
  });

  it("hands back a room that has the file's content", async () => {
    dispatchTool.mockResolvedValue("Services Agreement");

    const { release } = await acquireRoom("seeded-room", SEED_URL);

    release();
    expect(dispose).not.toHaveBeenCalled();
  });

  it("doesn't read a room opened without a seed", async () => {
    await acquireRoom("plain-room").then(({ release }) => release());

    expect(dispatchTool).not.toHaveBeenCalled();
  });
});
