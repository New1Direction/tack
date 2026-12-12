/** Test-only fetch implementation for scripted CLI providers over IPC. */
import type { MockReply, MockRequest } from "./mock-transport.ts";

// A provider can stop reading at message_stop and start its next call before EOF.
const pending = new Map<number, (reply: MockReply) => void>();
let next = 0;
process.on("message", (reply: MockReply) => pending.get(reply.id)?.(reply));

globalThis.fetch = (async (input, init) => {
  const req = new Request(input, init);
  const id = ++next;
  const msg: MockRequest = {
    id, url: req.url, method: req.method, headers: Object.fromEntries(req.headers),
    body: req.body ? await req.text() : undefined,
  };
  return new Promise<Response>(resolve => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        pending.set(id, reply => {
          if ("status" in reply) resolve(new Response(stream, reply));
          else if ("chunk" in reply) controller.enqueue(reply.chunk);
          else {
            pending.delete(id);
            controller.close();
          }
        });
      },
      cancel() { pending.delete(id); },
    });
    process.send!(msg);
  });
}) as typeof fetch;
