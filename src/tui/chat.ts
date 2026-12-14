/**
 * The terminal chat, built on pi-tui (MIT, https://github.com/earendil-works/pi). Loaded only when a chat
 * opens; headless runs, --json, the GitHub Action and `tack verify` never load it.
 *
 * Everything shown from the model or a tool goes through sanitize() first, so it can't move the cursor,
 * write the clipboard, set hyperlinks or paint a fake prompt. Markdown links print their address instead of
 * becoming hyperlinks.
 */
import { scratchHome, workspaceLabel } from "../chat-workspace.ts";
import { projectRows, rememberProject, type ProjectRow } from "./projects.ts";
import {
  Container, Editor, Markdown, ProcessTerminal, setCapabilityOverrides, Spacer, ScrollView, TuiAltScreen, TuiMainScreen, VStack,
  decodePrintableKey, fuzzyFilter, isKeyRelease, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component, type OverlayHandle, type Terminal, type TUI, type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { frameClock } from "../anim/clock.ts";
import { config, firstLaunch } from "../anim/config.ts";
import { SceneLines } from "../anim/display.ts";
import { Dashboard, Preview, highlightCode } from "./dashboard.ts";
import { Exploration } from "./exploration.ts";
import { filenames, branch } from "./workspace.ts";
import type { ChatActions, QueuedMessage } from "../chat-view.ts";
import type { Change } from "../changes.ts";
import { activityLine, LiveActivity } from "./activity.ts";
import { copyText, localMac } from "./clipboard.ts";
import { ToolEntry } from "./tool-entry.ts";
import { accent, accentBold, bold, color, muted, singleLine, style, warn } from "./theme.ts";
import { atTime, initialState, logo, reduce, type AnimEvent, type Scene } from "../anim/state.ts";
import type { ChatView } from "../chat-view.ts";
import type { ChatCommand, ModelChoice } from "../chat-commands.ts";
import type { ProviderChoice } from "../chat-providers.ts";
import { sanitize } from "../sanitize.ts";
import type { EscapeRequest } from "../tools.ts";
import type { ToolCall, ToolResult } from "../types.ts";
import { ApprovalGate, RawReads } from "./approval.ts";

const STREAM_FLUSH_MS = 33;
const selectTheme = { selectedPrefix: accent, selectedText: bold, description: muted, scrollInfo: muted, noMatch: muted };
const markdownTheme = {
  highlightCode,
  heading: bold, link: accent, linkUrl: muted, code: style("33"), codeBlock: (s: string) => s, codeBlockBorder: muted,
  quote: muted, quoteBorder: muted, hr: muted, listBullet: accent, bold, italic: style("3"),
  strikethrough: style("9"), underline: style("4"),
};

/** One line or paragraph of the conversation, wrapped to the width. */
class Line implements Component {
  constructor(private readonly label: string, private readonly text: string, private readonly paint: (s: string) => string = (s) => s) {}
  render(width: number): string[] {
    return wrapTextWithAnsi(this.label + this.text, Math.max(1, width - 2)).map((l) => "  " + this.paint(l));
  }
  invalidate(): void {}
}

/** Add a visual hint after pi-tui's cursor, never to the draft or its history. */
class PromptEditor extends Editor {
  hint?: () => string;
  override handleMouse(event: TuiMouseEvent) {
    // Only a single click moves the caret. Keep Pi's word/line selection on multi-click.
    if (event.type === "click" && (event.clickCount ?? 1) > 1) return;
    return super.handleMouse(event);
  }
  override render(width: number): string[] {
    const lines = super.render(width);
    const hint = !this.getText() && this.hint?.();
    if (hint && lines[1] && width >= 8) {
      const cursor = lines[1].trimEnd();
      lines[1] = cursor + muted(truncateToWidth(" " + hint, Math.max(0, width - visibleWidth(cursor) - 1)));
    }
    return lines;
  }
}

/** The approval box. Keys reach the gate through the view's input listener, not through focus. */
class ApprovalBox implements Component {
  constructor(private readonly request: EscapeRequest, private readonly gate: ApprovalGate) {}
  render(width: number): string[] {
    const w = Math.max(10, width - 4);
    const mcp = this.request.kind === "mcp";
    const body = [
      warn("! Waiting for your approval"),
      bold(mcp ? "Allow this MCP call?" : "Run outside the sandbox?"),
      "",
      ...wrapTextWithAnsi((mcp ? "Call " : "Command: ") + sanitize(this.request.command), w),
      ...wrapTextWithAnsi("Reason: " + sanitize(this.request.reason), w),
      ...(this.request.cwd ? [muted(truncateToWidth("In: " + sanitize(this.request.cwd), w))] : []),
      "",
      "Type " + bold("yes") + " + Enter to approve · Esc or any other answer to deny",
      muted("Pasted text is ignored."),
      accent("❯ ") + this.gate.text,
    ];
    const rule = muted("─".repeat(Math.max(1, width)));
    return [rule, ...body.flatMap((l) => wrapTextWithAnsi(l, w).map((x) => "  " + x)), rule];
  }
  invalidate(): void {}
}

interface EffortRow { level: string; current: boolean }
type Choice = ModelChoice | EffortRow | ProviderChoice | ProjectRow;
type PickerKind = "model" | "effort" | "provider" | "login" | "project";
type MenuItem = ChatCommand | Choice;

export class TuiChat implements ChatView {
  private readonly tui: TUI;
  private readonly conversation = new Container();
  private editor: Editor;
  private makeEditor() {
    const editor = new PromptEditor(this.tui, {
      borderColor: line => this.pending && line.startsWith("──") ? accent("━━") + muted(line.slice(2)) : muted(line), selectList: selectTheme,
    }, { paddingX: 1 });
    editor.hint = () => this.approval || this.privateInput ? "" : this.picker ? "Type to filter…"
      : this.busy && this.dashboard.actions ? "Queue a follow-up or /steer…" : !this.pending ? ""
      : this.finished ? "Ask a follow-up…" : "Ask Tack anything…";
    editor.disableSubmit = true;
    editor.onSubmit = text => this.submit(text);
    editor.onChange = () => { this.dismissed = undefined; this.selected = 0; this.navigated = false; };
    return editor;
  }
  private readonly raw = new RawReads();
  private readonly settings = config();
  private intro = this.settings.mode === "full" && color !== "plain" && firstLaunch(this.settings.dir);
  private state = initialState("", performance.now());
  private readonly scenes = new SceneLines();
  private running?: ToolEntry;
  private finished = false;
  private stopClock?: () => void;
  private period = 0;
  private pending?: (text: string | null) => void;
  private commandList: ChatCommand[] = [];
  private provider?: string;
  private picker?: { kind: PickerKind; choices: Choice[]; done: (choice: Choice | null) => void };
  private privateInput?: { title: string; hint: string; value: string; hidden: boolean; optional?: boolean; done: (text: string | null) => void };
  private menuStart = 0;
  private menuCount = 0;
  private draft?: string;
  private footerTargets: { start: number; end: number; command: string }[] = [];
  private selected = 0;
  private navigated = false;
  private approval?: { gate: ApprovalGate; handle: OverlayHandle; done: (approved: boolean) => void };
  private streaming?: { md: Markdown; raw: string; dirty: boolean; lastFlush: number; timer?: ReturnType<typeof setTimeout> };
  private expanded = false;
  private usage = "";
  private status = "Ready";
  private closed = false;
  private location: string;
  private scratch = false;
  private browsing = "";
  private dashboard: Dashboard;
  private files?: string[];
  private matchingHistory = false;
  private dismissed?: string;
  private busy = false;

  /** `terminal` is for tests; a chat uses the process's own terminal. */
  constructor(private workspace: string, private model: string, private effort?: string,
    private readonly terminal: Terminal = new ProcessTerminal(), private readonly copy = copyText) {
    this.dashboard = new Dashboard(workspace);
    this.tui = process.env.TACK_MOUSE === "off" || process.env.TERM === "dumb"
      ? new TuiMainScreen(terminal)
      : new TuiAltScreen(terminal, false, undefined, {
        mouse: true,
        copyOnSelect: localMac && process.env.TACK_COPY_ON_SELECT !== "off",
        copySelection: text => this.privateInput || this.approval ? Promise.resolve(false) : this.copy(terminal, text),
        scrollToEndIndicator: () => accent(" ↓ Latest "),
      });
    this.scratch = !!scratchHome(workspace);
    this.location = workspaceLabel(workspace);
    rememberProject(workspace);
    // Links print their address; no hyperlinks or inline images from text the model wrote.
    setCapabilityOverrides({ hyperlinks: false, images: null });
    this.editor = this.makeEditor();
    // A stable layout slot lets a workspace switch discard Pi's history and undo stack.
    const input: Component = {
      render: width => this.editor.render(width),
      handleMouse: e => {
        const result = this.editor.handleMouse(e);
        return result && { ...result, focus: false };
      },
      invalidate: () => this.editor.invalidate(),
    };
    const header: Component = {
      render: w => [truncateToWidth("  " + accentBold("Tack") + "   " + (this.scratch ? bold("Scratch") + "  " : "")
        + singleLine(this.location) + muted(this.scratch ? "  ·  /cd <project>" : this.dashboard.git ? "  ⎇ " + this.dashboard.git : ""), w)],
      invalidate() {},
    };
    const transcript = new Container();
    transcript.addChild(header);
    transcript.addChild(new Spacer(1));
    transcript.addChild(this.conversation);
    const band: Component = { render: w => this.sceneLines(w), handleMouse: e => this.menuMouse(e), invalidate() {} };
    const footer: Component = { render: w => [this.footer(w)], handleMouse: e => this.footerMouse(e), invalidate() {} };
    if (this.tui instanceof TuiAltScreen) {
      const scroll = new ScrollView(transcript, { primary: true, follow: "end", scrollbar: "auto" });
      this.tui.setLayoutRoot(new VStack([{ component: scroll, basis: 0, grow: 1 }, band, input, footer]));
    } else {
      for (const child of [transcript, band, input, footer]) this.tui.addChild(child);
    }
    this.tui.addInputListener((data) => this.onInput(data));
    this.tui.setFocus(this.editor);
    this.tui.start();
    this.raw.attach(process.stdin);
    process.stdin.once("end", this.endInput);
    process.once("exit", this.close);
    process.once("SIGTERM", this.onSignal);
  }

  read(): Promise<string | null> {
    if (this.closed) return Promise.resolve(null);
    this.busy = false;
    this.dashboard.stopping = false;
    this.status = "Ready";
    if (this.draft !== undefined) {
      this.editor.setText(this.draft);
      this.draft = undefined;
    }
    this.editor.disableSubmit = false;
    return new Promise((resolve) => {
      this.pending = resolve;
      this.refresh();
    });
  }

  commands(commands: ChatCommand[]): void { this.commandList = commands; }
  setWorkspace(workspace: string): void {
    this.draft = undefined;
    this.editor = this.makeEditor();
    this.tui.setFocus(this.editor);
    this.workspace = workspace;
    this.dashboard = new Dashboard(workspace);
    this.files = undefined;
    this.scratch = !!scratchHome(workspace);
    this.location = workspaceLabel(workspace);
    rememberProject(workspace);
    this.refresh();
  }
  restoreDraft(text: string): void { this.draft = text; }
  setModel(choice: ModelChoice, effort?: string): void {
    this.effort = effort;
    this.provider = choice.provider;
    this.model = choice.model || "(set model)";
    this.refresh();
  }

  clear(): void {
    this.dashboard = new Dashboard(this.workspace);
    this.busy = false;
    this.files = undefined;
    this.conversation.clear();
    this.running = undefined;
    this.finished = false;
    if (this.tui instanceof TuiAltScreen) this.tui.resetTextSelection();
    this.clearStreamTimer();
    this.streaming = undefined;
    this.usage = "";
    this.expanded = false;
    this.state = initialState("", performance.now());
    this.tui.requestRender(true);
  }

  async chooseModel(choices: ModelChoice[]): Promise<ModelChoice | null> {
    const picked = await this.pick("model", choices);
    return picked && "model" in picked ? picked : null;
  }

  async chooseProvider(choices: ProviderChoice[], login: boolean): Promise<string | null> {
    this.intro = false;
    this.status = "Connecting…";
    const picked = await this.pick(login ? "login" : "provider", choices);
    return picked && "title" in picked ? picked.provider : null;
  }

  // Consume every key here, before the editor, its undo stack or its history can see a secret.
  readPrivate(title: string, hint: string, signal?: AbortSignal): Promise<string | null> {
    if (this.closed || signal?.aborted) return Promise.resolve(null);
    return new Promise(resolve => {
      const cancel = () => done(null);
      const done = (text: string | null) => {
        signal?.removeEventListener("abort", cancel);
        this.privateInput = undefined;
        this.raw.last = "";
        this.refresh();
        resolve(text);
      };
      this.privateInput = { title, hint, value: "", hidden: true, done };
      signal?.addEventListener("abort", cancel, { once: true });
      this.refresh();
    });
  }

  /** Prompts inline for non-secret setup values (provider ID, base URL, model, price). */
  readPrompt(title: string, hint: string, opts?: { optional?: boolean }): Promise<string | null> {
    if (this.closed) return Promise.resolve(null);
    return new Promise(resolve => {
      const done = (text: string | null) => {
        this.privateInput = undefined;
        this.raw.last = "";
        this.refresh();
        resolve(text);
      };
      this.privateInput = { title, hint, value: "", hidden: false, optional: opts?.optional, done };
      this.refresh();
    });
  }

  async chooseEffort(levels: string[], current: string): Promise<string | null> {
    const picked = await this.pick("effort", levels.map(level => ({ level, current: level === current })));
    return picked && "level" in picked ? picked.level : null;
  }

  async chooseWorkspace(): Promise<string | null> {
    this.browsing = "";
    const choice = await this.pick("project", projectRows(this.workspace));
    return choice && "folder" in choice ? choice.folder : null;
  }

  private choose(item: Choice) {
    if ("folder" in item && item.browse && this.picker) {
      try {
        this.picker.choices = projectRows(this.workspace, item.folder);
        this.browsing = item.folder;
        this.editor.setText("");
        this.selected = 0;
      } catch { this.activity("Cannot browse that folder. Choose another or use /cd <path>."); }
      this.refresh();
    } else this.picker?.done(item);
  }

  private pick(kind: PickerKind, choices: Choice[]): Promise<Choice | null> {
    if (this.closed) return Promise.resolve(null);
    this.selected = this.editor.getText() ? 0 : Math.max(0, choices.findIndex(c =>
      "level" in c ? c.current : "provider" in c && c.provider === this.provider && (!("model" in c) || c.model === this.model)));
    return new Promise((resolve) => {
      this.picker = { kind, choices, done: (choice) => {
        this.picker = undefined;
        this.editor.setText("");
        this.refresh();
        resolve(choice);
      } };
      this.refresh();
    });
  }

  approve(request: EscapeRequest): Promise<boolean> {
    if (this.closed || this.dashboard.stopping) return Promise.resolve(false);
    const gate = new ApprovalGate();
    return new Promise((resolve) => {
      const handle = this.tui.showOverlay(new ApprovalBox(request, gate), { anchor: "bottom-center", width: "100%", nonCapturing: true });
      this.approval = {
        gate, handle,
        done: (approved) => {
          handle.hide();
          this.approval = undefined;
          const mcp = request.kind === "mcp";
          this.conversation.addChild(new Line(approved ? "  ✓ " : "  ✗ ",
            approved ? (mcp ? "Approved: this call only" : "Approved: runs once, outside the sandbox") : (mcp ? "Denied: not called" : "Denied: the sandbox stays on"), muted));
          this.refresh();
          resolve(approved);
        },
      };
      this.refresh();
    });
  }

  private readonly live = new LiveActivity();

  retry(info: { attempt: number; waitMs: number; reason: string }) {
    this.live.backoff(info);
    this.refresh();
  }

  event(event: AnimEvent): void {
    if (event.type !== "SubagentCount") this.live.progress(event.type === "Thinking");
    // Provider token counts include reasoning and tool arguments. Only replyDelta
    // means that a response is actually appearing in the conversation.
    if (event.type === "Streaming" && !this.streaming) return;
    const now = performance.now();
    if (event.type === "Thinking" && !this.busy) {
      this.busy = true;
      this.finished = false;
      this.terminal.setTitle("Tack · Working · " + singleLine(this.location));
      if (this.state.phase === "Done" || this.state.phase === "Failed") this.state = initialState("task", now);
    }
    if (!this.state.prompt && event.type === "Thinking") {
      this.intro = false;
      this.state = initialState("task", now);
    }
    // A failed tool is recorded on its row, not a failed request.
    this.state = reduce(this.state, event.type === "ToolEnd" ? { type: "Thinking" } : event, now);
    if (event.type === "Done" || event.type === "Failed") {
      this.finished = true;
      this.busy = false;
      this.terminal.setTitle("Tack · Ready · " + singleLine(this.location));
      if (this.dashboard.prefs.notify && !this.dashboard.queue.length) this.terminal.write("\x07");
      this.dashboard.git = branch(this.workspace);
      this.files = undefined;
      if (this.dashboard.edits.size) {
        this.activity("Tracked edits · " + this.dashboard.edits.size + " files · /diff\n" + this.dashboard.summary());
        this.dashboard.edits.clear();
      }
    }
    this.refresh();
  }

  activity(text: string): void {
    this.add(new Line("◆ ", sanitize(text), muted), true);
  }

  toolCall(call: ToolCall): void {
    this.endStream();
    this.running = new ToolEntry(call, this.workspace, () => this.expanded);
    this.conversation.addChild(this.running);
    this.refresh();
  }

  toolResult(result: ToolResult, ok = !result.is_error): void {
    if (!this.running) this.toolCall({ id: result.tool_call_id, name: result.name, arguments: {} });
    this.dashboard.preview = "";
    this.running!.finish(result, ok);
    if (ok && (result.name === "read" || result.name === "search") && this.conversation.children.at(-1) === this.running) {
      this.conversation.removeChild(this.running!);
      const last = this.conversation.children.at(-1);
      const group = last instanceof Exploration ? last : new Exploration(() => this.expanded);
      if (last !== group) this.conversation.addChild(group);
      group.entries.push(this.running!);
    }
    this.running = undefined;
    this.refresh();
  }

  private clearStreamTimer(): void {
    if (this.streaming?.timer) {
      clearTimeout(this.streaming.timer);
      this.streaming.timer = undefined;
    }
  }

  private flushStream(): void {
    const s = this.streaming;
    if (!s) return;
    this.clearStreamTimer();
    if (!s.dirty) return;
    s.dirty = false;
    s.lastFlush = performance.now();
    s.md.setText(sanitize(s.raw));
    this.refresh();
  }

  replyDelta(delta: string): void {
    if (!delta) return;
    this.live.progress();
    if (!this.streaming) {
      this.state = reduce(this.state, { type: "Streaming", tokens_delta: 0 }, performance.now());
      this.spaceAfterTools();
      const md = new Markdown("", 2, 0, markdownTheme);
      this.conversation.addChild(md);
      this.streaming = { md, raw: delta, dirty: true, lastFlush: 0 };
      this.flushStream();
      return;
    }
    this.streaming.raw += delta;
    this.streaming.dirty = true;
    const elapsed = performance.now() - this.streaming.lastFlush;
    if (elapsed >= STREAM_FLUSH_MS) {
      this.flushStream();
    } else if (!this.streaming.timer) {
      this.streaming.timer = setTimeout(() => this.flushStream(), STREAM_FLUSH_MS - elapsed);
      this.streaming.timer.unref?.();
    }
  }

  replyReset(): void {
    if (!this.streaming) return;
    this.clearStreamTimer();
    this.conversation.removeChild(this.streaming.md);
    this.state = reduce(this.state, { type: "Thinking" }, performance.now());
    this.streaming = undefined;
    this.refresh();
  }

  reply(text: string): void {
    this.intro = false;
    const clean = sanitize(text);
    this.dashboard.reply = clean;
    this.dashboard.observe(clean);
    if (this.streaming) {
      this.clearStreamTimer();
      this.streaming.md.setText(clean);
      this.streaming = undefined;
      this.conversation.addChild(new Spacer(1));
      this.refresh();
      return;
    }
    this.add(new Markdown(clean, 2, 0, markdownTheme), true);
  }

  controls(actions: ChatActions | undefined) {
    this.dashboard.actions = actions;
    if (!actions) {
      // A sealed run cannot accept another command. Leave unsent text available to copy.
      for (const message of this.dashboard.queue) this.activity("Not sent · " + message.text);
      this.updateQueue([]);
    }
  }
  updateQueue(messages: QueuedMessage[]) { this.dashboard.queue = [...messages]; this.refresh(); }
  preview(chunk: string) {
    if (chunk) this.live.progress();
    this.dashboard.preview = (this.dashboard.preview + sanitize(chunk)).slice(-2048);
    this.refresh();
  }
  change(edit: Change) {
    const preview = new Preview(edit, () => this.expanded);
    this.dashboard.edit(edit.path, preview.patch);
    this.conversation.addChild(preview);
    this.refresh();
  }
  async local(command: string, args: string) {
    if (command === "copy") {
      if (!this.dashboard.reply) return "No response to copy.";
      const result = await this.copy(this.terminal, this.dashboard.reply);
      return result === true ? "Copied last response." : result;
    }
    const result = this.dashboard.local(command, args);
    if (command === "theme") this.tui.requestRender(true);
    return result;
  }
  meter(tokens: string, cost: string, usage?: import("../chat-view.ts").UsageDetail): void {
    if (usage) {
      this.dashboard.percent = Math.round(100 * usage.input / usage.window);
      this.dashboard.context = "Last input: " + usage.input + " / " + usage.window + " tokens (" + this.dashboard.percent + "%) · " + usage.cached + " cached\n" + usage.breakdown;
      this.dashboard.cost = tokens + " total tokens · " + usage.output + " output · " + usage.cost + "\n" + usage.totals;
    }
    this.usage = tokens + " tokens" + (cost ? "  ·  " + cost : "");
    this.refresh();
  }

  close = (): void => {
    if (this.closed) return;
    this.clearStreamTimer();
    this.streaming = undefined;
    this.closed = true;
    this.privateInput?.done(null);
    this.picker?.done(null);
    this.approval?.done(false);
    this.ticking(0);
    this.raw.detach(process.stdin);
    process.stdin.off("end", this.endInput);
    process.off("exit", this.close);
    process.off("SIGTERM", this.onSignal);
    this.terminal.setTitle("Tack");
    this.tui.stop();
  };

  /** Text streamed before a tool call stays as it is, with a blank line after it. */
  private endStream(): void {
    if (!this.streaming) return;
    this.flushStream();
    this.streaming = undefined;
    this.conversation.addChild(new Spacer(1));
  }

  private spaceAfterTools(): void {
    const last = this.conversation.children.at(-1);
    if (last instanceof ToolEntry || last instanceof Exploration || last instanceof Preview) this.conversation.addChild(new Spacer(1));
  }

  private add(component: Component, spaced: boolean): void {
    this.endStream();
    this.spaceAfterTools();
    this.conversation.addChild(component);
    if (spaced) this.conversation.addChild(new Spacer(1));
    this.refresh();
  }

  private refresh = (): void => {
    if (!this.closed) this.tui.requestRender();
  };

  private submit(text: string): void {
    const message = text.trim();
    if (!this.pending || !message) return;
    this.matchingHistory = false;
    if (this.tui instanceof TuiAltScreen) this.tui.scrollToBottom();
    this.editor.setText("");
    if (message === "/exit") { this.endInput(); return; }
    const shown = /^\/(login|provider)\s/i.test(message) ? message.split(/\s/)[0]! : message;
    this.editor.addToHistory(shown);
    if (!message.startsWith("/")) this.dashboard.history.unshift(shown);
    this.editor.disableSubmit = true;
    this.intro = false;
    this.state = initialState(/^\/(?!\/)/.test(message) ? "" : message, performance.now());
    this.finished = false;
    this.add(new Line(accentBold("❯ "), sanitize(shown), bold), true);
    this.live.progress();
    this.status = message === "/model" ? "Loading models…" : "Working…";
    const resolve = this.pending;
    this.pending = undefined;
    resolve(message);
    this.refresh();
  }

  private onInput(data: string): { consume: true } | undefined {
    const input = this.privateInput;
    if (input) {
      if (isKeyRelease(data)) return { consume: true };
      if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) input.done(null);
      else if (matchesKey(data, "enter")) {
        if (input.value.trim() || input.optional) input.done(input.value.trim());
      } else if (matchesKey(data, "backspace")) input.value = input.value.slice(0, -1);
      else if (matchesKey(data, "ctrl+u")) input.value = "";
      else {
        const pasted = /^\x1b\[200~([\s\S]*)\x1b\[201~$/.exec(data);
        const text = pasted ? pasted[1]!.trim() : decodePrintableKey(data) ?? data;
        if (/^[\x20-\x7e]+$/.test(text) && input.value.length + text.length <= 16384) input.value += text;
      }
      this.raw.last = "";
      this.refresh();
      return { consume: true };
    }
    if (this.approval) {
      const r = this.approval.gate.key(data, this.raw.last);
      if (r === "approve" || r === "deny") this.approval.done(r === "approve");
      else this.refresh();
      return { consume: true };
    }
    const commandCopy = matchesKey(data, "super+c");
    if (commandCopy || matchesKey(data, "ctrl+c")) {
      if (this.tui instanceof TuiAltScreen && this.tui.hasActiveSelection()) {
        if (!isKeyRelease(data)) void this.tui.copyActiveSelectionToClipboard();
        return { consume: true };
      }
      if (commandCopy || isKeyRelease(data)) return { consume: true };
    }
    if (matchesKey(data, "ctrl+c") && this.editor.getText() && !this.picker) {
      this.editor.setText(""); this.matchingHistory = false; this.refresh(); return {consume:true};
    }
    if (matchesKey(data, "ctrl+c")) { this.endInput(); return { consume: true }; }
    if (matchesKey(data, "ctrl+d") && !this.editor.getText()) { this.endInput(); return { consume: true }; }
    if (matchesKey(data, "ctrl+o")) {
      this.expanded = !this.expanded;
      this.tui.requestRender(true);
      return { consume: true };
    }
    if (!this.picker && matchesKey(data, "ctrl+l")) {
      if (!this.busy) { this.conversation.clear(); this.refresh(); }
      return {consume:true};
    }
    if (this.pending && !this.picker && matchesKey(data,"ctrl+r")) {
      this.matchingHistory = !this.matchingHistory; this.selected = 0; this.refresh(); return {consume:true};
    }
    const menu = this.menu();
    if (!menu && this.busy && this.dashboard.actions && !this.picker && !isKeyRelease(data)) {
      if (matchesKey(data, "escape")) {
        if (!this.dashboard.stopping) { this.dashboard.stopping = true; this.dashboard.actions.interrupt(); this.refresh(); }
        return {consume:true};
      }
      if (matchesKey(data, "enter")) {
        const message = this.editor.getExpandedText().trim();
        const steer = message.startsWith("/steer ");
        if (message && !this.dashboard.stopping) {
          if (message.startsWith("/") && !steer && !message.startsWith("//")) this.activity("Wait for completion to run local commands. Use /steer <message> to guide this task.");
          else {
            this.dashboard.actions.enqueue({text:steer ? message.slice(7).trim() : message.replace(/^\/\//,"/"), steer});
            this.editor.setText(""); this.refresh();
          }
        }
        return {consume:true};
      }
    }
    if (!menu) return undefined;
    const item = menu[this.selected];
    if (matchesKey(data, "escape")) {
      if (this.picker) this.picker.done(null);
      else if (this.matchingHistory || this.mention()) {
        this.dismissed = this.editor.getText(); this.matchingHistory = false;
      } else this.editor.setText("");
    } else if (matchesKey(data, "up") || matchesKey(data, "down")) {
      if (menu.length) this.selected = (this.selected + (matchesKey(data, "up") ? -1 : 1) + menu.length) % menu.length;
      this.navigated = true;
    } else if (item && "name" in item && (this.matchingHistory || this.mention()) && (matchesKey(data,"tab") || matchesKey(data,"enter"))) {
      this.complete(item.name);
    } else if (this.picker?.kind === "project" && matchesKey(data, "backspace") && !this.editor.getText() && this.browsing) {
      const back = this.picker.choices.find(c => "folder" in c && c.label === "..");
      if (back) this.choose(back);
    } else if (matchesKey(data, "tab") && item) {
      if ("folder" in item) {
        if (item.browse) this.choose(item);
      } else this.editor.setText("name" in item ? "/" + item.name + " " : "level" in item ? item.level
        : "title" in item ? item.provider : item.provider + " " + item.model);
    } else if (matchesKey(data, "enter")) {
      if (this.picker) {
        if (item && !("name" in item)) this.choose(item);
      } else if (this.matchingHistory || this.mention()) {
        this.matchingHistory = false; this.dismissed = this.editor.getText();
      } else if (item && "name" in item && (this.navigated || this.editor.getText() === "/")) {
        this.submit("/" + item.name);
      } else return undefined; // A typed command must match exactly. Never run a fuzzy guess.
    } else return undefined;
    this.refresh();
    return { consume: true };
  }

  private footerMouse(event: TuiMouseEvent) {
    if (this.approval || !this.pending || this.menu() || event.type !== "click" || event.button !== "left") return;
    const target = this.footerTargets.find(t => event.x >= t.start && event.x < t.end);
    if (!target) return;
    // The footer is a shortcut, never a way to submit a draft.
    this.draft = this.editor.getExpandedText();
    this.submit(target.command);
    return { handled: true };
  }

  private menuMouse(event: TuiMouseEvent) {
    const menu = this.menu();
    if (this.approval || !menu?.length) return;
    if (event.type === "wheel") {
      this.selected = Math.max(0, Math.min(menu.length - 1, this.selected + (event.wheelDelta ?? 0)));
      this.navigated = true;
      return { handled: true, render: true };
    }
    if (event.type !== "click" || event.button !== "left" || event.y < 1 || event.y > this.menuCount) return;
    const item = menu[this.menuStart + event.y - 1];
    if (!item) return;
    if ("name" in item && (this.matchingHistory || this.mention())) this.complete(item.name);
    else if ("name" in item) this.submit("/" + item.name);
    else this.choose(item);
    return { handled: true };
  }

  private mention() {
    const text = this.editor.getText();
    if (this.picker || this.privateInput || this.approval || !this.pending || this.dismissed === text || text.startsWith("/")) return;
    return /(?:^|\s)@([^\s@]*)$/.exec(text);
  }
  private complete(value: string) {
    const text = this.matchingHistory ? value : this.editor.getText().replace(/@[^\s@]*$/, () => "@" + (value.includes(" ") ? JSON.stringify(value) : value) + " ");
    this.matchingHistory = false;
    this.editor.setText(text); this.refresh();
  }
  private menu(): MenuItem[] | undefined {
    const text = this.editor.getText();
    if (this.picker) {
      // A model ID can belong to both a subscription and a metered API.
      return fuzzyFilter(this.picker.choices, text,
        c => "folder" in c ? c.label : "level" in c ? c.level : "title" in c ? c.provider + " " + c.title : [c.provider, c.model, c.label].filter(Boolean).join(" "),
        c => "model" in c && c.provider !== this.provider ? 12 : 0);
    }
    if (this.matchingHistory && this.pending) return fuzzyFilter(this.dashboard.history,text,x => x).map(name => ({name,description:""}));
    const mention = this.mention();
    if (mention) return fuzzyFilter(this.files ??= filenames(this.workspace),mention[1]!,x => x).slice(0,50).map(name => ({name,description:""}));
    if (this.pending && /^\/[a-z0-9-]*$/i.test(text)) {
      return fuzzyFilter(this.commandList, text.slice(1), c => c.name);
    }
    return undefined;
  }

  private menuLines(menu: MenuItem[], width: number): string[] {
    const count = Math.max(1, Math.min(8, (this.terminal.rows || 24) - 8));
    const start = Math.max(0, Math.min(this.selected - Math.floor(count / 2), menu.length - count));
    this.menuStart = start;
    this.menuCount = Math.min(count, menu.length);
    const title = this.matchingHistory ? "History" : this.mention() ? "Workspace files" : this.picker?.kind === "model" ? "Choose a model · type to filter"
      : this.picker?.kind === "provider" ? "Choose a provider · type to filter"
      : this.picker?.kind === "project" ? this.browsing ? "Browse  " + singleLine(workspaceLabel(this.browsing)) : "Open project · fresh chat"
      : this.picker?.kind === "login" ? "Sign in · choose a provider"
      : this.picker ? `Reasoning effort · ${sanitize(this.model)}` : "Commands";
    const clip = (s: string) => truncateToWidth(s, Math.max(1, width));
    const lines = [clip("  " + bold(title) + muted(menu.length ? `  ${this.selected + 1}/${menu.length}` : "  ·  no matches"))];
    for (const [i, item] of menu.slice(start, start + count).entries()) {
      const active = i + start === this.selected;
      let label: string, detail: string;
      if ("name" in item) {
        label = (this.matchingHistory || this.mention() ? item.name : "/" + item.name).padEnd(11);
        detail = item.description;
      } else if ("folder" in item) {
        label = item.label;
        detail = item.detail;
      } else if ("title" in item) {
        label = item.title.padEnd(23);
        detail = [item.provider === this.provider ? "active" : "", item.detail, item.provider].filter(Boolean).join(" · ");
      } else if ("level" in item) {
        label = item.level.padEnd(10);
        detail = [item.current ? "active" : "", item.level === "default" ? "let the provider choose" : ""].filter(Boolean).join(" · ");
      } else {
        label = item.provider.padEnd(16) + " " + item.model;
        detail = [item.provider === this.provider && item.model === this.model ? "active" : "",
          item.label !== item.model ? item.label : ""].filter(Boolean).join(" · ");
      }
      const clean = sanitize(label).replace(/[\n\t]/g, " ");
      lines.push(clip((active ? accentBold("  ❯ " + clean) : "    " + clean) + muted("  " + sanitize(detail).replace(/\s+/g, " "))));
    }
    if (this.picker?.kind === "model") lines.push(clip(muted("  The next request sends this chat to the chosen provider. Plan access varies.")));
    if (this.picker?.kind === "provider" || this.picker?.kind === "login") {
      lines.push(clip(muted(this.provider ? "  Your next message shares this chat with the provider you choose."
        : "  Tack remembers your choice. Use /provider to switch or /login to sign in.")));
    }
    return lines;
  }

  private endInput = (): void => {
    this.approval?.done(false);
    if (this.privateInput) this.privateInput.done(null);
    else if (this.picker) this.picker.done(null);
    else if (this.pending) {
      const resolve = this.pending;
      this.pending = undefined;
      resolve(null);
    } else process.kill(process.pid, "SIGINT");
    this.close();
  };

  private onSignal = (signal: NodeJS.Signals): void => {
    this.close();
    if (!process.listenerCount(signal)) process.exit(signal === "SIGTERM" ? 143 : 130);
  };

  /** The action stays next to the editor, independent of optional artwork. */
  private sceneLines(width: number): string[] {
    if (this.approval) {
      this.ticking(0);
      return [];
    }
    if (this.privateInput) {
      this.ticking(0);
      const { title, hint, value, hidden, optional } = this.privateInput;
      const shown = value
        ? (hidden ? "●●●●●●●●" : sanitize(value))
        : muted(hidden ? "Input hidden" : optional ? "Optional · press Enter to skip" : "Type value and press Enter");
      return [accentBold(title), ...wrapTextWithAnsi(sanitize(hint), Math.max(1, width - 4)).map(muted), shown]
        .map(l => truncateToWidth("  " + l, width));
    }
    const menu = this.menu();
    if (menu) {
      this.ticking(0);
      return this.menuLines(menu, width);
    }
    const now = performance.now();
    const state = atTime(this.state, now);
    const ended = state.phase === "Done" || state.phase === "Failed";
    const active = !!state.prompt && !this.pending && !ended;
    const rows = this.terminal.rows || 24;
    const rich = width >= 60 && rows >= 20 && this.settings.mode === "full" && color !== "plain";
    const still = this.settings.reducedMotion || this.settings.mode === "off" || color === "plain";
    let scene: Scene | undefined;
    if (rich && this.intro) scene = "tack";
    else if (rich && active && this.settings.scene !== "status") scene = this.settings.scene;
    this.ticking(scene && !still ? 1000 / 30 : active ? (still ? 1000 : 100) : 0);
    const lines: string[] = [];
    if (scene) {
      const height = this.intro ? rows - 8 : Math.min(8, Math.floor(rows / 4));
      lines.push(...this.scenes.draw(scene, state, now, width, height, color, still, false));
    } else if (!this.conversation.children.length && !active && width >= 25 && rows >= 14) {
      const pad = " ".repeat(Math.max(0, Math.floor((width - 23) / 2)));
      lines.push("", ...logo.map(l => pad + accentBold(l)), "");
    }
    if (this.pending && this.scratch && !this.conversation.children.length && rows >= 12) {
      lines.push(truncateToWidth("  " + accentBold("Scratch") + "  " + (width >= 60 ? "No project open.  " : "") + accent("/cd") + muted("  Browse folders & recent projects"), width));
    }
    if (this.pending && !ended && !scene && !this.conversation.children.length && rows >= 18 && width >= 50) {
      lines.push("  " + accent("/resume") + muted("  Recent chats    ") + accent("/help") + muted("  Shortcuts"), "");
    }
    if (rows >= 15) lines.push(...this.dashboard.lines(width, active));
    if (state.active_agents > 1) lines.push(truncateToWidth("  " + state.active_agents + " agents working",width));
    if (active || ended) lines.push(activityLine(state, this.running, width, still, this.live.label(now, this.provider)));
    else if (!this.pending && this.status !== "Ready") lines.push(truncateToWidth("  " + accent(this.status), width));
    return lines;
  }

  private footer(width: number): string {
    this.footerTargets = [];
    if (this.privateInput) {
      const hint = this.privateInput.hidden
        ? " Input hidden  ·  Enter confirm  ·  Ctrl+U clear  ·  Esc cancel"
        : " Enter confirm  ·  Ctrl+U clear  ·  Esc cancel";
      return muted(truncateToWidth(hint, width));
    }
    if (this.picker?.kind === "project") return muted(truncateToWidth(" ↑↓ select · Enter choose · Esc cancel · Backspace up", width));
    if (this.menu()) return muted(truncateToWidth(this.picker || this.matchingHistory || this.mention()
      ? " ↑↓ select · Enter choose · Esc cancel"
      : " ↑↓ select · Tab complete · Enter run · Esc cancel", Math.max(1, width)));
    const active = sanitize([this.provider, this.model].filter(Boolean).join(" / ")).replace(/[\n\t]/g, " ");
    if (this.approval) return "";
    const percent = this.dashboard.percent;
    const context = percent === undefined ? "" : percent + "% ctx";
    if (!this.pending) {
      const keys = this.busy && this.dashboard.actions ? "Enter queue · Esc stop" : width >= 60 ? "Ctrl+O output · Ctrl+C quit" : "Ctrl+C quit";
      const info = singleLine([context, active, this.effort, this.usage].filter(Boolean).join(" · "));
      const left = truncateToWidth(info, Math.max(0, width - keys.length - 4));
      return muted(truncateToWidth(" " + left + " ".repeat(Math.max(1, width - visibleWidth(left) - keys.length - 2)) + keys, width));
    }
    const clickable = this.tui instanceof TuiAltScreen;
    const control = (text: string, command: string, start: number) => {
      const label = text + (clickable ? " ▾" : "");
      this.footerTargets.push({ start, end: start + visibleWidth(label), command });
      return accent(label);
    };
    const level = "Effort " + singleLine(this.effort ?? "default");
    const modelWidth = Math.max(8, width - visibleWidth(level) - 29);
    let line = this.provider ? " " + control(truncateToWidth(active, modelWidth), "/model", 1)
      : " " + control("Choose provider", "/provider", 1);
    const add = (label: string, command: string) => {
      const start = visibleWidth(line) + 3;
      if (start + visibleWidth(label) + (clickable ? 2 : 0) <= width) line += "   " + control(label, command, start);
    };
    const project = this.scratch && !clickable ? "Scratch /cd" : "/cd";
    const spare = () => width - visibleWidth(line);
    if (width < 48) add(project, "/cd");
    add(this.provider ? level : "/login", this.provider ? "/effort" : "/login");
    if (width >= 48 && spare() >= visibleWidth(project) + 18) add(project, "/cd");
    if (context && spare() >= visibleWidth(context) + 16) line += "   " + (percent! >= 85 ? warn : muted)(context);
    if (this.provider && width - visibleWidth(line) >= 32) add("/provider", "/provider");
    const hint = this.provider ? "Enter send" : "/ commands";
    const space = width - visibleWidth(line) - hint.length - 1;
    if (space >= 2) {
      const extra = this.usage && visibleWidth(this.usage) + 5 <= space ? this.usage : space >= 19 ? "Ctrl+O output" : "";
      line += muted(" ".repeat(Math.max(1, space - (extra ? visibleWidth(extra) + 3 : 0))) + (extra ? extra + "   " : "") + hint);
    }
    return truncateToWidth(line, width);
  }

  private ticking(period: number): void {
    if (period === this.period) return;
    this.stopClock?.();
    this.period = period;
    this.stopClock = period ? frameClock(this.refresh, period) : undefined;
  }
}
