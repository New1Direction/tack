// Loaded only in the benchmark's Tack process. Count actual Responses attempts
// including transport retries. Never record request bodies, headers or replies.
import { appendFileSync } from "node:fs";

export const CALLS = 20;
export const LIMIT = "Benchmark inference limit reached";
export function limited(send: typeof fetch, count: () => void) {
  let attempts = 0;
  return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === "https://api.openai.com/v1/responses") {
      if (attempts >= CALLS) return Response.json({error:{message:LIMIT}}, {status:400});
      count();
      attempts++;
    } else if (url !== "https://auth.openai.com/api/accounts/oauth/token") {
      return new Response("Unsupported benchmark destination", {status:400});
    }
    return send(input, {...init, redirect:"error"});
  }) as typeof fetch;
}

const file = process.env.TACK_BENCH_ATTEMPTS;
if (file) {
  delete process.env.TACK_BENCH_ATTEMPTS;
  globalThis.fetch = limited(globalThis.fetch, () => appendFileSync(file, "1", {mode:0o600}));
}
