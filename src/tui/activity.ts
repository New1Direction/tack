import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { AnimState } from "../anim/state.ts";
import type { ToolEntry } from "./tool-entry.ts";
import { targetText } from "./tool-format.ts";
import { accent, bold, failure, muted, singleLine, success } from "./theme.ts";

export class LiveActivity {
  private last = performance.now();
  private waiting = false;
  private retry?: { attempt: number; until: number; reason: string };

  progress(waiting = false, now = performance.now()) {
    this.last = now;
    this.waiting = waiting;
    this.retry = undefined;
  }

  backoff(info: { attempt: number; waitMs: number; reason: string }, now = performance.now()) {
    const until = now + info.waitMs;
    this.progress(true, until);
    this.retry = { attempt: info.attempt, until, reason: singleLine(info.reason) };
  }

  label(now: number, provider?: string) {
    const retry = this.retry;
    if (retry && now < retry.until) return `Retry ${retry.attempt} in ${Math.ceil((retry.until - now) / 1000)}s · ${retry.reason}`;
    const quiet = Math.floor((now - this.last) / 1000);
    if (quiet >= 30) return `No updates for ${quiet}s`;
    if (this.waiting) return (retry ? `Retry ${retry.attempt} · ` : "") + "Waiting for " + singleLine(provider || "provider") + "…";
    return "";
  }
}

export function activityLine(state: AnimState, tool: ToolEntry | undefined, width: number, still: boolean, live = "") {
  const seconds = Math.floor(state.elapsed / 1000);
  const time = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  const calls = `${state.tool_calls} ${state.tool_calls === 1 ? "call" : "calls"}`;
  if (state.phase === "Done") return truncateToWidth(`  ${success("✓")} Worked for ${time}` + muted(` · ${calls}`), width);
  if (state.phase === "Failed") return truncateToWidth("  " + failure("✗ Request failed") + " · " + singleLine(state.label), width);
  const spinner = still ? "●" : "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"[Math.floor(state.elapsed / 100) % 10]!;
  const action = tool ? tool.tool.active : state.phase === "ToolStart" ? (state.label === "check" ? "Running checks…" : singleLine(state.label))
    : state.phase === "Streaming" ? "Writing response…" : "Thinking…";
  const quiet = live.startsWith("No updates");
  const label = quiet ? live + " · " + action : live || action;
  const prefix = `  ${quiet ? failure("!") : accent(spinner)} ${bold(label)}`;
  const room = width - visibleWidth(prefix);
  const stats = `${time} · ${calls}`;
  const free = room - (tool ? Math.min(28, visibleWidth(tool.tool.target) + 1) : 0);
  const right = free >= stats.length + 2 ? stats : free >= time.length + 2 ? time : "";
  const left = prefix + (tool ? " " + targetText(tool.tool, room - 1 - (right ? right.length + 2 : 0)) : "");
  return truncateToWidth(left + (right ? " ".repeat(Math.max(2, width - visibleWidth(left) - right.length)) + muted(right) : ""), width);
}
