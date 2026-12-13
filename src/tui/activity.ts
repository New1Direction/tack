import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { AnimState } from "../anim/state.ts";
import type { ToolEntry } from "./tool-entry.ts";
import { targetText } from "./tool-format.ts";
import { accent, bold, failure, muted, singleLine, success } from "./theme.ts";

export function activityLine(state: AnimState, tool: ToolEntry | undefined, width: number, still: boolean) {
  const seconds = Math.floor(state.elapsed / 1000);
  const time = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  const calls = `${state.tool_calls} ${state.tool_calls === 1 ? "call" : "calls"}`;
  if (state.phase === "Done") return truncateToWidth(`  ${success("✓")} Worked for ${time}` + muted(` · ${calls}`), width);
  if (state.phase === "Failed") return truncateToWidth("  " + failure("✗ Request failed") + " · " + singleLine(state.label), width);
  const spinner = still ? "●" : "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"[Math.floor(state.elapsed / 100) % 10]!;
  const action = tool ? tool.tool.active : state.phase === "ToolStart" ? (state.label === "check" ? "Running checks…" : singleLine(state.label))
    : state.phase === "Streaming" ? "Writing response…" : "Thinking…";
  const prefix = `  ${accent(spinner)} ${bold(action)}`;
  const room = width - visibleWidth(prefix);
  const stats = `${time} · ${calls}`;
  const free = room - (tool ? Math.min(28, visibleWidth(tool.tool.target) + 1) : 0);
  const right = free >= stats.length + 2 ? stats : free >= time.length + 2 ? time : "";
  const left = prefix + (tool ? " " + targetText(tool.tool, room - 1 - (right ? right.length + 2 : 0)) : "");
  return truncateToWidth(left + (right ? " ".repeat(Math.max(2, width - visibleWidth(left) - right.length)) + muted(right) : ""), width);
}
