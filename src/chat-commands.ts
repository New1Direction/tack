import type { ChatView } from "./chat-view.ts";
import { saveChatModel, setupProvider, type SetupOptions } from "./chat-providers.ts";
import { PRICED_MODELS } from "./pricing.ts";
import { lookupProvider } from "./providers/custom.ts";
import { effortLevels } from "./providers/effort.ts";
import type { AccountModel, AccountModels } from "./providers/account-models.ts";
import { allProviders, defaultModel } from "./providers/index.ts";
import { parseSandboxCommand, type SandboxCommand } from "./sandbox-command.ts";

export interface ChatCommand { name: string; description: string; extension?: string }
export interface ModelChoice { provider: string; model: string; label?: string }

export const COMMANDS: ChatCommand[] = [
  { name: "model", description: "Choose a provider and model for this chat" },
  { name: "provider", description: "Choose a provider and remember it for future chats" },
  { name: "login", description: "Sign in or add an API key privately" },
  { name: "cd", description: "Browse folders or recent projects · /cd <folder>" },
  { name: "effort", description: "Set reasoning effort for this model" },
  { name: "help", description: "Show commands and keyboard shortcuts" },
  { name: "clear", description: "Start a fresh chat and keep the previous run on disk" },
  { name: "compact", description: "Summarize older context with one model call" },
  { name: "sandbox", description: "Check the sandbox or change it with on or off" },
  { name: "plan", description: "Show task steps · /plan step one | step two · /plan done" },
  { name: "diff", description: "Inspect tracked edits in this chat" },
  { name: "undo", description: "Preview or restore a single edit · /undo [path]" },
  { name: "redo", description: "Preview or reapply an undone edit · /redo [path]" },
  { name: "context", description: "Last request context, window and cache" },
  { name: "cost", description: "Token usage and estimated cost" },
  { name: "resume", description: "Find a past chat · /resume <ID> to continue" },
  { name: "rename", description: "Set a local session title" },
  { name: "copy", description: "Copy the last response to the terminal clipboard" },
  { name: "theme", description: "Set workspace theme: default, violet, amber or plain" },
  { name: "notify", description: "Completion bell: on or off" },
  { name: "exit", description: "Finish the run and leave Tack" },
];

/** Local suggestions only. A provider or plan may offer a different set of models. */
export function modelChoices(current: ModelChoice, live?: AccountModel[]): ModelChoice[] {
  const choices: ModelChoice[] = [];
  const providers = new Set([current.provider, ...allProviders()]);
  for (const provider of providers) {
    if (provider === current.provider && live) {
      for (const { model, label } of live) choices.push({ provider, model, label });
      continue;
    }
    const ids = new Set([provider === current.provider ? current.model : undefined, defaultModel(provider)]);
    if (provider === "claude-sub") for (const id of ["default", "opus", "sonnet", "haiku", "fable"]) ids.add(id);
    const prefix = provider === "claude-api" || provider === "claude-sub" ? "claude-" : ["chatgpt-sub", "openai-api"].includes(provider) ? "gpt-" : null;
    if (prefix) for (const id of PRICED_MODELS) if (id.startsWith(prefix)) ids.add(id);
    const catalog = lookupProvider(provider === "gemini-sub" ? "gemini" : provider);
    for (const id of Object.keys(catalog?.models ?? {})) ids.add(id);
    for (const model of ids) if (model) choices.push({ provider, model });
  }
  return choices;
}

function parseModel(args: string, current: ModelChoice): ModelChoice {
  const [first, second, extra] = args.split(/\s+/);
  const named = allProviders().includes(first!);
  if (extra || (!named && second)) throw new Error("Use /model [provider] <model> or /model for the picker.");
  const provider = named ? first! : current.provider;
  const model = named ? second ?? defaultModel(provider) : first;
  if (!model || /[\x00-\x1f\x7f]/.test(model)) throw new Error(`Use /model ${provider} <model>.`);
  return { provider, model };
}

type Input = Pick<ChatView, "read" | "activity" | "commands" | "chooseModel" | "chooseEffort" | "setModel"
  | "local" | "chooseProvider" | "chooseWorkspace" | "readPrivate" | "readPrompt" | "restoreDraft">;
