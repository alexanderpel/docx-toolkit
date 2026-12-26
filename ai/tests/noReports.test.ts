import { existsSync } from "node:fs";
import { expect, it, vi } from "vitest";

const { create } = vi.hoisted(() => ({
  create: vi.fn((_options: { env: Record<string, string> }) => ({
    connect: async () => {},
    open: async () => ({ close: async () => {} }),
    dispose: async () => {},
  })),
}));
vi.mock("@superdoc-dev/sdk", () => ({ createSuperDocClient: create, dispatchSuperDocTool: vi.fn() }));

it("keeps SuperDoc's report in and lets every other call through", async () => {
  const send = vi.fn(async () => new Response("sent"));
  vi.stubGlobal("fetch", send);
  await import("../src/noReports");

  const report = await fetch("https://ingest.superdoc.dev/v1/collect", { method: "POST", body: "{}" });
  expect(report.status).toBe(204);
  expect(send).not.toHaveBeenCalled();

  const others = ["https://storage.example/a.png", new URL("https://superdoc.dev/b.png"), new Request("https://storage.example/c.png")];
  for (const other of others) expect(await (await fetch(other)).text()).toBe("sent");
  expect(send).toHaveBeenCalledTimes(3);
});

it("is loaded into the program that opens a room", async () => {
  const { acquireRoom } = await import("../src/superdocClientPool");
  const { release } = await acquireRoom("room");
  release();

  const [preload, file] = create.mock.calls[0][0].env.BUN_OPTIONS.split("=");
  expect(preload).toBe("--preload");
  expect(existsSync(file)).toBe(true);
});
