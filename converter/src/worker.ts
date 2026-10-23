import { convertDocxBase64 } from "./convert.js";

// One conversion in its own process: forked per request by isolated.ts, it exits when done so the memory is freed.
process.once("message", async (base64Raw: string) => {
  try {
    process.send?.({ ok: true, result: await convertDocxBase64(base64Raw) }, () => process.exit(0));
  } catch (err) {
    process.send?.({ ok: false, error: err instanceof Error ? err.message : String(err) }, () => process.exit(0));
  }
});
