# Customization

[← Tack](../README.md)

## Project instructions

If the workspace root has `AGENTS.md` or `CLAUDE.md`, Tack adds them to the model's instructions (up to 32 KiB, recorded in the log by hash). The runtime's limits still apply. A symlink cannot pull in a file from outside the workspace. Use `--no-project-instructions` to skip them.

## Skills

Give each skill its own folder with a `SKILL.md` file. Include a `name` and a one-line `description` in the front matter. Tack loads personal skills from `~/.config/tack/skills` and project skills from the workspace's `.tack/skills`. A personal skill wins a name clash. At the start of a run it copies each skill into the run folder, where the model can read it but not change it, and records each skill's hash in the log. The model sees only one line per skill (name and description, under 50 tokens) and reads the body with `read` when a skill fits. Skills can't be symbolic links or contain them. Use `--no-skills` to skip them.

## Extensions

An extension adds tools the model can call and commands you can type in chat (`/name args`). Put each one in its own folder under `~/.config/tack/extensions` and add an `extension.json` manifest like this one.

```json
{
  "name": "shout",
  "version": "0.1.0",
  "command": ["bun", "./main.js"],
  "network": false,
  "allowed_hosts": ["api.github.com"],
  "persistent": false,
  "tools": [{ "name": "shout", "description": "Return the text in capitals",
              "input_schema": { "type": "object", "properties": { "text": { "type": "string" } } } }],
  "commands": [{ "name": "ping", "description": "Replies pong" }]
}
```

Tack starts `command` from the workspace directory for each call. Arguments starting with `./` resolve inside the extension folder. The program receives one JSON request on stdin, such as `{"kind":"tool","name":"shout","arguments":{"text":"hello"}}` or `{"kind":"command","name":"ping","args":""}`. It returns one JSON line on stdout, such as `{"text":"HELLO","is_error":false}`.

By default, each call uses a fresh sandboxed process. Set `"persistent": true` in `extension.json` to keep one sandboxed worker alive across calls in a run, speaking newline-delimited JSON requests (`{"id":1,"kind":...}`) and replies (`{"id":1,"text":"...","is_error":false}`). In-memory state ends when the run ends or the worker exits. To remember something across runs, write it to a file in the workspace, or put it in the reply so the model has it.

### Extension permissions

- Extensions load only from `~/.config/tack/extensions`, never from a repository. At the start of a run each is copied into the run folder and runs from that read-only copy. Its name, version and content hash go in the log.
- **Every call runs in its own OS sandbox, even when the run uses `--sandbox none`.** In it, every run's log and the receipts are read-only or hidden, `~/.config/tack` is hidden, and the workspace has the same access as the model's commands. Network access is off unless the manifest sets `"network": true` or `"allowed_hosts": ["host"]` (enforced via `NetProxy` and logged in `execution.log.jsonl`).
- An extension gets a clean environment containing `PATH`, `HOME`, the locale, a scratch `TMPDIR`, `TACK_EXTENSION_DIR` and `TACK_WORKSPACE`. No API keys and none of Tack's own variables.
- The protocol has no way to change the sandbox, write the log or the transcript. Tool calls are logged like any other tool call. Chat commands are logged as `extension_command` and their output is shown to you, not sent to the model.
- An extension that needs a credential names it in the manifest, for example `"secrets": ["GITHUB_TOKEN"]`. Store it once with `tack secret set GITHUB_TOKEN` (the value is read from stdin into `~/.config/tack/secrets`, mode 600). Only extensions and MCP servers that name a secret get it, in their environment. Tack withholds it from the model’s commands and scrubs its value from the log. An extension whose secret isn't set is not loaded.
- Without an OS sandbox (no `sandbox-exec` or bubblewrap), extensions are not loaded. `--no-extensions` skips them.

## MCP servers

```sh
tack mcp add github --policy ask --allow-tool "get_*" --allow-tool "list_*" --allow-host api.github.com --secret GITHUB_TOKEN --description "GitHub issues and PRs" -- github-mcp-server stdio
tack mcp add linear --url https://mcp.linear.app/mcp --policy ask --secret LINEAR_KEY --description "Linear issues"
tack mcp add gw --url https://mcp.example.com/mcp --policy allow --header "X-Api-Key: \${GW_KEY}"
printf %s "$TOKEN" | tack secret set GITHUB_TOKEN
tack mcp list            # tack mcp remove <name>
```

The prompt lists the servers’ names and descriptions. The model can inspect and call tools on demand using commands in its sandbox.

```sh
tack mcp                                         # list servers
tack mcp github                                  # list github's tools and their arguments
tack mcp github list_issues --json '{"repo": "o/r"}'   # call one (or give the JSON on stdin)
```

### MCP permissions

- The command hands its request to Tack through the run folder. Tack, outside the sandbox, checks the server's policy, calls the server, records the call in the sealed log as `mcp_call`, and returns the result.
- Policies can be set server-wide (`allow`, `ask`, `deny`) and refined per tool with `--allow-tool PAT`, `--ask-tool PAT`, and `--deny-tool PAT` (`*` wildcards supported). With `ask`, Tack asks you to type `yes` each time. Unattended runs deny these requests unless started with `--approve-unsandboxed`. Denied tools fail without starting the server.
- **Local stdio servers run in their own OS sandbox,** using the extension profile. Logs and receipts are read-only or hidden, `~/.config/tack` is hidden, and the server has the same workspace access as the model’s commands. Use `--network` for open egress or `--allow-host HOST` for proxy-enforced host allowlists logged in `execution.log.jsonl`. Keep server programs outside `~/.config/tack`, which servers can't read either.
- **Remote Streamable HTTP servers (`--url`)** are called by Tack outside the model’s sandbox (supporting JSON and SSE replies and `Mcp-Session-Id`). With one `--secret` and no custom `Authorization` header, Tack sends `Authorization: Bearer <secret>`. Secret-backed headers (`--header "X-Key: \${NAME}"`) stay out of the model's environment and are scrubbed from the execution log.
- A server gets only the secrets it names. Servers can't see each other's secrets, and the model's commands see none.
- Servers start on first use and stop when the run ends. Requests from a server back to the client (sampling, roots, elicitation) are refused.
- Local MCP servers need the OS sandbox and the shell; remote HTTP servers only need `--no-shell` off. `--no-mcp` skips all servers.
