import { readFileSync, statSync, writeSync } from "node:fs";
import { resolve } from "node:path";
import { demo } from "./anim/demo.ts";
import { savedChatModel } from "./chat-providers.ts";
import { openChatView } from "./chat-view.ts";
import { defaultChatWorkspace } from "./chat-workspace.ts";
import { verifyAttestation } from "./attest.ts";
import { buildSystemPrompt, parseCliArgs, USAGE } from "./cli-args.ts";
import { extensionCommand } from "./cli-model.ts";
import { migrateConfig } from "./config-migrate.ts";
import { canonical, configDir, legacyConfigDir } from "./paths.ts";
import { statusFor } from "./check.ts";
import { loginChatGPT, logoutChatGPT } from "./providers/chatgpt-auth.ts";
import { CATALOG } from "./providers/catalog.ts";
import { providersListing } from "./providers/custom.ts";
import { effortLevels } from "./providers/effort.ts";
import { allProviders, defaultModel } from "./providers/index.ts";
import { run, type RunHooks } from "./runner.ts";
import { assertWorkspace } from "./sandbox.ts";
import { formatRuns, listRuns, openSession, verifyChain } from "./session.ts";
import type { ProviderName } from "./types.ts";

export { buildSystemPrompt, extensionCommand, providersListing, run };

const err = (s: string) => process.stderr.write(`${s}\n`);
// In source builds version.ts imports ../package.json. Sandboxed helpers (cut,
// MCP, file tools, net-bridge) need only src/, never the surrounding checkout.
const version = async () => (await import("./version.ts")).VERSION;

/** The outcome of the last run, for --json. */
let outcome: Record<string, unknown> | null = null;
let jsonOutput = false;
let writingOutcome = false;

function exitWithOutcome(exitCode: number): never {
  if (!jsonOutput) process.exit(exitCode);
  if (!writingOutcome) {
    const result = outcome ?? { reason: "not_started" };
    const line = JSON.stringify({ status: statusFor(String(result.reason)), ...result, exit_code: exitCode }) + "\n";
    // An immediate exit can discard a pending pipe write. Emit just one result even if interrupted.
    writingOutcome = true;
    process.stdout.write(line, (error) => {
      if (!error) process.exit(exitCode);
      // The run is over and its result is only here, so write to the descriptor itself before giving up. The
      // leading newline ends whatever part of the first write got through; readers take the last line.
      try {
        writeSync(1, `\n${line}`);
      } catch (e) {
        err(`[harness] could not write the result: ${error.message}; ${e instanceof Error ? e.message : String(e)}`);
        process.exit(1);
      }
      process.exit(exitCode);
    });
  }
  return undefined as never;
}

const hooks: RunHooks = {
  onOutcome: (result) => { outcome = result; },
  exit: exitWithOutcome,
};

