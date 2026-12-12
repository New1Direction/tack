/**
 * The run browser: `tack runs` in a terminal. ↑/↓ choose, Enter resumes the run in a chat, Esc or q quits.
 * Columns are sized to the runs shown; only the task text is shortened, never the ID or the outcome.
 */
import { matchesKey, ProcessTerminal, truncateToWidth, TuiMainScreen, visibleWidth, type Component, type Terminal } from "@earendil-works/pi-tui";
import { sanitize } from "../sanitize.ts";
import type { RunSummary } from "../session.ts";

const reset = "\x1b[0m";
const dim = (s: string) => `\x1b[2m${s}${reset}`, bold = (s: string) => `\x1b[1m${s}${reset}`;
const cyan = (s: string) => `\x1b[36m${s}${reset}`, green = (s: string) => `\x1b[32m${s}${reset}`, red = (s: string) => `\x1b[31m${s}${reset}`;
const ID_CHARS = 16;

const pad = (s: string, w: number, right = false) => {
  const gap = " ".repeat(Math.max(0, w - visibleWidth(s)));
  return right ? gap + s : s + gap;
};

/** The table rows as plain cells, newest first. */
export function runCells(rows: RunSummary[]): string[][] {
  return [...rows].reverse().map((r) => [
    r.runId.slice(-ID_CHARS),
    r.reason,
    r.turns === null ? "?" : String(r.turns),
    r.costUsd === null ? "-" : `$${r.costUsd.toFixed(2)}`,
    (r.parent ? `↳ ${r.parent.slice(-ID_CHARS)}${r.at === null ? "" : `@r${r.at}`}  ` : "") + sanitize(r.task).replace(/\s+/g, " "),
  ]);
}

/** Lays out cells in columns at `width`: fixed columns at their widest value, the last one fills what is left. */
export function layoutRuns(cells: string[][], width: number): string[] {
  if (!cells.length) return [];
  const fixed = [0, 1, 2, 3].map((c) => Math.max(...cells.map((row) => visibleWidth(row[c]!))));
  const used = 2 + fixed.reduce((a, b) => a + b + 2, 0);
  return cells.map((row) => {
    const [id, reason, turns, cost, task] = row as [string, string, string, string, string];
    const head = [pad(id, fixed[0]!), pad(reason, fixed[1]!), pad(turns, fixed[2]!, true), pad(cost, fixed[3]!, true)].join("  ");
    return truncateToWidth(head + "  " + task, Math.max(1, width - 2));
  });
}

class RunList implements Component {
  selected = 0;
  private readonly lines: (w: number) => string[];
  constructor(private readonly cells: string[][], private readonly reasons: string[], private readonly height: () => number) {
    this.lines = (w) => layoutRuns(this.cells, w);
  }
  render(width: number): string[] {
    const rows = this.lines(width);
    const visible = Math.max(3, this.height() - 4);
    const first = Math.min(Math.max(0, this.selected - visible + 1), Math.max(0, rows.length - visible));
    const out = [bold("  Runs in this workspace") + dim("   ↑↓ choose · Enter resume in a chat · Esc quit"), ""];
    rows.slice(first, first + visible).forEach((line, i) => {
      const index = first + i;
      const reason = this.reasons[index]!;
      // Color the outcome column only; the rest stays plain.
      const colored = line.replace(reason, reason === "completed" || reason === "verified" ? green(reason) : red(reason));
      out.push(index === this.selected ? cyan("❯ ") + bold(colored) : "  " + colored);
    });
    if (rows.length > visible) out.push(dim(`  ${this.selected + 1} of ${rows.length}`));
    return out;
  }
  invalidate(): void {}
}

/** Shows the list and returns the chosen run ID, or null if the person quits. */
export function browseRuns(rows: RunSummary[], terminal: Terminal = new ProcessTerminal()): Promise<string | null> {
  if (!rows.length) return Promise.resolve(null);
  const newestFirst = [...rows].reverse();
  const tui = new TuiMainScreen(terminal);
  const list = new RunList(runCells(rows), newestFirst.map((r) => r.reason), () => terminal.rows || 24);
  tui.addChild(list);
  return new Promise((resolve) => {
    const done = (id: string | null) => { tui.stop(); resolve(id); };
    tui.addInputListener((data) => {
      if (matchesKey(data, "up")) list.selected = Math.max(0, list.selected - 1);
      else if (matchesKey(data, "down")) list.selected = Math.min(newestFirst.length - 1, list.selected + 1);
      else if (matchesKey(data, "enter")) done(newestFirst[list.selected]!.runId);
      else if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c") || data === "q") done(null);
      tui.requestRender();
      return { consume: true };
    });
    tui.start();
  });
}
