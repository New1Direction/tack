# <img src="docs/assets/tack-wordmark.svg" alt="Tack" width="162">

Tack is a terminal coding agent for macOS and Linux. Use it in chat, give it a single task from the command line, or run it in GitHub Actions.

Tack runs tools in an OS sandbox by default. You can inspect the commands it ran, verify the execution log, and pick up an interrupted task. For automated work, give Tack a test command and it will check the result before reporting success.

Choose a model from your subscription or an API provider. Customize how Tack works with project instructions, skills, extensions, and MCP servers.

## Getting started

Install the CLI from `main` with [Bun](https://bun.com/). On Linux, install [bubblewrap](https://github.com/containers/bubblewrap) at `/usr/bin/bwrap` for the sandbox.

```sh
bun add -g github:New1Direction/tack#main
```

Start Tack from your terminal.

```sh
tack
```

In a project, Tack works in the current directory. From your home directory, it opens a chat in `~/.tack/scratch`. Use `/cd ~/path/to/project` to start a fresh chat in a project without leaving Tack.

Choose a provider on first launch. Select **ChatGPT subscription** to sign in through your browser, **Claude Code plan** or **Gemini plan** to use an existing CLI sign-in, or select an API provider and enter your key in the hidden prompt. Tack remembers your provider and model.

Try asking **“Run the tests and tell me what they cover.”**

![Tack running the invoice tests and explaining what they cover](docs/assets/terminal.png)

Use `/login` to connect an account, `/provider` to switch providers, `/model` to choose a model, and `/effort` to adjust reasoning. Type `/` for all commands.

[Standalone binaries](https://github.com/New1Direction/tack/releases) are available for macOS and Linux on arm64 and x64. Or install directly with `install.sh`:

```sh
curl -fsSL https://raw.githubusercontent.com/New1Direction/tack/main/install.sh | sh
```

Update an installed binary at any time with `tack upgrade`.

## Running a task

Pass a prompt as an argument to run without opening chat. For example, if an invoice test fails in a Bun project, you can pin the test file and require it to pass.

```sh
tack --provider chatgpt-sub \
  --check 'bun test test/invoice.test.ts' --check-file test/invoice.test.ts \
  "Fix the invoice calculation so the regression test passes."
```

If the check fails, Tack sends the diagnostics back to the model as long as the run has budget left. Add `--json` for a machine-readable result.

## Documentation

| Guide | What you can do |
| --- | --- |
| [Terminal chat](docs/chat.md) | Connect providers, choose models, and use keyboard shortcuts. |
| [Sessions and recovery](docs/runs.md) | Inspect a run, manage context, resume a conversation, or recover after a crash. |
| [Customization](docs/customization.md) | Add project instructions, skills, tools, slash commands, and MCP servers. |
| [Automation](docs/automation.md) | Pin test files, configure checks, read JSON results, and run Tack in CI. |
| [Permissions and limits](docs/permissions.md) | Share a directory, allow a network host, and set time and cost limits. |

## Permissions and sandboxing

By default, tools can edit your workspace and use a temporary directory. They can read essential system and runtime files. Network access for tools is off by default. The selected provider still receives your prompts and the context Tack sends with them.

Use `--allow-read` to share an extra directory or `--allow-host` to allow a specific host. Review any request to run a command outside the sandbox. See the [security model](SECURITY.md) for the exact boundaries.

Tack stores runs under `.harness/runs/` in your project. Keep this directory out of version control. Transcripts and command output can contain private data.

## Contributing

[Report a bug](https://github.com/New1Direction/tack/issues) with the smallest example that reproduces it, your operating system, and the output of `tack --version`. For a fix, include a regression test and describe how you verified it. See the [roadmap](ROADMAP.md) for planned work and the [changelog](CHANGELOG.md) for recent changes.

## Development

From a checkout of this repository, use [Bun](https://bun.com/) to install dependencies, check types, run the tests, and start Tack from source.

```sh
bun install --frozen-lockfile
bun run typecheck
bun test
bun src/index.ts
```

The test suite uses mock providers. See [Testing and evaluation](docs/testing.md) for native sandbox checks, crash recovery tests, and benchmarks.

## License

[MIT](LICENSE). Tack uses [Pi](https://github.com/earendil-works/pi)’s terminal UI library and model catalog. See [third-party notices](THIRD_PARTY.md).