async function main(): Promise<number> {
  // Move old settings only from a top-level command: never from tack cut or file tools run inside a sandbox,
  // where the config directory is hidden on purpose.
  if (!process.env.TACK_LOG) {
    try {
      const moved = migrateConfig();
      if (moved.length) process.stderr.write(`[tack] moved ${moved.join(", ")} from ${legacyConfigDir()} to ${configDir()}\n`);
    } catch (e) {
      process.stderr.write(`[tack] could not move settings from ${legacyConfigDir()}: ${e instanceof Error ? e.message : String(e)}\n`);
    }
  }
  const { values, positionals } = parseCliArgs();
  jsonOutput = !!values.json;

  if (values.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (values.version) {
    process.stdout.write(`${await version()}\n`);
    return 0;
  }

  if (values.demo) {
    if (positionals.length > 1) throw new Error("Use tack --demo [tack|fire|status]");
    return demo(positionals[0]);
  }
  const [cmd, arg] = positionals;
  if (positionals.length === 2 && cmd === "login" && arg === "chatgpt") {
    const c = await loginChatGPT({ port: values.port ? Number(values.port) : undefined, openBrowser: !values["no-browser"], log: err });
    err(`Signed in${c.email ? ` as ${c.email}` : ""}. Token saved; it refreshes automatically.`);
    return 0;
  }
  if (positionals.length === 2 && cmd === "logout" && arg === "chatgpt") {
    err(logoutChatGPT() ? "Signed out." : "Was not signed in.");
    return 0;
  }
  // Only implicit chat workspaces and their session commands use the home fallback.
  // Never redirect an explicit -w or a standalone task into a different folder.
  const chatRequested = () => !positionals.length && values["task-file"] === undefined && process.stdin.isTTY && process.stdout.isTTY;
  const explicitWorkspace = values.workspace !== undefined;
  const sessionCommand = (cmd === "runs" && positionals.length === 1) || (cmd === "recover" && positionals.length <= 2)
    || values.resume !== undefined || values.branch !== undefined;
  if (!explicitWorkspace && (chatRequested() || sessionCommand)) values.workspace = defaultChatWorkspace();
  if (cmd === "runs" && positionals.length === 1) {
    const rows = listRuns(canonical(resolve((values.workspace as string | undefined) ?? ".")));
    if (values.plain || !process.stdin.isTTY || !process.stdout.isTTY || !rows.length) {
      process.stdout.write(formatRuns(rows));
      return 0;
    }
    const { browseRuns } = await import("./tui/runs.ts");
    const chosen = await browseRuns(rows);
    if (chosen === null) return 0;
    // Resume the chosen run in a chat, with its own provider and model unless flags say otherwise.
    const row = rows.find((r) => r.runId === chosen)!;
    values.resume = chosen;
    values.provider ??= row.provider || undefined;
    values.model ??= row.model || undefined;
    positionals.splice(0);
  }
  if (cmd === "providers" && positionals.length <= 2) {
    process.stdout.write(providersListing(arg));
    return 0;
  }
  if (cmd === "recover" && positionals.length <= 2) {
    if (values.check !== undefined || values["check-file"] || values["check-after-edit"] || values["self-review"]) {
      throw new Error("Recovery uses the original checks. Start a new run to change them.");
    }
    const { recoverCli } = await import("./recover-cli.ts");
    const runWithHooks: Parameters<typeof recoverCli>[3] = (v, t, c, p, s, rec) => run(v, t, c, p, s, rec, false, hooks);
    const code = await recoverCli(values, arg, await version(), runWithHooks, (result) => { outcome = result; });
    if (code === 3) outcome ??= { reason: "halted" };
    return code;
  }
  if (positionals.length <= 2 && cmd === "verify") {
    // Never start a run from a verify with a missing or empty path.
    if (!arg) { err("Usage: tack verify [--chain-only] [--pubkey <path>] <path/to/execution.log.jsonl>"); return 2; }
    if (values.pubkey) {
      const att = verifyAttestation(arg, String(values.pubkey));
      if (!att.ok) {
        process.stdout.write(`FAIL attestation: ${att.error}\n`);
        return 1;
      }
      process.stdout.write(`OK attestation (${att.payload!.entries} entries, status ${att.payload!.status}, pubkey ${att.payload!.pubkey_fingerprint.slice(0, 12)}...)\n`);
    }
    if (arg.endsWith("attestation.json")) return values.pubkey ? 0 : (() => { err("pass --pubkey <path> to verify attestation.json"); return 2; })();
    const links = verifyChain(arg, { chainOnly: !!values["chain-only"] || !!values.pubkey });
    const what = values["chain-only"] ? "hash chain intact (receipt unchecked)"
      : values.pubkey ? "hash chain + Ed25519 attestation verified"
      : "completion receipt verified";
    links.forEach((r, i) => {
      const label = i === 0 ? "" : `parent ${r.runId}: `;
      if (r.ok) process.stdout.write(`${label}OK: ${r.entries} entries, ${what}\n`);
      else process.stdout.write(`${label}FAIL after ${r.entries} good entries: ${r.error}\n`);
    });
    return links.every((r) => r.ok) ? 0 : 1;
  }

  if (values.resume !== undefined && values.branch !== undefined) throw new Error("Use --resume or --branch, not both");
  if (values.at !== undefined && values.branch === undefined) throw new Error("--at goes with --branch");
  if (values.branch !== undefined && values.at === undefined) throw new Error("--branch needs --at <block ID>, for example --at c12");
  const parentRef = (values.resume ?? values.branch) as string | undefined;
  const session = parentRef === undefined ? undefined
    : openSession(canonical(resolve((values.workspace as string | undefined) ?? ".")), parentRef, values.at as string | undefined);
  if (session) err(`[tack] continuing run ${session.parent.runId}${session.at === null ? "" : ` up to the turn of r${session.at}`}`);

  const interactive = chatRequested();
  if (interactive && session && !values.provider && !values.model && !values["base-url"]) {
    values.provider = session.parent.provider;
    values.model = session.parent.model;
  }
  const useDefault = interactive && !session && values.provider === undefined && values.model === undefined && values["base-url"] === undefined;
  const saved = useDefault ? savedChatModel() : undefined;
  if (saved) Object.assign(values, saved);
  if (values.effort === "default") values.effort = undefined;
  if (values.effort && (!useDefault || saved)) {
    const provider = String(values.provider ?? "claude-api");
    const model = String(values.model ?? defaultModel(provider) ?? "");
    const levels = effortLevels(provider, model);
    if (!levels.includes(String(values.effort)) && (levels.length || CATALOG[provider]?.models[model] || provider === "gemini-sub" || provider === "claude-sub")) {
      throw new Error(`--effort for ${model} must be ${["default", ...levels].join(", ")}`);
    }
  }

  if (values["check-after-edit"] && !values.check) throw new Error("--check-after-edit requires --check");
  if (values["self-review"] && !values.check) throw new Error("--self-review requires --check");
  if (interactive) {
    if (values.check !== undefined || values["check-file"]) throw new Error("--check needs an unattended task");
    const name = (values.provider ?? "claude-api") as ProviderName;
    if (!allProviders().includes(name)) throw new Error(`--provider must be one of ${allProviders().join(", ")}`);
    const workspace = canonical(String(values.workspace ?? "."));
    if (values.sandbox !== "none") assertWorkspace(workspace);
    if (explicitWorkspace && !statSync(workspace, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(`workspace is not a directory: ${workspace}`);
    }
    const chat = await openChatView(workspace, String(values.model ?? defaultModel(name) ?? "(set --model)"), values.effort as string | undefined);
    try {
      return await run(values, undefined, chat, undefined, session, undefined, useDefault, hooks);
    } finally {
      chat.close();
    }
  }
  if (Bun.argv.length === 2) {
    process.stdout.write(USAGE);
    return 0;
  }
  const task = values["task-file"] ? readFileSync(String(values["task-file"]), "utf8").trim() : positionals.join(" ").trim();
  if (!task) {
    process.stderr.write(USAGE);
    return 1;
  }
  return run(values, task, undefined, undefined, session, undefined, false, hooks);
}

export function runCliMain(): Promise<void> {
  return main()
    .then(exitWithOutcome)
    .catch((e) => {
      err(`[harness] fatal: ${e instanceof Error ? e.message : String(e)}`);
      outcome ??= { reason: "fatal", error: e instanceof Error ? e.message : String(e) };
      exitWithOutcome(1);
    });
}