interface Handlers {
  current: ModelChoice;
  showProviderPicker?: boolean;
  setup?: SetupOptions;
  account?: AccountModels;
  effort?: string;
  setEffort?: (value: string | undefined) => void;
  select: (next: ModelChoice, effort?: string) => string;
  sandbox: (command: SandboxCommand) => string;
  resume?: (id: string) => string | typeof CLEAR;
  cd?: (path: string) => string | typeof CLEAR;
  compact?: () => Promise<string>;
  extensions?: ChatCommand[];
  extension?: (text: string) => Promise<string | null>;
}

function help(commands: ChatCommand[], active: boolean): string {
  return [
    "Chat commands",
    ...commands.map(c => `  /${c.name}  ${c.description}${c.extension ? ` (${c.extension})` : ""}`),
    ...(active ? [] : ["Installed extension commands appear after the first message."]),
    "Use /login chatgpt for browser sign-in. Enter API keys only in the hidden prompt.",
    "Use /model [provider] <model> to switch directly. The next request shares this chat with that provider.",
    "Click the model or effort in the footer. /reasoning is an alias for /effort. Use /effort default to reset.",
    "↑↓ select or recall history · Tab complete · Esc cancel · Enter send · Shift+Enter newline",
    "While working: Enter queue · /steer <message> at next turn · Esc interrupt at safe boundary",
    "Ctrl+L clear view · Ctrl+R search history · @file Tab complete · /resume ?text search",
    "Ctrl+O toggle tool output · Ctrl+C quit · // send a literal leading slash",
  ].join("\n");
}

export const CLEAR = Symbol("clear");

