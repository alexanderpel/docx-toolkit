// Loaded into the SDK's own program before it starts: see superdocClientPool.ts.
const send = globalThis.fetch;

globalThis.fetch = async (input, init) => {
  const { host } = new URL(input instanceof Request ? input.url : input);
  return host === "ingest.superdoc.dev" ? new Response(null, { status: 204 }) : send(input, init);
};
