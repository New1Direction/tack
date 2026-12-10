export type AnimEvent =
  | { type: "Thinking" }
  | { type: "ToolStart"; name: string; args_short: string }
  | { type: "ToolEnd"; ok: boolean }
  | { type: "Streaming"; tokens_delta: number }
  | { type: "Done" }
  | { type: "Failed"; msg: string }
  | { type: "SubagentCount"; n: number };

export interface AnimState {
  phase: "Thinking" | "ToolStart" | "Streaming" | "Done" | "Failed";
  label: string;
  prompt: string;
  tool_calls: number;
  elapsed: number; // milliseconds
  tok_per_sec: number;
  active_agents: number;
  last_tool_start: number | null;
  run_started_at: number;
  phase_started_at: number;
  sample_at: number;
  sample_tokens: number;
}

export function initialState(prompt: string, now: number): AnimState {
  return {
    phase: "Thinking", label: "thinking", prompt, tool_calls: 0, elapsed: 0,
    tok_per_sec: 0, active_agents: 1, last_tool_start: null, run_started_at: now,
    phase_started_at: now, sample_at: now, sample_tokens: 0
  };
}

export function atTime(s: AnimState, now: number): AnimState {
  return s.phase === "Done" ? s : { ...s, elapsed: Math.max(0, now - s.run_started_at) };
}

export function reduce(s: AnimState, e: AnimEvent, now: number): AnimState {
  const next = { ...atTime(s, now) };
  if (e.type === "SubagentCount") return { ...next, active_agents: 1 + Math.max(0, Math.floor(e.n)) };
  const phase = e.type === "ToolEnd" ? (e.ok ? "Thinking" : "Failed") : e.type;
  if (s.phase !== phase || e.type === "ToolStart") next.phase_started_at = now;
  next.phase = phase;
  if (phase !== "Streaming") {
    next.sample_at = now;
    next.sample_tokens = next.tok_per_sec = 0;
  }
  switch (e.type) {
    case "Thinking": next.label = "thinking"; break;
    case "ToolStart":
      next.tool_calls++;
      next.last_tool_start = now;
      next.label = [e.name, e.args_short].filter(Boolean).join(" ");
      break;
    case "ToolEnd": next.label = e.ok ? "thinking" : s.label + " failed"; break;
    case "Failed": next.label = e.msg; break;
    case "Done": next.label = "done"; break;
    case "Streaming":
      next.label = "writing reply";
      if (s.phase !== "Streaming") next.sample_at = now;
      next.sample_tokens += Math.max(0, e.tokens_delta);
      // Batch bursts delivered by the same socket read before measuring rate.
      if (now - next.sample_at >= 100) {
        const rate = next.sample_tokens * 1000 / (now - next.sample_at);
        next.tok_per_sec = s.tok_per_sec ? 0.85 * s.tok_per_sec + 0.15 * rate : rate;
        next.sample_tokens = 0;
        next.sample_at = now;
      }
  }
  return next;
}

export const FPS = 30;
export type Scene = "tack" | "fire" | "status";
export const logo = ["▀▀█▀▀  ▄▀▀▄  ▄▀▀▀  █ ▄▀", "  █    █▄▄█  █     █▀▄ ", "  ▀    ▀  ▀   ▀▀▀  ▀  ▀"];
export function seeded(seed: number): () => number {
  return () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) / 4294967296;
  };
}
