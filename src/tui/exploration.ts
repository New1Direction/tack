import { truncateToWidth, type Component } from "@earendil-works/pi-tui";
import { muted, success } from "./theme.ts";
import type { ToolEntry } from "./tool-entry.ts";

/** Only successful consecutive inspections may be folded. The active operation stays visible. */
export class Exploration implements Component {
  readonly entries: ToolEntry[] = [];
  constructor(private expanded: () => boolean) {}
  render(width: number) {
    const n = this.entries.length;
    if (n < 4 || this.expanded()) return this.entries.flatMap(e => e.render(width));
    const counts = new Map<string, number>();
    for (const entry of this.entries) {
      const label = entry.tool.done === "Listed" ? "listing" : entry.tool.done === "Read" ? "read" : "search";
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    const detail = [...counts].map(([key, count]) => `${count} ${key}${count === 1 ? "" : key === "search" ? "es" : "s"}`).join(", ");
    return [truncateToWidth(`  ${success("✓")} Explored ` + detail + muted("  ▸ Ctrl+O"), width)];
  }
  invalidate() {}
}
