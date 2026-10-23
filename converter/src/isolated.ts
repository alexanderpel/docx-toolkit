import { execFile, fork } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { ConvertResult } from "./convert.js";

/** A conversion that ran out of memory or time: the converter answers 503, the import names it. */
export class ConversionAbortedError extends Error {}

const here = fileURLToPath(import.meta.url);
// worker.ts under tsx in development, worker.js once built.
const WORKER = path.join(path.dirname(here), `worker${path.extname(here)}`);

/** A process's resident memory in MB, or null once it is gone. */
const residentMb = (pid: number) =>
  new Promise<number | null>((resolve) =>
    execFile("ps", ["-o", "rss=", "-p", String(pid)], (err, out) => resolve(err ? null : Number(out.trim()) / 1024 || null))
  );

/**
 * A conversion in a child process of its own: a large agreement takes 2–3GB, which a long-running process keeps
 * after it is done; a child gives it all back on exit. CONVERTER_MAX_MEMORY_MB caps its memory (default 6144, the
 * largest corpus agreement peaking at 3.5GB) and CONVERTER_TIMEOUT_MS its time (default 5 minutes), so one file
 * fails alone rather than taking the machine down.
 *
 * The cap is enforced by killing the child, never by V8's heap limit: running out of heap aborts the process, and
 * on macOS the crash report of a multi-gigabyte process leaves it unable to exit, holding its memory.
 */
export const convertIsolated = (base64Raw: string): Promise<ConvertResult> =>
  new Promise((resolve, reject) => {
    const memoryMb = Number(process.env.CONVERTER_MAX_MEMORY_MB ?? 6144);
    const timeoutMs = Number(process.env.CONVERTER_TIMEOUT_MS ?? 300_000);
    const child = fork(WORKER, [], {
      // The heap limited to the cap too: the process is larger than its heap, so the watch below stops it first.
      execArgv: [...process.execArgv.filter((arg) => !arg.startsWith("--max-old-space-size")), `--max-old-space-size=${memoryMb}`],
      stdio: ["ignore", "inherit", "inherit", "ipc"],
    });
    let settled = false;
    const settle = (finish: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(watch);
      finish();
    };
    const watch = setInterval(async () => {
      const used = await residentMb(child.pid!);
      if (used === null || used <= memoryMb) return;
      child.kill("SIGKILL");
      settle(() => reject(new ConversionAbortedError(`conversion passed ${memoryMb}MB, out of memory`)));
    }, 250);
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      settle(() => reject(new ConversionAbortedError(`conversion took over ${timeoutMs}ms`)));
    }, timeoutMs);

    child.once("message", (message: { ok: boolean; result?: ConvertResult; error?: string }) =>
      settle(() => (message.ok ? resolve(message.result!) : reject(new Error(message.error))))
    );
    child.once("error", (err) => settle(() => reject(err)));
    child.once("exit", (code, signal) =>
      settle(() => reject(new ConversionAbortedError(`conversion stopped (${signal ?? `exit ${code}`})`)))
    );
    child.send(base64Raw);
  });