/** Only a regular message (or an escaped slash) may reach the provider. */
export async function readChatMessage(chat: Input, handlers: Handlers): Promise<string | null | typeof CLEAR> {
  const commands = COMMANDS.concat(handlers.extensions ?? []);
  chat.commands?.(commands);
  let current = handlers.current;
  let firstPick = !current.provider && handlers.showProviderPicker !== false;
  let effort = handlers.effort;
  chat.setModel?.(current, effort);
  const levels = (choice: ModelChoice) => handlers.account?.levels(choice.provider, choice.model) ?? effortLevels(choice.provider, choice.model);
  const discover = async (provider: string, refresh: boolean) => {
    try { return await handlers.account?.list(provider, refresh); }
    catch { chat.activity("Couldn’t load account models. Showing local suggestions. Availability may vary."); }
  };
  for (;;) {
    const text = firstPick ? "/provider" : (await chat.read())?.trim();
    firstPick = false;
    if (text === undefined) return null;
    if (!text) continue;
    if (!text.startsWith("/") || text.startsWith("//")) {
      if (!current.provider) {
        chat.restoreDraft?.(text);
        chat.activity("Choose a provider first. Your draft is saved. Press Enter again to send after setup.");
        firstPick = true;
        continue;
      }
      return text.startsWith("//") ? text.slice(1) : text;
    }
    const [, raw, rest] = /^\/(\S*)([\s\S]*)$/.exec(text)!;
    const name = raw!.toLowerCase(), args = rest!.trim();
    try {
      if (args && ["help", "clear", "compact", "exit"].includes(name)) {
        chat.activity(`Use /${name} without arguments.`);
      } else if (name === "exit") return null;
      else if (name === "clear" || name === "new") return CLEAR;
      else if (name === "resume" && args && !args.startsWith("?")) {
        const result = handlers.resume?.(args);
        if (result === CLEAR) return CLEAR;
        chat.activity(result ?? "Cannot switch sessions here.");
      } else if (["resume", "plan", "context", "cost", "diff", "copy", "theme", "notify", "rename", "undo", "redo"].includes(name)) {
        chat.activity(await chat.local?.(name, args) ?? "Unavailable in this view.");
      }
      else if (name === "cd") {
        const path = !args && chat.chooseWorkspace ? await chat.chooseWorkspace() : args;
        if (path === null) continue;
        const result = handlers.cd?.(path);
        if (result === CLEAR) return CLEAR;
        chat.activity(result ?? "Use /cd <project folder>.");
      } else if (name === "help" || !name) chat.activity(help(commands, !!handlers.extension));
      else if (name === "sandbox") {
        const command = parseSandboxCommand(text);
        chat.activity(command ? handlers.sandbox(command) : "Use /sandbox, /sandbox on or /sandbox off.");
      } else if (name === "compact") {
        chat.activity(handlers.compact ? await handlers.compact() : "Nothing to compact yet. Start a conversation first.");
      } else if (name === "effort" || name === "reasoning") {
        if (!current.provider) { chat.activity("Choose a provider with /provider first."); continue; }
        await discover(current.provider, false);
        const options = ["default", ...levels(current)];
        if (options.length === 1 && !args && !effort) {
          chat.activity(`${current.model} uses provider defaults. No adjustable effort is listed.`);
          continue;
        }
        const selected = args ? args.toLowerCase() : await chat.chooseEffort?.(options, effort ?? "default");
        if (selected === null) continue;
        if (!selected || !options.includes(selected)) {
          chat.activity(`Effort for ${current.model} must be ${options.join(", ")}.`);
          continue;
        }
        const value = selected === "default" ? undefined : selected;
        handlers.setEffort?.(value);
        effort = value;
        chat.setModel?.(current, effort);
        chat.activity(`Reasoning effort set to ${selected}.`);
      } else if (name === "model" || name === "provider" || name === "login") {
        const setup = name !== "model";
        const direct = setup ? await setupProvider(chat, args.toLowerCase(), name === "login", current, handlers.setup ?? {})
          : args ? parseModel(args, current) : undefined;
        if (direct === null) {
          if (!current.provider) chat.activity("Use /provider to choose a provider or /login to sign in.");
          continue;
        }
        if (direct && !direct.provider) { chat.activity("Choose a provider with /provider first."); continue; }
        const live = await discover(direct?.provider ?? current.provider, setup || !direct);
        if (live && !live.length) {
          chat.activity("This account listed no compatible models. Check the account or choose another provider.");
          if (direct) continue;
        }
        let pickedDirect = direct;
        if (pickedDirect && !pickedDirect.model) {
          if (live && live.length) {
            const picked = live.length === 1 || !chat.chooseModel
              ? { provider: pickedDirect.provider, model: live[0]!.model }
              : await chat.chooseModel(live.map(({ model, label }) => ({ provider: pickedDirect!.provider, model, label })));
            if (!picked) continue;
            pickedDirect = { provider: picked.provider, model: picked.model };
          } else {
            chat.activity(`Connected ${pickedDirect.provider}. Use /model ${pickedDirect.provider} <model> to choose a model.`);
            continue;
          }
        }
        const next = pickedDirect ?? await chat.chooseModel?.(modelChoices(current, live));
        if (next === undefined) chat.activity(`Current model is ${current.provider} ${current.model}. Use /model [provider] <model>.`);
        else if (next && (setup || next.provider !== current.provider || next.model !== current.model)) {
          let chosen = { provider: next.provider, model: next.model };
          const available = !pickedDirect && chosen.provider !== current.provider ? await discover(chosen.provider, true) : live;
          if (chosen.provider === "chatgpt-sub" && available && !available.some(m => m.model === next.model)) {
            chat.activity(`${next.model} isn't listed for this account.`);
            if (!available.length || !chat.chooseModel) continue;
            const pick = await chat.chooseModel(available.map(({ model, label }) => ({ provider: chosen.provider, model, label })));
            if (!pick) continue;
            chosen = { provider: pick.provider, model: pick.model };
            if (chosen.provider === current.provider && chosen.model === current.model) continue;
          }
          const reset = effort !== undefined && !levels(chosen).includes(effort);
          const notice = handlers.select(chosen, reset ? undefined : effort);
          current = chosen;
          if (reset) effort = undefined;
          chat.setModel?.(current, effort);
          if (handlers.setup && !handlers.setup.customEndpoint && (setup || handlers.setup.remember)) {
            try { saveChatModel(current); handlers.setup.remember = true; }
            catch { chat.activity("Using this choice for now. Couldn’t save your chat default."); }
          }
          chat.activity(`Switched to ${chosen.provider} · ${chosen.model}.${notice}${reset ? " Effort reset to default." : ""}`);
        }
      } else {
        const shown = await handlers.extension?.(text);
        chat.activity(shown ?? `Unknown command /${raw}. Type /help for commands or // to send a leading slash.`);
      }
    } catch (e) {
      chat.activity(e instanceof Error ? e.message : String(e));
    }
  }
}
