import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ModelChoice } from "./chat-commands.ts";
import type { ChatView } from "./chat-view.ts";
import { configDir } from "./paths.ts";
import { CATALOG, OPENAI_COMPATIBLE } from "./providers/catalog.ts";
import { loadCustomProviders, lookupProvider } from "./providers/custom.ts";
import { loginChatGPT, readCreds } from "./providers/chatgpt-auth.ts";
import { resolveClaudeExecutable } from "./providers/claude-cli.ts";
import { allProviders, defaultModel } from "./providers/index.ts";
import { listSecrets, setSecret } from "./secrets.ts";

export interface ProviderChoice { provider: string; title: string; detail: string; ready: boolean; keyEnv?: string }
export interface SetupOptions { customEndpoint?: boolean; noBrowser?: boolean; port?: number; remember?: boolean }
type SetupView = Pick<ChatView, "chooseProvider" | "readPrivate" | "activity">;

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

/** Credentials are entered separately from chat. Only a provider and model go back to the run. */
export async function setupProvider(chat: SetupView, args: string, login: boolean, current: ModelChoice,
  options: SetupOptions): Promise<ModelChoice | null> {
  if (options.customEndpoint) throw new Error("Start Tack without --base-url to change providers.");
  const choices = providerChoices(login);
  const id = args === "chatgpt" ? "chatgpt-sub" : args === "claude" ? "claude-api" : args === "claude-code" ? "claude-sub" : args === "openai" ? "openai-api" : args;
  const provider = id || await chat.chooseProvider?.(choices, login);
  if (!provider) return null;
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
