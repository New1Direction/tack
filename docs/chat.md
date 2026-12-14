# Terminal chat

[← Tack](../README.md)

## Start a session

Open a terminal and run

```sh
tack
```

On first launch, type to filter providers and press **Enter** or click a row. Tack remembers your provider and model for future interactive chats. Press **Esc** to cancel setup. You can reopen it with `/provider` or sign in with `/login` at any time.

## Choose a workspace

Tack uses the current directory when you start it in a project. From `~`, you can start chatting immediately. Tack creates `~/.tack/scratch` on the first message and keeps files and runs there between sessions. The default sandbox keeps the rest of your home directory outside the workspace.

Type `/cd` or click it in the footer to browse folders or reopen a recent project. Type to filter, Enter to choose, Backspace with an empty filter to go up, or Esc to cancel. Pick **Open this folder** to switch. Tack stores up to eight recently opened project paths locally in `ui/projects.json` under its private config directory. Set `TACK_RECENTS=off` to disable reading and recording recents. Use `/cd ~/Desktop/my-project` to open an existing project. Relative paths start at your home directory when you are in the scratch workspace, and at the current project otherwise. Use `/cd ~` to return to scratch.

Changing folders saves the current run and starts a fresh chat with the same model. Your conversation and extra `--allow-read` grants stay behind. To continue an earlier home chat, run `tack runs` from `~`. For a standalone task launched from home, specify a project with `-w`.

## Connect a provider

