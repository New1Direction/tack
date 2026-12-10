# <img src="docs/assets/tack-wordmark.svg" alt="Tack" width="162">

**A minimal terminal coding harness for frontier models.**

Tack gives a model four tools for working in your repository (`read`, `edit`, `search`, and `bash`). Use it for an interactive coding session or give it a single task from the command line. The model can trim its working transcript as it goes. Your original task stays pinned, and a separate hash-chained log records tool calls and their results.

![Tack running bun test and showing the result above the next prompt](docs/assets/terminal.png)

## Install

Tack runs on macOS and Linux with Bun and has no runtime package dependencies. On Linux, install bubblewrap to enable shell sandboxing. [Install Bun](https://bun.com/) · [Get bubblewrap](https://github.com/containers/bubblewrap)

```sh
git clone https://github.com/New1Direction/tack.git
cd tack
mkdir -p "$HOME/.local/bin"
ln -s "$PWD/src/index.ts" "$HOME/.local/bin/tack"
export PATH="$HOME/.local/bin:$PATH"
```

The `tack` command points to this checkout. To use it in new terminals, include `~/.local/bin` in your shell’s `PATH`.

## Start a session

Choose a provider, then run its chat command from the repository you want Tack to work in. The current directory is the workspace.

| Provider | Setup | Chat command |
| --- | --- | --- |
| ChatGPT subscription | Run `tack login chatgpt` | `tack --provider chatgpt-sub` |
| Anthropic API (default) | Set `ANTHROPIC_API_KEY` | `tack` |
| OpenAI API | Set `OPENAI_API_KEY` | `tack --provider openai-api` |

A useful first prompt is “Run the tests and tell me what they cover.” Press **Ctrl+O** to inspect tool output, enter a follow-up to continue the session, or type `/exit` to return to your shell.

For a single task, pass the prompt as an argument. Use `-w` to target a workspace explicitly.

```sh
tack --provider chatgpt-sub -w ./my-project "Fix the failing tests and verify the change."
```

Use `--model` to select a model and `--effort` to set its reasoning effort. Tack recommends `--effort max` for demanding tasks when the model supports it. Use `xhigh` if the model offers that level, or omit the flag for the provider default.

## Inspect a run

Tack writes each run to `.harness/runs/<id>/` inside the workspace.

| File | Contents |
| --- | --- |
| `transcript.md` | The pinned task, editable conversation, tool results, and per-turn usage. |
| `log/execution.log.jsonl` | The execution record, including model turns, tool calls, captured output, and final status. |

The transcript supports local images through references such as `<image path="screenshot.png" />`. If the model shortens a tool result in the transcript, you can still inspect the captured output in the log. To verify the log’s hash chain, substitute the run ID in this command.

```sh
tack verify ".harness/runs/<id>/log/execution.log.jsonl"
```

## Sandbox and run limits

By default, Tack requests a workspace sandbox for shell commands. It allows writes to the workspace, temporary directories, and configured tool caches. Tack probes the sandbox at startup and warns if it falls back to a weaker mode. If no sandbox works, shell commands run unsandboxed and retain network access even if you requested `--no-network`. [Sandbox implementation](src/sandbox.ts)

Use `--max-turns` and `--max-time` (minutes) to bound a run, and `--bash-timeout` (milliseconds) to limit a shell command. For API-key runs with known rates, `--max-cost` sets a limit on estimated spend. Use `--price` to supply custom rates. ChatGPT subscription runs display an API-equivalent cost estimate. Run `tack --help` for all options.

## Terminal display

Tack shows a spinning pin on first launch. During a normal run, a compact status line shows tool calls, elapsed time, and estimated tokens per second while the provider streams. Runs longer than 30 seconds finish with a pin landing beneath the reply.

<details>
<summary>Preview the animations and configure motion</summary>

![The Tack pin spinning, turning red on failure, and landing with sparks](docs/assets/loading.gif)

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

## Development

The test suite uses local mock providers. From the Tack checkout, install the development dependencies, run the tests, and check the TypeScript types.

```sh
bun install
bun test
bun run typecheck
```

On restricted hosts, the suite reports skips for tests that require loopback listeners or an OS sandbox. Use `TACK_REQUIRE_INTEGRATION=1 bun test` for a release check. This makes missing host capabilities fail the run.
