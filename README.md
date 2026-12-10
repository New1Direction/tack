# <img src="docs/assets/tack-wordmark.svg" alt="Tack" width="162">

**A minimal terminal coding harness for frontier models.**

The model works with four tools (`read`, `edit`, `search`, and `bash`). It can trim its own working transcript while the original task stays pinned. A separate, hash-chained log keeps the tool calls and their results for review.

![Example Tack session showing a bun test command, its result, and the follow-up prompt](docs/assets/terminal.png)

## Quickstart

You need [Bun](https://bun.com/) on macOS or Linux. On Linux, install [bubblewrap](https://github.com/containers/bubblewrap) for shell sandboxing. Tack has no runtime package dependencies.

```sh
git clone https://github.com/New1Direction/tack.git
cd tack
mkdir -p "$HOME/.local/bin"
ln -s "$PWD/src/index.ts" "$HOME/.local/bin/tack"
export PATH="$HOME/.local/bin:$PATH"
```

Keep `~/.local/bin` on your shell path. Then sign in and start Tack **from the project you want it to work on**. The current directory becomes the workspace.

```sh
tack login chatgpt
cd /path/to/your/project
tack --provider chatgpt-sub
```

Try **“Run the tests and tell me what they cover.”** Ask a follow-up at the next prompt. Press **Ctrl+O** to inspect tool output or type `/exit` to leave.

## Loading animations

`tack --demo` previews the spinning pin, tool activity, failure colors, and landing. Run `tack --demo fire` for token fire or `tack --demo status` to preview the compact line. Press **q** or **Esc** to exit. The demo runs locally without credentials.

![Tack demo showing the cyan pixel pin spinning, turning red on failure, and landing with sparks](docs/assets/loading.gif)

The pin greets you on first launch. During chat, the status line counts tool calls and seconds and shows estimated tokens per second while a provider streams. Replies taking over 30 seconds get a landing animation beneath them.

Set `TACK_ANIM=minimal` for the status line or `TACK_ANIM=off` for static status. The default is `full`. To select a working scene or request reduced motion, create `~/.config/tack/config.json` (or `$XDG_CONFIG_HOME/tack/config.json`).

```json
{"anim": {"mode": "full", "scene": "fire", "reducedMotion": false}}
```

Omit `scene` for the default chat layout. `TACK_ANIM` overrides `anim.mode`. Scenes need a color terminal of at least 60 columns by 20 rows. `NO_COLOR` and redirected output use plain status.

## Models and effort

| To use | Set up | Start a chat |
| --- | --- | --- |
| ChatGPT subscription | `tack login chatgpt` | `tack --provider chatgpt-sub` |
| Anthropic API | Set `ANTHROPIC_API_KEY` | `tack` |
| OpenAI API | Set `OPENAI_API_KEY` | `tack --provider openai-api` |

For a single task, pass the prompt on the command line. Use `-w` to choose the workspace explicitly.

```sh
tack --provider chatgpt-sub --effort max -w ./my-project "Fix the failing tests and verify the change."
```

Tack recommends `max` for demanding tasks when quality matters more than time or token cost. Choose `xhigh` on models that support it, or omit `--effort` for the provider default. Select a model with `--model`. Subscription cost estimates use equivalent API pricing.

## Inspect a run

Each run writes two files under `.harness/runs/<id>/` in the workspace.

| File | What it contains |
| --- | --- |
| `transcript.md` | The model's editable conversation, including the pinned task, tool results, and per-turn meter. |
| `log/execution.log.jsonl` | The execution record, including model turns, tool calls, captured output, and final status. |

The transcript can include `<image path="screenshot.png" />` to show the model a local image. When the model trims a long result, the log still holds the captured output. To check the log's hash chain, pass its path to `tack verify`.

```sh
tack verify ".harness/runs/<id>/log/execution.log.jsonl"
```

## Sandbox and limits

By default, Tack requests a workspace sandbox for shell commands. It permits writes in the workspace, temporary directories, and configured tool caches. Tack probes the sandbox at startup. If the probe fails, it warns and tries a weaker mode, which can include an unsandboxed shell. `--no-network` applies to shell commands and requires a working sandbox. [Sandbox implementation](src/sandbox.ts)

Use `--max-turns`, `--max-time`, and `--bash-timeout` to bound a run. `--max-cost` applies to API-key runs with known pricing. Use `--price` to supply rates for a new model. Run `tack --help` for all options.

## Development

```sh
bun install
bun test
bun run typecheck
```

The test suite uses local mock providers. The ChatGPT subscription path has also been exercised live on macOS. Tack fixed a failing test in a one-shot run and carried context through a separate two-message terminal session.
