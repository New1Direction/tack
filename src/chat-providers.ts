import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ModelChoice } from "./chat-commands.ts";
import type { ChatView } from "./chat-view.ts";
import { configDir } from "./paths.ts";
import { CATALOG, OPENAI_COMPATIBLE } from "./providers/catalog.ts";
import { loadCustomProviders, lookupProvider, parseCustomProvider, saveCustomProviders } from "./providers/custom.ts";
import { loginChatGPT, readCreds } from "./providers/chatgpt-auth.ts";
import { resolveClaudeExecutable } from "./providers/claude-cli.ts";
import { allProviders, defaultModel } from "./providers/index.ts";
import { listSecrets, setSecret, storedSecret } from "./secrets.ts";

export interface ProviderChoice { provider: string; title: string; detail: string; ready: boolean; keyEnv?: string }
export interface SetupOptions { customEndpoint?: boolean; noBrowser?: boolean; port?: number; remember?: boolean }
type SetupView = Pick<ChatView, "chooseProvider" | "readPrivate" | "readPrompt" | "activity">;

export const ADD_CUSTOM_PROVIDER = "__add_custom__";

const defaultsFile = () => join(configDir(), "chat-default.json");
const interactiveProviders = () => [...new Set(["chatgpt-sub", "claude-api", "claude-sub", "openai-api", "gemini-sub", "gemini", "openrouter",
  ...allProviders().filter(p => p !== OPENAI_COMPATIBLE)])];
const keyName = (p: string) => p === "claude-api" ? "ANTHROPIC_API_KEY" : p === "openai-api" ? "OPENAI_API_KEY" : lookupProvider(p)?.keyEnv;
const titles: Record<string, string> = {
  "chatgpt-sub": "ChatGPT subscription", "gemini-sub": "Gemini plan",
  "claude-api": "Anthropic Claude API", "claude-sub": "Claude Code plan",
  "openai-api": "OpenAI API", gemini: "Google Gemini API",
};

export function providerChoices(login = false): ProviderChoice[] {
  const stored = new Set(listSecrets());
  const custom = loadCustomProviders();
  return interactiveProviders().map(provider => {
    const title = titles[provider] ?? (custom[provider] ? `${custom[provider]!.name} (custom)` : CATALOG[provider]!.name);
    if (provider === "chatgpt-sub") {
      const ready = !!readCreds()?.access_token;
      return { provider, title, ready, detail: ready ? login ? "Sign in again" : "Signed in" : "Sign in with browser" };
    }
    if (provider === "claude-sub") {
      const ready = !!resolveClaudeExecutable();
      return { provider, title, ready, detail: ready ? "Uses Claude Code sign-in" : "Requires Claude Code CLI" };
    }
    if (provider === "gemini-sub") {
      const ready = !!Bun.which(process.env.TACK_GEMINI_CLI ?? "gemini");
      return { provider, title, ready, detail: ready ? "Uses Gemini CLI sign-in" : "Requires Gemini CLI" };
    }
    if (provider === "abliteration") {
      const name = "ABLITERATION_API_KEY";
      const hasEnv = !!process.env[name] || !!process.env.ABLIT_KEY;
      const ready = hasEnv || stored.has(name) || stored.has("ABLIT_KEY");
      const detail = hasEnv ? "Key from environment" : ready ? login ? "Replace saved API key" : "Saved API key" : "Add API key";
      return { provider, title, ready, detail, keyEnv: name };
    }
    const name = keyName(provider);
    if (!name) return { provider, title, ready: true, detail: "Custom endpoint (no key)" };
    const ready = !!process.env[name] || stored.has(name);
    const detail = process.env[name] ? "Key from environment" : ready ? login ? "Replace saved API key" : "Saved API key" : "Add API key";
    return { provider, title, ready, detail, keyEnv: name };
  });
}

