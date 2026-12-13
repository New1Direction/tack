import { truncateToWidth, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";
import { diff, type Change } from "../changes.ts";
import type { ChatActions, QueuedMessage } from "../chat-view.ts";
import { sanitize } from "../sanitize.ts";
import { listRuns } from "../session.ts";
import { accent, failure, muted, setTheme, singleLine, success, warn } from "./theme.ts";
import { branch, preferences, savePreferences, type Preferences } from "./workspace.ts";

export function highlightCode(code: string) {
  return sanitize(code).split("\n").map(line => line.replace(/(\/\/.*$|# .*$)|("[^"\n]*"|'[^'\n]*')|\b(const|let|var|new|class|def|fn|async|await|return|export|import|from|if|else|for|while|in|function|true|false|null|type|interface|throw|try|catch|pub)\b/g,
    (token, comment, string) => comment ? muted(token) : string ? success(token) : accent(token)));
}

export class Preview implements Component {
  readonly patch;
  constructor(change: Change, private expanded: () => boolean) { this.patch = diff(change); }
  render(width: number) {
    const { rows, added, removed } = this.patch;
    const open = this.expanded();
    const folded = !open && rows.length > 10;
    const clip = (s: string) => truncateToWidth("    " + s, width);
    const out = [clip(success(`+${added}`) + failure(` −${removed}`) + (folded ? muted("  ▸ Ctrl+O for full diff") : ""))];
    if (!folded) for (const row of rows) {
      const paint = row.startsWith("+") ? success : row.startsWith("-") ? failure : muted;
      const clean = paint(singleLine(row));
      if (open && width > 5) out.push(...wrapTextWithAnsi(clean, width - 4).map(l => "    " + l));
      else out.push(clip(clean));
    }
    return out;
  }
  invalidate() {}
}

export class Dashboard {
  prefs: Preferences;
  git: string;
  actions?: ChatActions;
  queue: QueuedMessage[] = [];
  stopping = false;
  history: string[] = [];
  reply = "";
  preview = "";
  context = "";
  cost = "";
  percent?: number;
  plan: { text: string; done: boolean }[] = [];
  edits = new Map<string,{ added: number; removed: number }>();
  constructor(readonly root: string) {
    this.prefs = preferences(root);
    this.git = branch(root);
    setTheme(this.prefs.theme);
  }
  edit(path: string, patch: {added:number; removed:number}) {
    const stat = this.edits.get(path) ?? { added:0, removed:0 };
    stat.added += patch.added; stat.removed += patch.removed;
    this.edits.set(path,stat);
  }
  summary() {
    return [...this.edits].map(([file,s]) => `${singleLine(file)}  +${s.added} −${s.removed}`).join("\n");
  }
  planText() {
    return this.plan.map((s,i) => `${s.done ? "✓" : i === this.plan.findIndex(t => !t.done) ? "◐" : "○"} ${s.text}`).join("\n") || "No plan. Use /plan Inspect | Implement | Test, then /plan done to advance.";
  }
  observe(text: string) {
    const steps = [...text.matchAll(/^\s*[-*] \[([xX ])\] (.+)$/gm)];
    if (steps.length >= 2) this.plan = steps.map(m => ({done: m[1] !== " ", text: singleLine(m[2]!)}));
  }
  lines(width: number, active: boolean) {
    const rows: string[] = [];
    if (active && this.preview) for (const line of this.preview.trimEnd().split("\n").slice(-3)) rows.push(muted("  │ " + singleLine(line)));
    const index = this.plan.findIndex(s => !s.done);
    if (index >= 0) rows.push(accent(`  Step ${index+1}/${this.plan.length}  `) + this.plan[index]!.text);
    if (this.queue.length) rows.push(muted(`  ↳ ${this.queue.length} pending · ` + (this.queue[0]!.steer ? "Steer: " : "Queued: ") + singleLine(this.queue[0]!.text)));
    if (this.stopping && active) rows.push(warn("  ■ Stopping at the next safe boundary…"));
    return rows.map(l => truncateToWidth(l, width));
  }
  local(command: string, args: string) {
    switch(command) {
      case "context": return this.context || "No request measured yet.";
      case "cost": return this.cost || "No usage measured yet.";
      case "plan": {
        if (args === "done") { const step = this.plan.find(s => !s.done); if (step) step.done = true; }
        else if (args === "clear") this.plan = [];
        else if (args) this.plan = args.split("|").map(x => singleLine(x.trim())).filter(Boolean).map(text => ({text,done:false}));
        return this.planText();
      }
      case "theme":
        if (!["default", "violet", "amber", "plain"].includes(args)) return "Use /theme default, violet, amber or plain.";
        setTheme(args); this.prefs.theme = args; break;
      case "notify":
        if (args !== "on" && args !== "off") return "Use /notify on or /notify off for the completion bell.";
        this.prefs.notify = args === "on"; break;
      case "rename": {
        if (!args || !this.actions) return "Use /rename <title> in an active chat.";
        this.prefs.titles = {...this.prefs.titles, [this.actions.runId]:singleLine(args).slice(0,120)};
        break;
      }
      case "resume": {
        const query = args.slice(1).trim().toLowerCase();
        const rows = listRuns(this.root).reverse().filter(r => r.runId !== this.actions?.runId).map(r => {
          const title = this.prefs.titles?.[r.runId] ?? r.task;
          return `${r.runId.slice(-16)}  ${r.reason}  ${singleLine(title).slice(0,100)} · ${r.model} · ${r.turns ?? "?"} turns`;
        }).filter(s => s.toLowerCase().includes(query));
        return rows.length ? "Past sessions · /resume <ID> · /resume ?search\n" + rows.slice(0,20).join("\n") : "No matching sessions in this workspace.";
      }
      default: return this.actions?.changes(command, args) ?? "Start a task first.";
    }
    savePreferences(this.root, this.prefs);
    return `Saved ${command}: ${singleLine(args)}`;
  }
}
