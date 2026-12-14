# Permissions and run limits

[← Tack](../README.md)

What the sandbox, the sealed log and the other protections guarantee, and where each one stops, is in [SECURITY.md](../SECURITY.md).

## Share a directory

By default, the sandbox reads the workspace and essential system and runtime paths. To share an external library or a tool installation, pass `--allow-read` once per directory.

```sh
tack -w ./app --allow-read ../shared-lib --allow-read /opt/example-sdk "Run the tests"
```

Paths are relative to the workspace unless absolute. Choose existing directories separate from the workspace. Tack refuses to share a home directory or paths overlapping protected credentials or Tack state. Grants are **read-only**, also apply to images, extensions, MCP servers and checks, and do not enable networking. Re-grant them on `tack recover`. A tool on `PATH` or a symlinked dependency outside the workspace may need a grant for its actual installation directory. Keep secrets out of the project and granted directories because anything read can reach the model provider.

## Network access

Tool networking is off by default. Use `--network` for unrestricted network access. To install packages from a specific registry, use `--allow-host` for each host.

```sh
tack --allow-host registry.npmjs.org "Add zod and update the tests."
tack --allow-host pypi.org --allow-host files.pythonhosted.org "Install the requirements and run pytest."
```

Commands then reach the network only through a proxy Tack runs outside the sandbox, set in `HTTPS_PROXY` and `HTTP_PROXY` (npm, pip, git, curl and Bun use it). `*.example.com` allows subdomains, `host:port` another port (80 and 443 otherwise). A host that isn't listed gets 403, a tool that ignores the proxy gets no network, and every connection, allowed or refused, is logged as a `network` entry.

Inside the sandbox, package-manager caches (npm, pip, Yarn, Bun, Go, uv and anything using `XDG_CACHE_HOME`) go to the run's scratch folder, since your home folder isn't writable there.

## Files and credentials

The model's commands can't read credential files in your home folder (`~/.ssh`, `~/.aws`, `~/.config/gh`, browser profiles, keychains and similar) and don't get credential-looking environment variables such as `GITHUB_TOKEN`. `--keep-env NAME` passes one variable through when a task needs it. Use `--deny-read PATH` to hide sensitive files or directories inside the workspace, or `--hide-dotenv` to hide `.env*` (except `.env.example`/`.sample`/`.template`/`.dist`) and private key/certificate files.

Start Tack in a project directory. The default tool sandbox allows writes in the workspace and its per-run temporary directory. Existing Git metadata and the execution log are read-only. Protected home tool installations are not writable. Tack’s private configuration, including ChatGPT credentials and log receipts, is hidden. Shell networking is off by default. The host provider client still connects to the model. Tack stops if its sandbox probe fails. [Sandbox implementation](../src/sandbox.ts)

## Approvals

While the sandbox is on, the model can ask to run one command outside it with the `bash_outside_sandbox` tool, giving a reason. In a chat, Tack shows the command and reason and waits for your decision. Type `yes` and press Enter to approve that one command. Anything else denies it, including Enter alone, Esc or pasted text. Unattended runs deny every request unless started with `--approve-unsandboxed`. The log records each request and decision before anything runs.

In a chat you can also type `/sandbox off` to run without the sandbox for a while, `/sandbox on` to restore it, and `/sandbox` to see which is in force. Tack handles these itself and logs each change. The model is informed of the change and cannot issue the command. Nothing the model does can turn the sandbox off.

Use `--network` to allow tool networking for a run. The legacy `--sandbox log` setting now uses workspace restrictions. Explicitly passing `--sandbox none --network` gives shell commands the host user's filesystem and network access.

## Run limits

Use `--max-turns` and `--max-time` (minutes) to bound a run, and `--bash-timeout` (milliseconds) to limit a shell command. For API-key runs with known rates, `--max-cost` stops new model requests, including summaries, once the estimate reaches the limit. A request already in progress can take the estimate over the limit. Use `--price` to supply custom rates. ChatGPT subscription runs display an API-equivalent cost estimate. Gemini plan runs show token counts only by default. Run `tack --help` for all options.