/** Only interactive choices. Never infer a billing account or carry a custom endpoint into a new chat. */
export function savedChatModel(): ModelChoice | undefined {
  try {
    const { provider, model } = JSON.parse(readFileSync(defaultsFile(), "utf8"));
    if (typeof model !== "string" || !model || model.length > 256 || /[\s\x00-\x1f\x7f]/.test(model)) return;
    if (providerChoices().some(c => c.provider === provider && c.ready)) return { provider, model };
  } catch { /* First launch, removed credentials or unreadable settings. */ }
}

export function saveChatModel({ provider, model }: ModelChoice): void {
  if (!interactiveProviders().includes(provider) || !model) return;
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  const tmp = defaultsFile() + "." + randomUUID();
  try {
    writeFileSync(tmp, JSON.stringify({ provider, model }) + "\n", { mode: 0o600, flag: "wx" });
    renameSync(tmp, defaultsFile());
  } finally { rmSync(tmp, { force: true }); }
}

/** Interactive wizard to register a custom OpenAI, Responses, or Anthropic API provider from chat. */
export async function addProviderInteractive(chat: SetupView, initialId?: string): Promise<ModelChoice | null> {
  if (!chat.readPrompt) {
    throw new Error("Adding a provider in chat needs an interactive terminal, or use: tack providers add <id> --base-url <url>");
  }
  const rawId = initialId ?? await chat.readPrompt(
    "Add custom provider · ID",
    "Lowercase ID (letters, digits, dashes — e.g. refuseless, local-llm, xai)",
  );
  if (rawId === null) return null;
  const id = rawId.trim().toLowerCase();
  // Validate ID syntax and collisions early before prompting through remaining fields.
  parseCustomProvider(id, { baseUrl: "https://example.invalid/v1" });

  const baseUrl = await chat.readPrompt(
    `Add ${id} · Base URL`,
    "API base URL (e.g. https://api.refuseless.com/v1 or http://127.0.0.1:11434/v1)",
  );
  if (baseUrl === null) return null;

  const wireInput = await chat.readPrompt(
    `Add ${id} · Wire format`,
    "chat (OpenAI Chat Completions, default), responses (OpenAI Responses), or anthropic",
    { optional: true },
  );
  if (wireInput === null) return null;
  const wire = wireInput.trim().toLowerCase() || "chat";

  const modelInput = await chat.readPrompt(
    `Add ${id} · Default model`,
    "Model ID (optional — press Enter to query /models when choosing)",
    { optional: true },
  );
  if (modelInput === null) return null;

  const fallbackKeyEnv = `${id.toUpperCase().replaceAll("-", "_")}_API_KEY`;
  const keyInput = await chat.readPrompt(
    `Add ${id} · API key variable`,
    `Env/secret name (Enter for ${fallbackKeyEnv}, or type none for a keyless local endpoint)`,
    { optional: true },
  );
  if (keyInput === null) return null;
  const keyTrim = keyInput.trim();
  const keyEnv = keyTrim === "" ? fallbackKeyEnv : /^(none|no-key)$/i.test(keyTrim) ? "" : keyTrim;

  const priceInput = await chat.readPrompt(
    `Add ${id} · Price per 1M tokens (optional)`,
    "USD as in,out[,cacheRead[,cacheWrite]] (e.g. 1,3), or press Enter to skip",
    { optional: true },
  );
  if (priceInput === null) return null;

  const cfg = parseCustomProvider(id, {
    baseUrl: baseUrl.trim(),
    wire,
    keyEnv,
    models: modelInput.trim() ? [modelInput.trim()] : [],
    ...(priceInput.trim() ? { cost: priceInput.trim() } : {}),
  });
  saveCustomProviders({ ...loadCustomProviders(), [id]: cfg });
  chat.activity(`Added custom provider ${id} (${cfg.baseUrl}, wire ${cfg.wire}).`);

  if (cfg.keyEnv && !process.env[cfg.keyEnv] && !storedSecret(cfg.keyEnv)) {
    if (!chat.readPrivate) throw new Error(`Save its API key with: tack secret set ${cfg.keyEnv}`);
    const secret = await chat.readPrivate(
      `${cfg.name} · ${cfg.keyEnv}`,
      "Paste your API key and press Enter to save it in Tack’s private secret store.",
    );
    if (secret === null) {
      chat.activity(`Saved ${id}. Run /login ${id} later to add ${cfg.keyEnv}.`);
      return null;
    }
    if (!secret.trim() || /[\x00-\x20\x7f]/.test(secret.trim())) throw new Error("Enter a single API key without spaces.");
    setSecret(cfg.keyEnv, secret.trim());
    chat.activity("API key saved.");
  }

  return { provider: id, model: cfg.models[0] ?? "" };
}

