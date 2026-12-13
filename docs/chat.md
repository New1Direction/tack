# Terminal chat

[← Tack](../README.md)

## Start a session

From the repository you want to work in, run

```sh
tack
```

On first launch, type to filter providers and press **Enter** or click a row. Tack remembers your provider and model for future interactive chats. Press **Esc** to cancel setup. You can reopen it with `/provider` or sign in with `/login` at any time.

| Provider | Setup inside Tack |
| --- | --- |
| ChatGPT subscription | Choose **ChatGPT subscription**. If you need to sign in, finish in your browser and return to Tack. |
| Anthropic, OpenAI and other APIs | Choose the API, then paste your key into the **Input hidden** prompt. Tack saves it in its private secret store. An environment key takes priority. |
| Gemini plan | Choose **Gemini plan** to use your existing [Gemini CLI](https://github.com/google-gemini/gemini-cli) sign-in. For initial Google setup, run `gemini` once. |

Keep credentials out of ordinary messages and slash commands. Explicit flags such as `tack --provider chatgpt-sub` still work. Unattended tasks ignore the saved chat preference and default to `claude-api`.

## Providers and credentials

Run `tack providers` to see which environment variable each provider uses. Run `tack providers <name>` to list its models, context windows and prices. Tack selects the request format for each model.

- **ChatGPT subscription.** Use `/login chatgpt` in chat or `tack login chatgpt` from the shell. To sign out, run `tack logout chatgpt`.
- **API keys.** Use `/login` and select the provider. You can also run `tack secret set DEEPSEEK_API_KEY` and supply the value on stdin, then start `tack --provider deepseek`. Other API providers follow the same pattern.
- **Gemini API.** Use `tack --provider gemini` with `GEMINI_API_KEY` from Google AI Studio.
- **Gemini plan.** Use `tack --provider gemini-sub` with the official signed-in Gemini CLI. The CLI manages Google credentials. Tack disables the CLI’s built-in tools, hooks, extensions and skills and routes tool calls through Tack. After a context cut or summary, Tack starts a fresh CLI session with the conversation as text. Token counts arrive once per answer.
- **Custom endpoints.** Use `tack --provider openai-compatible --base-url <url> --model <id>` for a Chat Completions endpoint such as a local server. Set `OPENAI_COMPATIBLE_API_KEY` if the endpoint requires it.

The provider list, prices and per-model request quirks come from [pi](https://github.com/earendil-works/pi)'s catalog (MIT). See [THIRD_PARTY.md](../THIRD_PARTY.md).

## Commands and shortcuts

A useful first prompt is “Run the tests and tell me what they cover.” Replies stream in and render as Markdown. Press **Ctrl+O** to inspect tool output, **Shift+Enter** (or Alt+Enter) for a new line, **↑** for earlier messages, enter a follow-up to continue the session, or type `/exit` to return to your shell. The conversation stays in your terminal's scrollback after you leave.

Click inside a draft to move the cursor. Click the **model** or **Effort** below the input box to change it without sending the draft. In terminals with mouse reporting enabled, you can also click a menu row or scroll with the wheel. Set `TACK_MOUSE=off` to use the main terminal screen and its native mouse selection.

Type **`/`** to open the command menu, then type to filter. Use **↑↓** to select, **Tab** to complete a command, **Enter** to run it and **Esc** to cancel. Tack handles unknown commands locally. Start a message with `//` to send a literal leading slash, as in `//tmp/example`.

| Command | What it does |
| --- | --- |
| `/provider` | Switch providers or connect a new one. Your next message shares this chat with the chosen provider. Use `/clear` first for a fresh conversation. |
| `/login` | Sign in or replace a stored key. Use `/login chatgpt` to open the ChatGPT sign-in page directly. |
| `/model` | Search models by provider or model ID. Use `/model gpt-6.3-astra` to stay on the current provider or `/model chatgpt-sub gpt-6.3-astra` to name both. |
| `/effort` | Choose a reasoning level for this model, set it directly with `/effort high` or reset with `/effort default`. `/reasoning` is an alias. |
| `/help` | Show shortcuts and commands, including extensions loaded for the active run. |
| `/clear` | Seal the current run and start a fresh chat with the selected model. Saved runs remain available through `tack runs`. |
| `/compact` | Ask the selected model to summarize older context. Tack keeps the pinned task and recent rounds. The summary uses one model call when there is older work to summarize. |
| `/sandbox` | Show the sandbox status. Use `/sandbox on` or `/sandbox off` to change it for this run. |
| `/exit` | Finish the run and return to the shell. |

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
