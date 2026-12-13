import { truncateToWidth, visibleWidth, sliceByColumn } from "@earendil-works/pi-tui";
import type { ToolCall } from "../types.ts";
import { bold, muted, singleLine } from "./theme.ts";

export function describe(call: ToolCall, workspace: string) {
  const args = call.arguments;
  const path = singleLine(String(args.path ?? ""));
  const root = singleLine(workspace).replace(/\/$/, "") + "/";
  const file = path.startsWith(root) ? path.slice(root.length) || "." : path;
  switch (call.name) {
    case "read": return { active: file === "." || file.endsWith("/") ? "Exploring" : "Reading", done: "Read", target: file, file: true };
    case "edit": return { active: "Editing", done: "Edited", target: file, file: true };
    case "search": return { active: "Searching", done: "Searched", target: `“${singleLine(String(args.pattern ?? ""))}”` + (file && file !== "." ? ` in ${file}` : "") };
    case "bash": case "bash_outside_sandbox":
      return { active: "Running", done: "Ran", target: singleLine(String(args.command ?? "")) };
    default: return { active: "Calling", done: "Called", target: singleLine(call.name) };
  }
}

export function targetText(tool: ReturnType<typeof describe>, width: number): string {
  if (width < 1) return "";
  let text = tool.target;
  if (!tool.file) return truncateToWidth(text, width);
  const length = visibleWidth(text);
  if (length > width) text = "…" + sliceByColumn(text, length - width + 1, width - 1, true);
  const split = text.lastIndexOf("/") + 1;
  return muted(text.slice(0, split)) + bold(text.slice(split));
}

// Only summarize metadata actually reported by the tool. Never infer a diff from replacement text.
export function summarize(name: string, output: string, failed: boolean) {
  const lines = output.split("\n");
  const first = lines[0] ?? "";
  if (name === "read") {
    const file = /^File: .* \(lines (\d+)-(\d+) of \d+\)$/.exec(first);
    if (file) return `lines ${file[1]}–${file[2]}`;
    const dir = /^Directory: .* \((\d+ entries)\)$/.exec(first);
    if (dir) return dir[1]!;
  }
  if (name === "edit") {
    const update = /^Updated .*: (\d+) replacement\(s\), first at line (\d+)$/.exec(first);
    if (update) return update[1] === "1" ? `line ${update[2]}` : `${update[1]} replacements`;
    const write = /^Wrote \d+ bytes \((\d+ lines)\)/.exec(first);
    if (write) return write[1]!;
    if (first.startsWith("Unchanged ")) return "unchanged";
  }
  if (name === "search") {
    if (/^No (files match|matches for) /.test(first)) return "no matches";
    const count = /^(\d+(?:\+\d+)? (?:files|matches)) in /.exec(first);
    if (count) return count[1]!;
  }
  if (name === "bash" || name === "bash_outside_sandbox") {
    const code = /^exit_code: (.+)/.exec(first)?.[1];
    if (code) {
      lines.shift();
      const counts = /^ *(\d+) pass\n(?: *\d+ (?:skip|todo)\n)* *(\d+) fail$/m.exec(output);
      if (counts) return `${counts[1]} passed, ${counts[2]} failed` + (code === "0" ? "" : ` · exit ${code}`);
      if (code !== "0") {
        const stderr = lines.indexOf("--- stderr ---");
        const reason = lines.slice(stderr + 1).find(l => l.trim() && l !== "--- stdout ---");
        return `exit ${code}` + (reason ? ` · ${reason.trim()}` : "");
      }
      if (!lines.length) return "exit 0";
    }
  }
  return lines.map(l => l.trim()).find(l => l && !/^--- std(out|err) ---$/.test(l)) || (failed ? "Tool failed" : "No output");
}