/** Credentials are entered separately from chat. Only a provider and model go back to the run. */
export async function setupProvider(chat: SetupView, args: string, login: boolean, current: ModelChoice,
  options: SetupOptions): Promise<ModelChoice | null> {
  if (options.customEndpoint) throw new Error("Start Tack without --base-url to change providers.");
  if (!login && (args === "add" || args.startsWith("add "))) {
    return addProviderInteractive(chat, args.slice(3).trim() || undefined);
  }
  const choices = providerChoices(login);
  const pickerChoices = !login && chat.readPrompt
    ? [...choices, { provider: ADD_CUSTOM_PROVIDER, title: "+ Add custom API provider", detail: "OpenAI, Responses or Anthropic endpoint", ready: true }]
    : choices;
  const id = args === "chatgpt" ? "chatgpt-sub" : args === "claude" ? "claude-api" : args === "claude-code" ? "claude-sub" : args === "openai" ? "openai-api" : args;
  const provider = id || await chat.chooseProvider?.(pickerChoices, login);
  if (!provider) return null;
  if (provider === ADD_CUSTOM_PROVIDER) return addProviderInteractive(chat);
  if (provider === OPENAI_COMPATIBLE) throw new Error("Custom endpoints require --provider openai-compatible, --base-url and --model.");
  const choice = choices.find(c => c.provider === provider);
  if (!choice) throw new Error("Choose a provider with /provider. Enter API keys only in the hidden prompt.");
  if (provider === "claude-sub") {
    if (!choice.ready) throw new Error("Install Claude Code and run `claude auth login`, then choose Claude Code plan.");
    chat.activity("Claude Code plan uses the Claude account signed in through `claude auth login`.");
  } else if (provider === "gemini-sub") {
    if (!choice.ready) throw new Error("Install the Gemini CLI and sign in with gemini, then choose Gemini plan.");
    chat.activity("Gemini plan uses the Google account signed in through the Gemini CLI.");
  } else if (!choice.keyEnv && provider !== "chatgpt-sub") {
    if (login) chat.activity(`${choice.title} does not use an API key.`);
  } else if (login || !choice.ready) {
    if (!chat.readPrivate) throw new Error("Sign-in needs an interactive terminal.");
    if (provider === "chatgpt-sub") {
      let cancelled = false;
      try {
        await loginChatGPT({
          port: options.port, openBrowser: !options.noBrowser, log: () => {},
          prompt: async (url, signal) => {
            const text = await chat.readPrivate!("Sign in with ChatGPT",
              "Finish in your browser, or open this link\n" + url + "\n\nWaiting for sign-in. You can also paste the redirect URL here.", signal);
            cancelled = !signal.aborted && text === null;
            return text;
          },
        });
      } catch {
        if (cancelled) return null;
        throw new Error("ChatGPT sign-in failed. Check your browser and try /login chatgpt again.");
      }
      chat.activity("Signed in to ChatGPT.");
    } else {
      const name = choice.keyEnv!;
      if (process.env[name]) {
        chat.activity(`Using ${name} from your environment. It takes priority over a saved key.`);
      } else {
        const key = await chat.readPrivate!(choice.title + " · " + name,
          (choice.ready ? "Replace the saved key" : "Paste your API key") + " and press Enter to save it in Tack’s private secret store.");
        if (key === null) return null;
        if (!key.trim() || /[\x00-\x20\x7f]/.test(key.trim())) throw new Error("Enter a single API key without spaces.");
        setSecret(name, key.trim());
        chat.activity("API key saved.");
      }
    }
  }
  return { provider, model: current.provider === provider && current.model ? current.model : (defaultModel(provider) ?? "") };
}
