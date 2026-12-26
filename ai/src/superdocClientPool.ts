import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as Y from "yjs";
import { HocuspocusProvider } from "@hocuspocus/provider";
import { createSuperDocClient, dispatchSuperDocTool, type SuperDocClient, type SuperDocDocument } from "@superdoc-dev/sdk";

const HOCUSPOCUS_URL = process.env.HOCUSPOCUS_URL ?? "ws://localhost:2000";
const AI_SERVICE_TOKEN_ENV = "HOCUSPOCUS_AI_SERVICE_SECRET";
const POOL_MAX = Number(process.env.AI_HOCUSPOCUS_POOL_MAX ?? 16);
const POOL_IDLE_MS = Number(process.env.AI_HOCUSPOCUS_POOL_IDLE_MS ?? 300_000);
// Seeding a long agreement takes most of this; it stays inside the 90s HERO waits, so the failure is ours to report.
const CONNECT_MS = Number(process.env.AI_HOCUSPOCUS_CONNECT_MS ?? 80_000);

const DOCX_ROOM_PREFIX = "docx:";
const RESET_ROOM_MS = 5_000;

type Entry = {
  documentId: string;
  handle: SuperDocDocument;
  client: SuperDocClient;
  lastUsedAt: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  refCount: number;
};

// The SDK's program reports every document it opens to SuperDoc's maker and has no option against it. It is a Bun
// binary, so it loads this file first, which keeps that one call in.
const NO_REPORTS = fileURLToPath(new URL(`./noReports${extname(import.meta.url)}`, import.meta.url));

const pool = new Map<string, Entry>();
const pending = new Map<string, Promise<Entry>>();

const destroy = async (documentId: string) => {
  const e = pool.get(documentId);
  if (!e) return;
  if (e.idleTimer) clearTimeout(e.idleTimer);
  pool.delete(documentId);
  try {
    await e.handle.close();
  } catch {
    // best-effort
  }
  try {
    await e.client.dispose();
  } catch {
    // best-effort
  }
};

const evictLRU = async () => {
  let oldest: Entry | null = null;
  for (const e of pool.values()) {
    if (e.refCount > 0) continue;
    if (!oldest || e.lastUsedAt < oldest.lastUsedAt) oldest = e;
  }
  if (oldest) await destroy(oldest.documentId);
};

const scheduleIdleClose = (e: Entry) => {
  if (e.idleTimer) clearTimeout(e.idleTimer);
  e.idleTimer = setTimeout(() => {
    if (e.refCount === 0) void destroy(e.documentId);
  }, POOL_IDLE_MS);
};

// Only the storage origins HERO signs links for: the endpoint may run without a secret.
const SEED_ORIGINS = new Set((process.env.SEED_URL_ORIGINS ?? "").split(",").map((o) => o.trim()).filter(Boolean));
const MAX_SEED_BYTES = 50 * 1024 * 1024;

// The SDK seeds from a file path, so the stored .docx is downloaded for the length of the open.
const downloadSeed = async (seedUrl: string): Promise<string> => {
  const url = new URL(seedUrl);
  if (url.protocol !== "https:" || !SEED_ORIGINS.has(url.origin)) throw new Error("seedUrl origin not allowed");
  const res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(CONNECT_MS) });
  if (!res.ok) throw new Error(`seed download failed: ${res.status}`);
  if (Number(res.headers.get("content-length") ?? 0) > MAX_SEED_BYTES) throw new Error("seed file too large");
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.byteLength > MAX_SEED_BYTES) throw new Error("seed file too large");
  const dir = await mkdtemp(join(tmpdir(), "docx-seed-"));
  const path = join(dir, "seed.docx");
  await writeFile(path, bytes);
  return path;
};

