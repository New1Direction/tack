import { truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";
import type { ToolCall, ToolResult } from "../types.ts";
import { sanitize } from "../sanitize.ts";
import { accent, failure, muted, singleLine, success } from "./theme.ts";
import { describe, summarize, targetText } from "./tool-format.ts";

/** One row for the lifetime of a call. Don't retain edit bodies in the transcript. */
export class ToolEntry implements Component {
  readonly tool: ReturnType<typeof describe>;
  private output = "";
  private summary = "";
  private failed = false;
  constructor(call: ToolCall, workspace: string, private readonly expanded: () => boolean) {
    this.tool = describe(call, workspace);
  }

  finish(result: ToolResult, ok: boolean) {
    this.output = sanitize(result.content);
    this.failed = !ok;
    this.summary = singleLine(summarize(result.name, this.output, this.failed));
    if (result.name === "read" && this.output.startsWith("Directory: ")) this.tool.done = "Listed";
    if (result.name === "edit" && this.summary === "unchanged") this.tool.done = "Checked";
  }

  render(width: number): string[] {
    const mark = this.failed ? failure("✗") : this.summary ? success("✓") : accent("◐");
    const verb = this.summary && !this.failed ? this.tool.done : this.tool.active;
    const prefix = `  ${mark} ` + muted(verb.padEnd(width >= 48 ? 9 : 0)) + " ";
    const room = Math.max(0, width - visibleWidth(prefix));
    const detail = visibleWidth(this.summary) + 2;
    const inline = !!this.summary && detail + Math.min(24, visibleWidth(this.tool.target)) <= room;
    const main = prefix + targetText(this.tool, room - (inline ? detail : 0));
    const paint = this.failed ? failure : muted;
    const gap = " ".repeat(Math.max(2, width - visibleWidth(main) - visibleWidth(this.summary)));
    const rows = [truncateToWidth(main + (inline ? gap + paint(this.summary) : ""), width)];
    if (!inline && this.summary) rows.push(truncateToWidth("    └ " + paint(this.summary), width));
    if (this.expanded() && this.output) {
      const gutter = width >= 12 ? muted("    │ ") : "";
      const room = Math.max(1, width - visibleWidth(gutter));
      for (const line of wrapTextWithAnsi(this.output, room)) rows.push(gutter + truncateToWidth(line, room));
    }
    return rows;
  }
  invalidate(): void {}
}
