export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
    label: string,
  ) {
    super(`${label} HTTP ${status}: ${body.slice(0, 2000)}`);
  }
}

const RETRY_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504, 529]);

export interface RetryOptions {
  label: string;
  retries?: number;
  timeoutMs?: number;
  onRetry?: (info: { attempt: number; waitMs: number; reason: string }) => void;
}

function retryAfterMs(resp: Response): number | null {
  const ms = resp.headers.get("retry-after-ms");
  if (ms && Number.isFinite(Number(ms))) return Number(ms);
  const s = resp.headers.get("retry-after");
  if (!s) return null;
  if (Number.isFinite(Number(s))) return Number(s) * 1000;
  const date = Date.parse(s);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * fetch with retries on network errors and retryable statuses (429, 5xx, 529).
 * `makeInit` is called per attempt so callers can refresh auth headers.
 */
export async function fetchWithRetry(
  url: string,
  makeInit: () => Promise<RequestInit> | RequestInit,
  opts: RetryOptions,
): Promise<Response> {
  const retries = opts.retries ?? 6;
  for (let attempt = 0; ; attempt++) {
    let resp: Response | null = null;
    let reason = "";
    try {
      const init = await makeInit();
      resp = await fetch(url, { ...init, signal: AbortSignal.timeout(opts.timeoutMs ?? 15 * 60_000) });
      if (resp.ok) return resp;
      if (!RETRY_STATUS.has(resp.status) || attempt >= retries) {
        throw new HttpError(resp.status, await resp.text(), opts.label);
      }
      reason = `HTTP ${resp.status}`;
    } catch (e) {
      if (e instanceof HttpError) throw e;
      if (attempt >= retries) throw e;
      reason = e instanceof Error ? e.message : String(e);
    }
    const base = Math.min(60_000, 1000 * 2 ** attempt) * (0.75 + Math.random() * 0.5);
    const waitMs = Math.min(120_000, (resp && retryAfterMs(resp)) ?? base);
    if (resp) await resp.body?.cancel().catch(() => {});
    opts.onRetry?.({ attempt: attempt + 1, waitMs: Math.round(waitMs), reason });
    await sleep(waitMs);
  }
}

export interface SseEvent {
  event: string;
  data: string;
}

/** Parses a text/event-stream body. */
export async function* readSse(resp: Response): AsyncGenerator<SseEvent> {
  if (!resp.body) return;
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const parse = (raw: string): SseEvent | null => {
    let event = "message";
    const data: string[] = [];
    for (const line of raw.split(/\r?\n/)) {
      if (line.startsWith(":")) continue;
      const idx = line.indexOf(":");
      const field = idx === -1 ? line : line.slice(0, idx);
      let value = idx === -1 ? "" : line.slice(idx + 1);
      if (value.startsWith(" ")) value = value.slice(1);
      if (field === "event") event = value;
      else if (field === "data") data.push(value);
    }
    return data.length ? { event, data: data.join("\n") } : null;
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let m: RegExpExecArray | null;
    while ((m = /\r?\n\r?\n/.exec(buf))) {
      const raw = buf.slice(0, m.index);
      buf = buf.slice(m.index + m[0].length);
      const ev = parse(raw);
      if (ev) yield ev;
    }
  }
  buf += decoder.decode();
  if (buf.trim()) {
    const ev = parse(buf);
    if (ev) yield ev;
  }
}
