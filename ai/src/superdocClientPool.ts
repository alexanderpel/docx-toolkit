import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSuperDocClient, type SuperDocClient, type SuperDocDocument } from "@superdoc-dev/sdk";

const HOCUSPOCUS_URL = process.env.HOCUSPOCUS_URL ?? "ws://localhost:2000";
const AI_SERVICE_TOKEN_ENV = "HOCUSPOCUS_AI_SERVICE_SECRET";
const POOL_MAX = Number(process.env.AI_HOCUSPOCUS_POOL_MAX ?? 16);
const POOL_IDLE_MS = Number(process.env.AI_HOCUSPOCUS_POOL_IDLE_MS ?? 300_000);
const CONNECT_MS = Number(process.env.AI_HOCUSPOCUS_CONNECT_MS ?? 10_000);

const DOCX_ROOM_PREFIX = "docx:";

type Entry = {
  documentId: string;
  handle: SuperDocDocument;
  client: SuperDocClient;
  lastUsedAt: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  refCount: number;
};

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

const connectEntry = async (documentId: string, seedUrl?: string): Promise<Entry> => {
  if (pool.size >= POOL_MAX) await evictLRU();
  const seedPath = seedUrl ? await downloadSeed(seedUrl) : undefined;

  // One SuperDocClient per room: keeps lifecycle/dispose semantics simple and
  // isolates child-process failures to a single document.
  const client = createSuperDocClient({
    env: { [AI_SERVICE_TOKEN_ENV]: process.env[AI_SERVICE_TOKEN_ENV] ?? "" },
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