| Provider | Setup inside Tack |
| --- | --- |
| ChatGPT subscription | Choose **ChatGPT subscription**. If you need to sign in, finish in your browser and return to Tack. |
| Claude Code plan | Choose **Claude Code plan** to use your existing [Claude Code](https://code.claude.com/) sign-in. For initial setup, run `claude auth login` once. |
| Anthropic, OpenAI and other APIs | Choose the API, then paste your key into the **Input hidden** prompt. Tack saves it in its private secret store. An environment key takes priority. |
| Gemini plan | Choose **Gemini plan** to use your existing [Gemini CLI](https://github.com/google-gemini/gemini-cli) sign-in. For initial Google setup, run `gemini` once. |

Keep credentials out of ordinary messages and slash commands. Explicit flags such as `tack --provider chatgpt-sub` still work. Unattended tasks ignore the saved chat preference and default to `claude-api`.

## Providers and credentials

Run `tack providers` to see which environment variable each provider uses. Run `tack providers <name>` to list its models, context windows and prices. Tack selects the request format for each model.

- **ChatGPT subscription.** Use `/login chatgpt` in chat or `tack login chatgpt` from the shell. To sign out, run `tack logout chatgpt`.
- **Claude Code plan.** Use `tack --provider claude-sub` with the official signed-in Claude Code CLI (`claude auth login`). Claude Code manages your subscription sign-in, and Tack strips API keys so it never falls back to API billing. Tack disables Claude Code’s built-in tools, hooks, settings, skills, auto-memory and auto-compaction and routes tool calls through Tack. After a context cut or summary, Tack starts a fresh CLI session with the conversation as text.
- **API keys.** Use `/login` and select the provider. You can also run `tack secret set DEEPSEEK_API_KEY` and supply the value on stdin, then start `tack --provider deepseek` (DeepSeek checks `/models` when picking models in chat). Abliteration AI (`--provider abliteration`) works the same way with `ABLITERATION_API_KEY` (or `ABLIT_KEY`). Other API providers follow the same pattern.
- **Custom and abliterated APIs.** Register persistent OpenAI Chat Completions, OpenAI Responses, or Anthropic Messages endpoints with `tack providers add <id> --base-url <url> [--model <id>]... [--wire chat|anthropic|responses] [--key-env NAME | --no-key] [--header "Name: Value"]... [--price in,out] [--effort l1,l2]` or interactively in chat via `/provider add`. Added providers appear in `/provider`, `/login`, `/model` (querying `/models` when supported), and `tack --provider <id>`, with their API keys and secret-backed headers (`${SECRET}`) kept out of tool sandboxes. Remove one with `tack providers remove <id>`.
- **Gemini API.** Use `tack --provider gemini` with `GEMINI_API_KEY` from Google AI Studio.
- **Gemini plan.** Use `tack --provider gemini-sub` with the official signed-in Gemini CLI. The CLI manages Google credentials. Tack disables the CLI’s built-in tools, hooks, extensions and skills and routes tool calls through Tack. After a context cut or summary, Tack starts a fresh CLI session with the conversation as text. Token counts arrive once per answer.
- **One-off endpoints.** Use `tack --provider openai-compatible --base-url <url> --model <id>` for a one-off Chat Completions endpoint such as a local server. Set `OPENAI_COMPATIBLE_API_KEY` if the endpoint requires it.

The provider list, prices and per-model request quirks come from [pi](https://github.com/earendil-works/pi)'s catalog (MIT). See [THIRD_PARTY.md](../THIRD_PARTY.md).

## Commands and shortcuts

A useful first prompt is “Run the tests and tell me what they cover.” Replies stream in and render as Markdown. Press **Ctrl+O** to inspect tool output, **Shift+Enter** (or Alt+Enter) for a new line, **↑** for earlier messages, enter a follow-up to continue the session, or type `/exit` to return to your shell.

Each run allows 100 model turns by default, including turns that call tools. At the turn limit, Tack saves the run and keeps the chat open. Unsent queued messages appear in the chat for you to review. Send a new message to continue with the same conversation and fresh run limits, use `/clear` to start over, or type `/exit`. To reopen the chat later, use `tack --resume <ID>` in the same workspace. If the run ended at the turn limit with a final reply, Tack shows it again.

Drag to select. On a local Mac, selection copies automatically via `pbcopy` unless `TACK_COPY_ON_SELECT=off`. With a selection, Ctrl+C copies instead of quitting. Cmd+C works when forwarded by the terminal. Click inside a draft to move the cursor. Click the **model** or **Effort** below the input box to change it without sending the draft. In terminals with mouse reporting enabled, you can also click a menu row or scroll with the wheel. Set `TACK_MOUSE=off` to use the main terminal screen and its native mouse selection.

Type **`/`** to open the command menu, then type to filter. Use **↑↓** to select, **Tab** to complete a command, **Enter** to run it and **Esc** to cancel. Tack handles unknown commands locally. Start a message with `//` to send a literal leading slash, as in `//tmp/example`.

| Command | What it does |
| --- | --- |
| `/provider` | Switch providers or connect a new one. Your next message shares this chat with the chosen provider. Use `/clear` first for a fresh conversation. |
| `/login` | Sign in or replace a stored key. Use `/login chatgpt` to open the ChatGPT sign-in page directly. |
| `/cd` | Browse projects and recents, or start a fresh chat directly with `/cd <folder>`. |
| `/model` | Search models by provider or model ID. Use `/model gpt-6.3-astra` to stay on the current provider or `/model chatgpt-sub gpt-6.3-astra` to name both. |
| `/effort` | Choose a reasoning level for this model, set it directly with `/effort high` or reset with `/effort default`. `/reasoning` is an alias. |
| `/help` | Show shortcuts and commands, including extensions loaded for the active run. |
| `/clear` | Seal the current run and start a fresh chat with the selected model. Saved runs remain available through `tack runs`. |
| `/compact` | Ask the selected model to summarize older context. Tack keeps the pinned task and recent rounds. The summary uses one model call when there is older work to summarize. |
| `/sandbox` | Show the sandbox status. Use `/sandbox on` or `/sandbox off` to change it for this run. |
| `/exit` | Finish the run and return to the shell. |

### While Tack works

The activity line distinguishes thinking, writing a reply and running a tool. Consecutive successful reads and searches fold together after four calls. **Ctrl+O** expands them, full tool output and larger edit previews. A shell command shows a short live tail of captured output. Approval prompts take priority over the activity line.

- **Enter** queues a follow-up for after the current answer. `/steer <message>` sends guidance at the next model request, without interrupting the current batch of tools. Pending messages are journaled; they are never run as slash commands.
- **Esc** requests a stop, kills tracked shell process groups and skips remaining calls. An in-flight provider request or file operation may still finish. Check partial effects before continuing. Pending messages stay queued until you continue the conversation. With no selection, **Ctrl+C** clears a draft or quits with an empty input.
- When ready, type `@` and part of a workspace path, then **Tab** to insert a name, not file contents. Suggestions skip hidden directories, common build directories and symlinks. **Ctrl+R** searches prompts in this chat. **Ctrl+L** clears the display without clearing model context.

| Command | What it does |
| --- | --- |
| `/plan` | Show the checklist from a response, or set one locally with `/plan Inspect \| Implement \| Test`. Use `/plan done` or `/plan clear`. |
| `/diff [path]` | Review tracked text edits in the current chat, not shell effects or Git working-tree changes. |
| `/undo [path]`, `/redo [path]` | Preview one edit. Follow the displayed `--yes` command to apply it. Tack checks that the file still matches the checkpoint. |
| `/context`, `/cost` | Inspect last-request context and cumulative usage. Estimates are not billing statements. |
| `/resume`, `/resume ?words` | List recent runs or filter them. `/resume <ID>` continues a verified run with the selected provider on your next message. `/rename <title>` sets a local label. |
| `/theme`, `/notify` | Choose `default`, `amber`, `violet` or `plain`, and turn the terminal completion bell `on` or `off`. Preferences are per workspace. |
| `/copy` | Copy the last response with `pbcopy` on a local Mac, otherwise request a copy via terminal OSC 52. |

Undo history is bounded and in memory only. It does not survive a new chat, exit, resume or recovery. Large edits, protected paths, symlinks, multiply linked files and edits that cannot be verified may be excluded. Use version control for durable checkpoints.

## Models and reasoning

The picker checks the active [ChatGPT account’s model list](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference), OpenAI API, [Anthropic](https://platform.claude.com/docs/en/api/models/list) or [OpenRouter](https://openrouter.ai/docs/guides/best-practices/reasoning-tokens) when available. Lookup requests contain no conversation text. Other providers, custom endpoints and offline sessions use local suggestions. A suggestion alone does not guarantee account access.

Switching preserves the conversation, so the next request, including a summary, shares context with the selected provider. Use `/clear` first for a clean start. A switch resets `--price` to the new model’s rates. Changing providers also resets the cache lifetime and requires starting Tack without `--base-url`.

Use `--model` and `--effort` to choose settings at launch. [GPT-6.3 Astra](https://developers.openai.com/api/docs/models/gpt-6.3-astra) accepts `low`, `medium`, `high`, `xhigh` and `max`. Other models may offer fewer levels or an on/off switch. Tack maps low, medium and high to 1,024, 4,096 and 16,384 thinking tokens on Gemini 2.5. For the Gemini CLI, select a specific model to control its effort. When a model has no known control, Tack leaves reasoning to the provider. An incompatible effort resets to the provider default on a model switch.

## Terminal display

The chat is built on [pi-tui](https://github.com/earendil-works/pi) (MIT), pinned to one version and loaded only for the chat and the run browser. Headless runs, `--json`, the GitHub Action and `tack verify` work with no packages installed.

### Terminal safety

- Before anything is shown, escape sequences and control characters are removed, keeping only newlines and tabs. A reply can't move the cursor, paint a fake approval prompt, write your clipboard (OSC 52), set a hyperlink or the window title, or overwrite a line with carriage returns. Characters that reverse text direction are removed too.
- Markdown links show their address in full rather than becoming clickable links with hidden targets, and replies can't display inline images.
- An approval needs `yes` and Enter typed as separate keystrokes. Pasted text, with or without bracketed paste, is ignored and clears what you had typed, so pasting `yes` and a newline never approves.

During a normal run, a compact status line shows tool calls, elapsed time, and estimated tokens per second while the provider streams. Runs longer than 30 seconds finish with a pin landing beneath the reply.

<details>
<summary>Preview the animations and configure motion</summary>

![The Tack pin spinning, turning red on failure, and landing with sparks](assets/loading.gif)

Run `tack --demo` for the pin, `tack --demo fire` for token fire, or `tack --demo status` for the status line. Demos run locally without provider credentials. Press **q** or **Esc** to exit.

Set `TACK_ANIM=minimal` for the compact status line or `TACK_ANIM=off` for static status. The default is `full`. For persistent preferences, create `~/.config/tack/config.json` (or `$XDG_CONFIG_HOME/tack/config.json` if set).

```json
{
  "anim": {
    "mode": "full",
    "scene": "fire",
    "reducedMotion": true
  }
}
```

This example selects a static fire scene during chat. Omit `scene` for the default layout. `TACK_ANIM` overrides `anim.mode`. Scenes require a color terminal of at least 60 columns by 20 rows. Setting `NO_COLOR` or redirecting output selects plain status.

</details>
