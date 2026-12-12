import { expect, test } from "bun:test";
import { tmpWorkspace } from "./helpers.ts";
import { serveIpcMock, spawnFixture } from "./mock-transport.ts";

test("an unfinished fixture stream cannot close the next request in the CLI", async () => {
  const original = globalThis.fetch;
  const encoder = new TextEncoder();
  let first: ReadableStreamDefaultController<Uint8Array>;
  const api = serveIpcMock(async req => {
    if (new URL(req.url).pathname === "/first") {
      return new Response(new ReadableStream<Uint8Array>({
        start(c) {
          first = c;
          c.enqueue(encoder.encode("one"));
        },
      }));
    }
    // Deliver the first stream's EOF only once the second request is in flight.
    first.close();
    return new Response(await req.text(), { status: 201 });
  });
  try {
    const script = `
      const url = process.env.FIXTURE;
      const first = await fetch(url + "/first");
      const second = await fetch(url + "/second", { method: "POST", body: "two" });
      console.log(await first.text(), second.status, await second.text());
      process.exit(0);
    `;
    const child = spawnFixture("-e", [script], { ...process.env, FIXTURE: api.url }, tmpWorkspace());
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    expect(code, stderr).toBe(0);
    expect(stdout.trim()).toBe("one 201 two");
  } finally {
    api.stop();
  }
  expect(globalThis.fetch).toBe(original);
});