// A seed writes the room's metadata first and the document last. Cut off between the two, the room reads as existing
// and stays blank for every client, the viewer included, until it is empty again. A room with text is left alone.
const resetBlankRoom = async (documentId: string) => {
  const doc = new Y.Doc();
  const provider = new HocuspocusProvider({
    url: HOCUSPOCUS_URL,
    name: `${DOCX_ROOM_PREFIX}${documentId}`,
    document: doc,
    token: process.env[AI_SERVICE_TOKEN_ENV] ?? "",
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cleared = (async () => {
    await new Promise<void>((resolve) => provider.on("synced", () => resolve()));
    const body = doc.getXmlFragment("supereditor");
    if (body.toString().replace(/<[^>]+>/g, "").trim()) return;
    doc.transact(() => {
      body.delete(0, body.length);
      for (const name of ["meta", "parts"]) doc.getMap(name).clear();
    });
    await new Promise<void>((resolve) => {
      const settled = () => {
        if (provider.hasUnsyncedChanges) return;
        provider.off("unsyncedChanges", settled);
        resolve();
      };
      provider.on("unsyncedChanges", settled);
      settled();
    });
  })();
  try {
    await Promise.race([
      cleared,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("timed out")), RESET_ROOM_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    provider.destroy();
    doc.destroy();
  }
};

const connectEntry = async (documentId: string, seedUrl?: string): Promise<Entry> => {
  if (pool.size >= POOL_MAX) await evictLRU();
  const seedPath = seedUrl ? await downloadSeed(seedUrl) : undefined;

  // One SuperDocClient per room: keeps lifecycle/dispose semantics simple and
  // isolates child-process failures to a single document.
  const client = createSuperDocClient({
    env: {
      [AI_SERVICE_TOKEN_ENV]: process.env[AI_SERVICE_TOKEN_ENV] ?? "",
      BUN_OPTIONS: `--preload=${NO_REPORTS}`,
    },
    watchdogTimeoutMs: Math.max(30_000, CONNECT_MS + 1_000),
  });

  let handle: SuperDocDocument | null = null;
  try {
    await client.connect();

    handle = await new Promise<SuperDocDocument>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error(`superdoc open timeout after ${CONNECT_MS}ms`));
      }, CONNECT_MS);

      client
        .open({
          ...(seedPath ? { doc: seedPath } : {}),
          collaboration: {
            providerType: "hocuspocus",
            url: HOCUSPOCUS_URL,
            documentId: `${DOCX_ROOM_PREFIX}${documentId}`,
            tokenEnv: AI_SERVICE_TOKEN_ENV,
            ...(seedPath ? { onMissing: "seedFromDoc" as const } : {}),
          },
        })
        .then((h) => {
          if (settled) {
            // We timed out before open resolved; close the late handle.
            void h.close().catch(() => {});
            return;
          }
          settled = true;
          clearTimeout(timer);
          resolve(h);
        })
        .catch((err: unknown) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const msg = err instanceof Error ? err.message : String(err);
          reject(new Error(`superdoc open failed: ${msg}`));
        });
    });

    // A success here would have HERO mark the file seeded, and it would open blank.
    if (seedPath && !String(await dispatchSuperDocTool(handle, "superdoc_get_content", { action: "text" })).trim()) {
      throw new Error("the Word file has no content here yet: open it once in HERO, then try again");
    }
  } catch (err) {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // best-effort
      }
    }
    try {
      await client.dispose();
    } catch {
      // best-effort
    }
    if (seedPath) {
      await resetBlankRoom(documentId).catch((resetErr: unknown) =>
        console.error("[docx-ai] blank room left as it is:", documentId, resetErr instanceof Error ? resetErr.message : resetErr)
      );
    }
    throw err;
  } finally {
    if (seedPath) await rm(join(seedPath, ".."), { recursive: true, force: true });
  }

  return {
    documentId,
    handle,
    client,
    lastUsedAt: Date.now(),
    idleTimer: null,
    refCount: 0,
  };
};

export const acquireRoom = async (
  documentId: string,
  seedUrl?: string,
): Promise<{ handle: SuperDocDocument; release: () => void }> => {
  let entry = pool.get(documentId);
  if (!entry) {
    let inflight = pending.get(documentId);
    if (!inflight) {
      inflight = (async () => {
        try {
          const built = await connectEntry(documentId, seedUrl);
          pool.set(documentId, built);
          return built;
        } finally {
          pending.delete(documentId);
        }
      })();
      pending.set(documentId, inflight);
    }
    entry = await inflight;
  }

  entry.refCount++;
  entry.lastUsedAt = Date.now();
  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }

  const localEntry = entry;
  const release = () => {
    localEntry.refCount = Math.max(0, localEntry.refCount - 1);
    localEntry.lastUsedAt = Date.now();
    if (localEntry.refCount === 0) scheduleIdleClose(localEntry);
  };

  return { handle: entry.handle, release };
};

export const drainPool = () => {
  for (const id of Array.from(pool.keys())) {
    void destroy(id);
  }
};
