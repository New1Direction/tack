import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CommandProgress } from "./anim/command.ts";
import { type AnimEvent } from "./anim/state.ts";
import { signingKeyPath, signRun } from "./attest.ts";
import { cacheCosts, CUT_TIMINGS, extendedTtl, type CacheTtl, type CutTiming } from "./cache-policy.ts";
import { Changes, diff } from "./changes.ts";
import { CLEAR, readChatMessage } from "./chat-commands.ts";
import { type SetupOptions } from "./chat-providers.ts";
import { ChatQueue } from "./chat-queue.ts";
import { type ChatView } from "./chat-view.ts";
import { chatDirectory, prepareChatWorkspace, workspaceLabel } from "./chat-workspace.ts";
import { acceptance, statusFor, type Acceptance, type CheckResult } from "./check.ts";
import { buildSystemPrompt, fmtDur, fmtTok, num, type Values } from "./cli-args.ts";
import { extensionCommand, loadMcpServers, modelConfig, selectModel } from "./cli-model.ts";
import { BYTES_PER_TOKEN } from "./compact.ts";
import { contextBudget, ContextLimit, fitRequest, isOverflow, messageTokens, requiredReplay } from "./context-window.ts";
import { crashPoint } from "./crash.ts";
import { RunJournal } from "./durable.ts";
import { ExtensionHost, extensionsDir, installExtensions, isolatedSpec } from "./extensions.ts";
import { ExecutionLog, receiptStore } from "./log.ts";
import { McpBroker, mcpSection } from "./mcp.ts";
import { NetProxy, parseHostRule, type HostRule } from "./net-proxy.ts";
import { canonical, privateDirs, within } from "./paths.ts";
import { estimateCostUsd } from "./pricing.ts";
import { instructionsSection, loadProjectInstructions } from "./project-instructions.ts";
import { AccountModels } from "./providers/account-models.ts";
import { headerSecretNames, loadCustomProviders } from "./providers/custom.ts";
import { createProvider, defaultModel } from "./providers/index.ts";
import { denyReads, readGrants } from "./read-policy.ts";
import { type Recovered, sweepRecovery } from "./recover.ts";
import { runNote } from "./run-note.ts";
import { createContextManager } from "./runner-context.ts";
import { createToolExecutor } from "./runner-tools.ts";
import { sandboxNote } from "./sandbox-command.ts";
import { assertWorkspace, detectSandboxKind, probeSandbox, type SandboxMode, type SandboxSpec } from "./sandbox.ts";
import { openSession, parentRecord, type Session } from "./session.ts";
import { installSkills, skillsSection } from "./skills.ts";
import { runSubtask } from "./subrun.ts";
import { TACK_CLI, ToolRuntime, type ToolRuntimeOptions } from "./tools.ts";
import { Transcript } from "./transcript.ts";
import { contextTokens, emptyUsage, type Message, type ModelResponse, type ToolCall, type ToolDefinition, type ToolResult, type Usage } from "./types.ts";
import { diffSnapshots, snapshotWorkspace } from "./workspace-manifest.ts";

export type Chat = Omit<ChatView, "approve" | "replyDelta" | "replyReset"> & Partial<Pick<ChatView, "approve" | "replyDelta" | "replyReset">>;
export type Prepare = (transcript: Transcript, runtime: ToolRuntime, log: ExecutionLog) => Promise<void>;
export type TurnLimit = { workspace: string; runId: string; maxTurns: number };
export interface RunHooks {
  onOutcome?: (result: Record<string, unknown>) => void;
  exit?: (code: number) => never | void;
  readOnly?: boolean;
  suppressStdout?: boolean;
  parentSubrun?: { run_id: string; log_hash: string; op: string };
}
interface ChatControls {
  account?: AccountModels;
  setup: SetupOptions;
  resume: (id: string) => string | typeof CLEAR;
  cd: (path: string) => string | typeof CLEAR;
}

const err = (s: string) => process.stderr.write(`${s}\n`);
const version = async () => (await import("./version.ts")).VERSION;

/** /clear and /cd seal the run and release its resources before the next task starts. */
export async function run(options: Values, task: string | undefined, chat?: Chat, prepare?: Prepare, session?: Session,
  recovered?: Recovered, useDefault = false, hooks?: RunHooks): Promise<number> {
  const values = { ...options };
  const account = chat ? new AccountModels(!!values["base-url"]) : undefined;
  const setup: SetupOptions = { customEndpoint: !!values["base-url"], noBrowser: !!values["no-browser"],
    port: values.port ? Number(values.port) : undefined, remember: useDefault };
  let nextWorkspace: string | undefined;
  let nextSession: Session | undefined;
  let opening = true;
  const controls: ChatControls = {
    account, setup,
    resume(id) {
      nextSession = openSession(canonical(String(values.workspace ?? ".")), id);
      return CLEAR;
    },
    cd(path) {
      const current = canonical((values.workspace as string | undefined) ?? ".");
      if (!path) return `Working in ${workspaceLabel(current)}. Use /cd <project folder> to start a fresh chat.`;
      const target = chatDirectory(current, path);
      if (target === current) return `Already working in ${workspaceLabel(current)}.`;
      nextWorkspace = target;
      return CLEAR;
    },
  };
  const showPreviousReply = () => {
    if (chat && session?.at === null && session.parent.limitReply) {
      chat.activity("Last reply from the saved run");
      chat.reply(session.parent.limitReply);
    }
  };
  showPreviousReply();
  for (;;) {
    if (task === undefined) {
      if (!chat) throw new Error("Missing task");
      const provider = String(values.provider ?? (useDefault ? "" : "claude-api"));
      const first = await readChatMessage(chat, {
        current: { provider, model: String(values.model ?? defaultModel(provider) ?? "") },
        showProviderPicker: opening,
        ...controls, effort: values.effort as string | undefined,
        setEffort: (value) => { values.effort = value; },
        select: (next, effort) => {
          const notice = selectModel(values, next);
          values.effort = effort;
          return notice;
        },
        sandbox: () => "Start a task first. The sandbox applies once a run starts.",
      });
      if (first === null) return 0;
      if (first !== CLEAR) task = first;
    }
    let limit: TurnLimit | undefined;
    if (task !== undefined) {
      if (chat && typeof values.workspace === "string") prepareChatWorkspace(values.workspace);
      const result = await runOnce(values, task, chat, prepare, session, recovered, controls, hooks);
      if (typeof result === "number") return result;
      if (result !== CLEAR) limit = result;
    }
    opening = false;
    task = undefined;
    session = nextSession;
    nextSession = undefined;
    recovered = undefined;
    prepare = undefined;
    if (limit && chat) {
      chat.controls?.(undefined);
      chat.activity(`Turn limit reached (${limit.maxTurns}/${limit.maxTurns}). Run saved · ${limit.runId.slice(-16)}`);
      try {
        session = openSession(limit.workspace, limit.runId);
        chat.activity("Send a message to continue with fresh run limits, /clear to start over, or /exit.");
      } catch (error) {
        chat.activity(`Could not reopen the saved chat. ${(error as Error).message} Your next message starts a new chat.`);
      }
      continue;
    }
    chat?.clear?.();
    if (nextWorkspace) {
      values.workspace = nextWorkspace;
      const granted = values["allow-read"];
      delete values["allow-read"];
      chat?.setWorkspace?.(nextWorkspace);
      chat?.activity(`New chat in ${workspaceLabel(nextWorkspace)}.${granted ? " Previous read grants cleared." : ""}`);
      nextWorkspace = undefined;
    } else if (session) {
      chat?.activity("Continuing " + session.parent.runId + " · " + session.parent.task.slice(0, 180) + " · next message shares this history with the selected provider.");
      showPreviousReply();
    } else chat?.activity("New chat. Previous runs are saved.");
  }
}

async function runOnce(values: Values, task: string, chat?: Chat, prepare?: Prepare, session?: Session,
  recovered?: Recovered, controls?: ChatControls, hooks?: RunHooks): Promise<number | typeof CLEAR | TurnLimit> {
  const quiet = !!hooks?.suppressStdout;
  const logErr = (s: string) => { if (!quiet) err(s); };
  const out = (text: string) => {
    if (quiet) return;
    (values.json ? process.stderr : process.stdout).write(text);
  };
  const account = controls?.account;
  let { providerName, model, priceOverride, isSub, cacheTtl, knownPrice } = modelConfig(values);
  let effort = values.effort as string | undefined;
  const workspace = canonical((values.workspace as string | undefined) ?? ".");
  if (!existsSync(workspace) || !statSync(workspace).isDirectory()) throw new Error(`workspace is not a directory: ${workspace}`);

  const maxTurns = Math.floor(num(values["max-turns"] as string, "max-turns", 100));
  const maxCost = num(values["max-cost"] as string, "max-cost", 5);
  const onUnknown = (values["on-unknown"] as string | undefined) ?? "halt";
  if (!["halt", "skip", "retry"].includes(onUnknown)) throw new Error(`--on-unknown must be halt, skip or retry, got "${onUnknown}"`);
  const maxTimeMs = num(values["max-time"] as string, "max-time", 120) * 60_000;
  const bashTimeoutMs = Math.floor(num(values["bash-timeout"] as string, "bash-timeout", 120_000));
  const outputCap = values["max-tokens"] === undefined ? undefined : num(values["max-tokens"] as string, "max-tokens", 0);
  const windowOverride = values["context-window"] === undefined ? undefined : num(values["context-window"] as string, "context-window", 0);
  const budgetFor = (name: string, id: string) => {
    const saved = recovered?.meta;
    const previous = saved?.provider === name && saved.model === id ? saved.contextWindow as number | undefined : undefined;
    return contextBudget(name, id, outputCap, windowOverride, account?.contextWindow(name, id) ?? previous);
  };
  let budget = budgetFor(providerName, model);
  const maxResultChars = Math.floor(num(values["max-result-chars"] as string, "max-result-chars", 20_000));
  const requested = ((values.sandbox as string | undefined) ?? "workspace") as SandboxMode;
  const plan = recovered ? recovered.meta.acceptance as Acceptance | undefined
    : acceptance(workspace, values.check as string | undefined, values["check-file"] as string[] | undefined);
  const selfReview = !!values["self-review"];
  if (plan && (chat || requested === "none" || values["approve-unsandboxed"])) {
    throw new Error("--check requires an unattended run with the OS sandbox enabled and no unsandboxed commands");
  }
  if (!["workspace", "log", "none"].includes(requested)) throw new Error("--sandbox must be workspace, log or none");
  if (values.network && values["no-network"]) throw new Error("Conflicting network options");
  if (requested === "none" && !values.network) throw new Error("--sandbox none requires --network");
  if (requested === "none" && values["approve-unsandboxed"]) throw new Error("--approve-unsandboxed has no effect with --sandbox none");
  const allowHosts = (values["allow-host"] as string[] | undefined) ?? [];
  const hostRules: HostRule[] = allowHosts.map(parseHostRule);
  if (hostRules.length && values.network) throw new Error("--allow-host limits the network to those hosts; leave out --network");
  if (hostRules.length && requested === "none") throw new Error("--allow-host needs the sandbox to enforce it; it can't be used with --sandbox none");
  if (requested !== "none") assertWorkspace(workspace);
  const allowRead = readGrants(workspace, (values["allow-read"] as string[] | undefined) ?? []);
  const denyRead = denyReads(workspace, (values["deny-read"] as string[] | undefined) ?? [], !!values["hide-dotenv"]);
  if (privateDirs().some((p) => within(p, workspace))) throw new Error("Choose a workspace outside Tack's private config");

  const signRequested = !hooks?.readOnly && (!!values.sign || typeof values["signing-key"] === "string");
  const signKey = typeof values["signing-key"] === "string" ? String(values["signing-key"]) : signingKeyPath();
  if (signRequested && !existsSync(signKey)) {
    throw new Error(`signing key not found at ${signKey} (create one with: tack keygen)`);
  }

  mkdirSync(receiptStore(), { recursive: true, mode: 0o700 });
  const harnessDir = join(workspace, ".harness");
  const runs = join(harnessDir, "runs");
  for (const dir of [harnessDir, runs]) {
    if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("Run directory cannot be a symbolic link");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const ignore = join(harnessDir, ".gitignore");
  try { writeFileSync(ignore, "*\n", { flag: "wx" }); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
  if (!recovered) sweepRecovery();

  const beforeSnapshot = snapshotWorkspace(workspace);
  const runId = recovered?.runId ?? `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomBytes(8).toString("hex")}`;
  const runDir = recovered?.runDir ?? join(runs, runId);
  if (!recovered) mkdirSync(runDir, { mode: 0o700 });
  const log = recovered?.log ?? new ExecutionLog(join(runDir, "log"));
  const kind = detectSandboxKind();
  let proxy: NetProxy | undefined;
  let proxySpec: SandboxSpec["proxy"];
  if (hostRules.length && kind) {
    proxy = new NetProxy(hostRules, (e) => log.append({ event: "network", ...e }));
    const endpoint = await proxy.start(kind === "bwrap");
    proxySpec = { ...endpoint, hosts: allowHosts, ...(endpoint.socket ? { bridge: [...TACK_CLI, "net-bridge"] } : {}) };
  }
  const spec: SandboxSpec = {
    mode: requested, kind, workspace, allowRead, ...(denyRead.length ? { denyRead } : {}),
    logDir: log.dir, network: !!values.network, proxy: proxySpec,
  };
  const problem = probeSandbox(spec);
  if (problem) throw new Error(`Workspace sandbox unavailable: ${problem}`);
  const transcript = new Transcript(join(runDir, "transcript.md"), session ? session.parent.task : task, workspace, spec, recovered?.checkpointText);
  if (session) transcript.seed(session.body);
  const skills = values["no-skills"] || recovered ? { skills: [], skipped: [] } : installSkills(workspace, join(runDir, "skills"));
  if (!recovered) transcript.appendNotes([
    runNote(runId, log.path, transcript.path, skills.skills.length ? join(runDir, "skills") : undefined),
    ...(requested === "none" ? [] : ["Reads are limited to the workspace, system and runtime resources" +
      (allowRead.length ? ` and these read-only directories: ${JSON.stringify(allowRead)}` : "") + "."]),
    ...(denyRead.length ? [`${denyRead.length} workspace path(s) hidden by policy.`] : []),
  ]);
  if (plan && !recovered) transcript.appendNotes([
    "Before accepting a final reply Tack will run this read-only check without network access: " +
    JSON.stringify(plan.command) + ". Fix failures when reported. Leave these pinned files unchanged: " +
    JSON.stringify(plan.files.map((f) => f.path)),
    ...(values["check-after-edit"] ? ["Tack will also check changed files after edit batches while turns remain. Use failures to repair the code. When done, reply without tools for a fresh final check."] : []),
  ]);
  if (session) transcript.appendUser(task);
  const warnings: string[] = [];
  if (values["no-cut"] && values["cut-nudge"]) throw new Error("--cut-nudge requires cut to be enabled");
  const compactAt = values["compact-at"] === undefined ? undefined : Math.floor(num(values["compact-at"] as string, "compact-at", 0));

  const approveEscape: ToolRuntimeOptions["approveEscape"] = chat?.approve
    ? async (request) => ({ approved: await chat.approve!(request), by: "user" })
    : values["approve-unsandboxed"] ? async () => ({ approved: true, by: "flag" }) : undefined;
  const shell = !values["no-shell"];
  const timing = (values["cut-timing"] as string | undefined) ?? "auto";
  if (!CUT_TIMINGS.includes(timing as CutTiming)) throw new Error(`--cut-timing must be ${CUT_TIMINGS.join(", ")}`);
  const fixedTurnsLeft = values["cut-turns-left"] === undefined ? undefined : Math.floor(num(values["cut-turns-left"] as string, "cut-turns-left", 1));

  if (recovered?.extensions.length && !spec.kind) throw new Error("this run used extensions, which need the OS sandbox, and it is unavailable here");
  const installed = recovered ? { extensions: recovered.extensions, skipped: [] }
    : values["no-extensions"] || hooks?.readOnly ? { extensions: [], skipped: [] }
    : spec.kind ? installExtensions(join(runDir, "extensions"))
    : { extensions: [], skipped: existsSync(extensionsDir()) ? [{ path: "all", reason: "extensions need the OS sandbox, which is unavailable here" }] : [] };
  for (const s of installed.skipped) warnings.push(`extension ${s.path} not loaded: ${s.reason}`);
  const extensions = installed.extensions.length
    ? new ExtensionHost(installed.extensions, spec, (extension, e) => log.append({ event: "network", source: "extension", extension, ...e }))
    : undefined;
  const mcpServers = loadMcpServers(values["no-mcp"] === true || !!hooks?.readOnly, !!spec.kind, shell, warnings);
  const hasLocalMcp = Object.values(mcpServers).some((s) => !s.url);
  if (requested === "none" && (extensions || hasLocalMcp)) {
    assertWorkspace(workspace);
    const problem = probeSandbox(isolatedSpec(spec, false));
    if (problem) throw new Error(`Extension/MCP sandbox unavailable: ${problem}`);
  }
  const providerHeaders = loadCustomProviders()[providerName]?.headers;
  const changes = new Changes(workspace, spec);
  let currentOp: string | undefined;
  let lastTurn = recovered?.turn ?? 0;

  const total: Usage = recovered ? { ...recovered.restore.total } : emptyUsage();
  let cost = recovered?.restore.cost ?? 0;
  let apiCost = recovered?.restore.apiCost ?? 0;
  let unknownPrice = recovered?.restore.unknownPrice ?? false;
  const atCostLimit = () => !isSub && knownPrice && apiCost >= maxCost;
  const started = performance.now() - (recovered?.restore.activeMs ?? 0);

  const runtime = new ToolRuntime({
    onOutput: chat?.preview ? (chunk) => chat.preview?.(chunk) : undefined,
    extensions,
    hiddenEnv: [
      ...installed.extensions.flatMap((e) => e.secrets),
      ...Object.values(mcpServers).flatMap((s) => s.secrets),
      ...headerSecretNames(providerHeaders),
    ],
    keepEnv: (values["keep-env"] as string[] | undefined) ?? [],
    shell,
    approveEscape,
    workspace,
    log,
    sandbox: spec,
    cutEnabled: !values["no-cut"],
    bashTimeoutMs,
    maxResultChars,
    maxCaptureBytes: 8 * 1024 * 1024,
    readOnly: !!hooks?.readOnly,
    subruns: !!values.subruns && !hooks?.readOnly,
    onSubrun: (req) => runSubtask(req, {
      parentRunId: runId,
      parentLogHash: () => log.lastHash,
      parentOp: () => currentOp ?? "run",
      values,
      remainingTurns: () => maxTurns - lastTurn,
      remainingCostUsd: () => (isSub || !knownPrice ? undefined : Math.max(0, maxCost - apiCost)),
      recordCost: (delta) => {
        cost += delta;
        if (!isSub) apiCost += delta;
      },
      runFn: run,
    }),
  });

  const mcp = Object.keys(mcpServers).length ? new McpBroker(mcpServers, spec, log, approveEscape) : undefined;
  mcp?.start();
  let progress: CommandProgress | undefined;
  const connect = (name: string, id: string, ttl: CacheTtl) => createProvider(name, id, {
    maxTokens: budgetFor(name, id).output,
    baseUrl: values["base-url"] as string | undefined,
    cacheTtl: ttl,
    runId,
    onRetry: (info) => {
      log.append({ event: "api_retry", ...info });
      if (chat?.retry) chat.retry(info);
      else if (chat) chat.activity(`Retry ${info.attempt} in ${Math.ceil(info.waitMs / 1000)}s · ${info.reason}`);
      else if (!quiet) {
        const message = `[harness] API retry ${info.attempt} in ${info.waitMs}ms: ${info.reason}`;
        if (progress) progress.message(message); else err(message);
      }
    },
  });
  let provider = connect(providerName, model, cacheTtl);
  const project = values["no-project-instructions"] ? { text: "", files: [], skipped: [] } : loadProjectInstructions(workspace, spec);
  for (const s of project.skipped) warnings.push(`${s.path} not read: ${s.reason}`);
  for (const s of skills.skipped) warnings.push(`skill ${s.path} not loaded: ${s.reason}`);
  const systemPrompt = recovered ? String(recovered.meta.system_prompt)
    : buildSystemPrompt(runtime.definitions, !!chat, !values["no-cut"], shell && !hooks?.readOnly) + instructionsSection(project) + skillsSection(skills.skills) + mcpSection(mcpServers);
  if (recovered) {
    const was = (recovered.meta.tools as ToolDefinition[]);
    const previous = was.find((d) => d.name === "read")?.input_schema.properties as Record<string, unknown> | undefined;
    const current = runtime.definitions.find((d) => d.name === "read")?.input_schema.properties as Record<string, unknown> | undefined;
    if (previous && current && !Object.hasOwn(previous, "column")) delete current.column;
    const diffTools = [...new Set([...was, ...runtime.definitions].map((d) => d.name))].filter((n) =>
      JSON.stringify(was.find((d) => d.name === n)) !== JSON.stringify(runtime.definitions.find((d) => d.name === n)));
    if (diffTools.length) {
      extensions?.stop(); mcp?.stop(); proxy?.stop();
      throw new Error(`can't continue: tools differ from the ones the run started with (${diffTools.join(", ")}). ` +
        `Pass any required --allow-read, --allow-host, --keep-env, --network, --sandbox or --approve-unsandboxed flags to tack recover again.`);
    }
  }
  if (!knownPrice && !isSub) warnings.push(`no price known for ${model}; --max-cost is not enforced (pass --price)`);

  if (!recovered) log.append({
    event: "run_start",
    acceptance: plan, check_after_edit: !!values["check-after-edit"], self_review: selfReview,
    run_id: runId,
    on_unknown: onUnknown,
    env_removed: runtime.removedEnv,
    provider: providerName,
    model,
    effort,
    workspace,
    task: session ? session.parent.task : task,
    ...(session ? { message: task, parent: parentRecord(session) } : {}),
    ...(hooks?.parentSubrun ? { parent_subrun: hooks.parentSubrun } : {}),
    sandbox: {
      requested, mode: spec.mode, kind: spec.kind, network: spec.network,
      allowed_hosts: allowHosts, allowed_read: allowRead, ...(denyRead.length ? { denied_read: denyRead } : {}),
      escape: chat?.approve ? "ask" : values["approve-unsandboxed"] ? "approve_all" : "deny",
      shell: shell && !hooks?.readOnly, ...(hooks?.readOnly ? { read_only: true } : {}),
    },
    limits: { maxTurns, maxCost, maxTimeMs, bashTimeoutMs, maxTokens: budget.output, contextWindow: budget.window, maxResultChars },
    cut: values["no-cut"] ? "off" : { timing, turns_left: fixedTurnsLeft ?? "estimated" },
    drop_thinking: !!values["drop-thinking"],
    project_instructions: values["no-project-instructions"] ? "off" : project.files,
    extensions: values["no-extensions"] || hooks?.readOnly ? "off" : installed.extensions.map((e) => ({
      name: e.name, version: e.version, sha256: e.sha256, network: e.network,
      ...(e.allowed_hosts?.length ? { allowed_hosts: e.allowed_hosts } : {}),
      persistent: !!e.persistent,
      tools: e.tools.map((t) => t.name), commands: e.commands.map((c) => c.name),
    })),
    mcp: values["no-mcp"] || hooks?.readOnly ? "off" : Object.entries(mcpServers).map(([name, s]) => ({
      name, policy: s.policy, network: s.network,
      ...(s.allowedHosts?.length ? { allowed_hosts: s.allowedHosts } : {}),
      ...(s.toolPolicies ? { tool_policies: s.toolPolicies } : {}),
      secrets: s.secrets,
      ...(s.command ? { command: s.command } : { url: s.url }),
    })),
    skills: values["no-skills"] ? "off" : skills.skills.map(({ name, source, sha256, files, bytes }) => ({ name, source, sha256, files, bytes })),
    cache: { ttl: cacheTtl, ...cacheCosts(model, cacheTtl, priceOverride) },
    warnings,
    system_prompt: systemPrompt,
    tools: runtime.definitions,
  });
  if (prepare && !recovered) await prepare(transcript, runtime, log);
  const rj = recovered?.rj ?? RunJournal.start(runId, {
    acceptance: plan, contextWindow: budget.window,
    version: await version(), workspace, run_dir: runDir, task: session ? session.parent.task : task, chat: !!chat,
    values: Object.fromEntries(Object.entries(values).filter(([k]) => !["resume", "branch", "at", "task-file"].includes(k))),
    model, provider: providerName, price: priceOverride ?? null, extended_ttl: extendedTtl(cacheTtl),
    sandbox: { requested }, extensions: installed.extensions.map((e) => e.name), mcp: Object.keys(mcpServers),
    system_prompt: systemPrompt, tools: runtime.definitions,
    initial_transcript: readFileSync(transcript.path, "utf8"),
  });
  if (recovered) {
    rj.record("run", "recovered", { turn: recovered.turn });
    log.append({ event: "recovery", ...recovered.report, allowed_read: allowRead, elevations_dropped: recovered.report.elevations_dropped ?? [] });
  } else {
    rj.checkpoint(0, transcript.path, log, 1);
  }
  if (!chat) {
    logErr(`[harness] provider=${providerName} model=${model} sandbox=${spec.mode}${spec.kind && spec.mode !== "none" ? `(${spec.kind})` : ""}${spec.network ? "" : " no-network"}`);
    logErr(`[harness] transcript=${transcript.path}`);
    logErr(`[harness] log=${log.path}`);
  }
  for (const w of warnings) {
    if (chat) chat.activity(w);
    else logErr(`[harness] warning: ${w}`);
  }

  const chatQueue = chat ? new ChatQueue(rj, chat) : undefined;
  let interrupted = !!recovered && rj.records.some((r) => r.state === "interrupted" && r.turn === recovered.turn && !recovered.waiting);
  chat?.controls?.({
    runId,
    enqueue: (input) => chatQueue!.add(input),
    interrupt: () => {
      interrupted = true;
      runtime.cleanup();
      rj.record("chat.input", "interrupted", { turn: lastTurn });
    },
    changes(command, args) {
      if (command === "diff") {
        const edits = changes.list().filter((c) => !args || c.path === args);
        return edits.map((c) => {
          const patch = diff(c);
          return (c.before === null ? "A " : "M ") + c.path + "  +" + patch.added + " −" + patch.removed + "\n" + patch.rows.join("\n");
        }).join("\n") || "No matching tracked text edits in this session. Shell changes are not tracked.";
      }
      const confirm = args.startsWith("--yes ");
      const result = changes.restore(command === "redo", confirm ? args.slice(6).trim() : args, confirm);
      if (confirm) {
        log.append({ event: "user_restore", command, result });
        transcript.appendNotes(["User action: " + result + " Re-read before editing."]);
        check = undefined;
        rj.waiting(lastTurn, transcript.path, log, { provider: providerName, model, price: values.price as string | undefined, cacheTtl, effort, contextWindow: budget.window });
      }
      return result;
    },
  });
  progress = chat || quiet ? undefined : new CommandProgress(task, started);
  const emit = (event: AnimEvent) => chat ? chat.event(event) : progress?.event(event);
  let lastUsage = emptyUsage();
  let breakdown = "";
  let missingCacheReads = recovered?.restore.missingCacheReads ?? 0;
  const unaccountedCalls = recovered?.restore.unaccountedCalls ?? 0;
  for (const [key, output] of recovered?.restore.outputs ?? []) transcript.restoreOutput(key, output);

  const costLabel = (): string => {
    const subscriptionName = providerName === "gemini-sub" ? "Gemini plan" : providerName === "claude-sub" ? "Claude plan" : "ChatGPT plan";
    if (!isSub) return `$${apiCost.toFixed(4)}`;
    const amount = `~$${(cost - apiCost).toFixed(4)} API-equivalent`;
    return apiCost ? `$${apiCost.toFixed(4)} API + ${amount} on plans` : `${amount} (billed to ${subscriptionName})`;
  };

  const updateMeter = () => chat?.meter(fmtTok(contextTokens(total) + total.outputTokens),
    apiCost || (knownPrice && !isSub) ? "$" + apiCost.toFixed(4) : "", {
      input: contextTokens(lastUsage), window: budget.window, cached: lastUsage.cacheReadTokens,
      breakdown,
      totals: total.inputTokens + " uncached input · " + total.cacheReadTokens + " cache read · " + total.cacheWriteTokens + " cache write" + (missingCacheReads ? " (partial cache reporting)" : ""),
      output: total.outputTokens, cost: unknownPrice || !knownPrice ? "Pricing unavailable or incomplete" : costLabel(),
    });

  const logOnce = (op: string, event: Record<string, unknown> & { event: string }): number =>
    log.opSeq(op, event.event) ?? log.append({ ...event, op });

  const addUsage = (u: Usage) => {
    total.inputTokens += u.inputTokens;
    total.cacheReadTokens += u.cacheReadTokens;
    total.cacheWriteTokens += u.cacheWriteTokens;
    total.outputTokens += u.outputTokens;
    const amount = estimateCostUsd(model, u, priceOverride, extendedTtl(cacheTtl));
    if (amount === null) unknownPrice = true;
    cost += amount ?? 0;
    if (!isSub) apiCost += amount ?? 0;
    return { provider: providerName, model, cost_usd: amount, subscription: isSub };
  };

  const ctx = createContextManager({
    workspace, runDir, transcript, log, rj, values, timing: timing as CutTiming, fixedTurnsLeft,
    recovered, shell: shell && !hooks?.readOnly, initialModel: model, initialCacheTtl: cacheTtl, initialPriceOverride: priceOverride,
    maxTurns, maxTimeMs, maxCost, startedAt: started,
    getBudgetInput: () => budget.input,
    getProvider: () => provider,
    getEffort: () => effort,
    getBillingState: () => ({ total, missingCacheReads, isSub, knownPrice, apiCost }),
    costLabel, addUsage, logOnce,
  });

  let stopping = false;
  let check: CheckResult | undefined;
  let reviewTurn = rj.records.find((r) => r.state === "requested" && r.self_review === true)?.turn as number | undefined;
  let checkGroup: number | undefined;
  const cancelCheck = () => {
    if (checkGroup) try { process.kill(-checkGroup, "SIGKILL"); } catch { /* already gone */ }
  };

  let finished = false;
  let finalText: string | null = null;
  const finish = (reason: string, extra: Record<string, unknown> = {}) => {
    cancelCheck();
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
    process.off("SIGHUP", hangup);
    provider.close?.();
    progress?.close();
    extensions?.stop();
    mcp?.stop();
    proxy?.stop();
    const killed = runtime.cleanup();
    const afterSnapshot = snapshotWorkspace(workspace, { reuse: beforeSnapshot });
    const workspaceChanges = diffSnapshots(beforeSnapshot, afterSnapshot);
    const intact = log.verifyNow();
    const status = statusFor(reason);
    const evidence = check && { passed: check.passed, exit_code: check.exit_code, duration_ms: check.duration_ms, timed_out: check.timed_out };
    const result: Record<string, unknown> = {
      run_id: runId, reason, status, check: evidence, turns: extra.turn ?? lastTurn,
      cost_usd: !unknownPrice && knownPrice ? Number(cost.toFixed(6)) : null,
      workspace_diff_sha256: workspaceChanges.manifest_sha256,
      result: finalText, error: extra.error ?? null, log_intact: intact, transcript: transcript.path, log: log.path,
    };
    rj.record("end", "finishing", { reason, status, check: evidence, outcome: result });
    crashPoint("finish.before-run-end");
    logOnce("end", {
      event: "run_end",
      reason, status, check: evidence,
      ...(unaccountedCalls ? { model_calls_unaccounted: unaccountedCalls, cost_is_lower_bound: true } : {}),
      killed_process_groups: killed,
      totals: total,
      api_cost_usd: Number(apiCost.toFixed(6)),
      cache_read_unreported_turns: missingCacheReads,
      cost_usd: !unknownPrice && knownPrice ? Number(cost.toFixed(6)) : null,
      workspace_changes: workspaceChanges,
      elapsed_ms: Math.round(performance.now() - started),
      log_tamper_events: log.tamperCount,
      log_intact: intact,
      ...extra,
    });
    crashPoint("finish.before-seal");
    log.seal();
    crashPoint("finish.after-seal");
    rj.discard();
    if (signRequested) {
      const signed = signRun(log.path, signKey);
      result.attestation = signed.path;
    }
    hooks?.onOutcome?.(result);
    if (log.tamperCount > 0) logErr(`[harness] warning: the execution log was modified ${log.tamperCount} time(s) during the run and restored`);
  };

  const onSignal = (sig: string) => {
    if (stopping) process.exit(130);
    stopping = true;
    chat?.close();
    logErr(`[harness] ${sig}: stopping`);
    if (!finished) finish("interrupted", { signal: sig });
    if (hooks?.exit) hooks.exit(130);
    else process.exit(130);
  };
  const onSuspend = (sig: string) => {
    cancelCheck();
    if (stopping) process.exit(sig === "SIGHUP" ? 129 : 143);
    stopping = true;
    chat?.close();
    progress?.close();
    extensions?.stop();
    mcp?.stop();
    proxy?.stop();
    const killed = runtime.cleanup();
    log.append({ event: "run_suspended", signal: sig, killed_process_groups: killed });
    logErr(`[harness] ${sig}: stopped; the run can continue with: tack recover ${runId}`);
    process.exit(sig === "SIGHUP" ? 129 : 143);
  };
  const interrupt = () => onSignal("SIGINT"), terminate = () => onSuspend("SIGTERM"), hangup = () => onSuspend("SIGHUP");
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);
  process.on("SIGHUP", hangup);

  const stop = (reason: string, message: string): number => {
    emit({ type: "Failed", msg: message });
    chat?.close();
    finish(reason, reason === "context_limit" ? { error: message } : {});
    logErr(`[harness] stopped: ${message}`);
    out(`Run stopped by the runtime: ${message}\nTranscript: ${transcript.path}\nLog: ${log.path}\n`);
    return 2;
  };

  const turnLimit = (answered: boolean): number | TurnLimit => {
    if (!chat || values.json) return stop("max_turns", `turn limit of ${maxTurns} reached`);
    if (!answered) {
      emit({ type: "Done" });
      chat.activity("Stopped before a final reply. Check the last tool results before continuing.");
    }
    finish("max_turns");
    return { workspace, runId, maxTurns };
  };

  let mcpSent = 0;
  if (mcp) mcp.beforeCall = (server, tool, args) => {
    rj.record(`${currentOp ?? "run"}.mcp${++mcpSent}`, "sent", { server, tool, arguments: args }, "full");
    crashPoint("mcp.after-sent");
  };

  const tools = createToolExecutor({
    workspace, allowRead, runtime, changes, rj, log, transcript, recovered, chat, progress,
    plan, maxTurns, maxTimeMs, bashTimeoutMs, maxResultChars, startedAt: started, emit,
    atCostLimit, stop, finish, err: logErr,
    setCheckGroup: (pgid) => { checkGroup = pgid; },
    setCheck: (r) => { check = r; },
    getReviewTurn: () => reviewTurn,
    setReviewTurn: (t) => { reviewTurn = t; },
    isInterrupted: () => interrupted,
    setCurrentOp: (op) => { currentOp = op; },
  });

  const askModel = async (turn: number, op: string, replaying: boolean, messages: Message[]): Promise<ModelResponse> => {
    const answered = replaying ? rj.journal.find(op, "answered") : undefined;
    emit({ type: "Thinking" });
    ctx.markCallStarted();
    if (answered) {
      const saved = answered.response as ModelResponse;
      return saved.rawStopReason === "refusal" ? { ...saved, stopReason: "refusal" } : saved;
    }
    const retry = rj.journal.find(op, "context_retry");
    const learned = rj.records.findLast((r) => r.state === "context_retry" && r.model === model && r.provider === providerName);
    const limit = Math.min(budget.input, Number(learned?.limit ?? budget.input));
    const fit = (cap: number, smaller: boolean) => {
      const view = fitRequest(systemPrompt, messages, runtime.definitions, cap);
      if (view.messages !== messages) {
        const detail = { turn, window: budget.window, input_limit: cap, estimated_before: view.before,
          estimated_after: view.after, omitted_rounds: view.omitted, shortened_results: view.shortened };
        logOnce(smaller ? op + ".retry" : op, { event: "context_window", ...detail });
        chat?.activity(`Fitted context to ~${view.after} tokens. Full transcript retained.`);
      }
      if (chat) {
        const assistant = view.messages.reduce((sum, m) => sum + (m.role === "assistant" ? messageTokens(m) : 0), 0);
        const user = view.messages.reduce((sum, m) => sum + (m.role === "user" ? messageTokens(m) : 0), 0);
        breakdown = "Estimated request: " + (view.after - assistant - user) + " instructions & tools · " + assistant + " assistant · " + user + " user & tool results.\n" +
          view.omitted + " rounds omitted · " + view.shortened + " results shortened · /compact summarize · /clear start fresh";
      }
      return view;
    };
    let view = fit(limit, !!retry);
    const attempt = rj.records.filter((r) => r.op === op && r.state === "requested").length + 1;
    rj.checkpoint(turn, transcript.path, log, attempt, turn === reviewTurn);
    crashPoint("model.before-call");
    const call = () => provider.call(systemPrompt, view.messages, runtime.definitions, effort, {
      onTokens: (tokens_delta) => { crashPoint("model.streaming"); emit({ type: "Streaming", tokens_delta }); },
      onText: (delta) => chat?.replyDelta?.(delta),
      onRestart: () => chat?.replyReset?.(),
    });
    let resp: ModelResponse;
    try { resp = await call(); }
    catch (error) {
      if (retry || !isOverflow(error)) throw error;
      const smaller = Math.floor(view.after * 0.7);
      view = fit(smaller, true);
      rj.record(op, "context_retry", { turn, limit: smaller, model, provider: providerName });
      logOnce(op, { event: "context_retry", turn, input_limit: smaller });
      chat?.replyReset?.();
      resp = await call();
    }
    if (view.messages !== messages) resp = { ...resp, providerOutput: requiredReplay(resp.providerOutput) };
    crashPoint("model.after-call");
    const kept = resp.stopReason === "max_tokens" && resp.toolCalls.length ? resp.toolCalls.slice(0, -1) : resp.toolCalls;
    const keyed = resp.stopReason === "end" && kept.length && resp.providerOutput;
    rj.record(op, "answered", { turn, response: resp, ...(keyed ? { output_key: transcript.outputKey(resp.text, kept) } : {}) });
    crashPoint("model.after-save");
    return resp;
  };

  const providerFailed = (turn: number, e: unknown): number => {
    const msg = e instanceof Error ? e.message : String(e);
    emit({ type: "Failed", msg });
    chat?.close();
    finish("provider_error", { error: msg, turn });
    logErr(`[harness] provider error: ${msg}`);
    out(`Run failed: provider error on turn ${turn}: ${msg.slice(0, 500)}\nTranscript: ${transcript.path}\nLog: ${log.path}\n`);
    return 1;
  };

  const recordAnswer = (turn: number, op: string, resp: ModelResponse): { calls: ToolCall[]; notes: string[] } => {
    lastUsage = resp.usage;
    if (resp.reportedCache?.cached_tokens === null) missingCacheReads++;
    const billing = addUsage(resp.usage);
    logOnce(op, {
      event: "model_turn", ...billing,
      ...(turn === reviewTurn ? { self_review: true } : {}),
      turn,
      stop_reason: resp.rawStopReason,
      usage: resp.usage,
      reported_cache: resp.reportedCache,
      context_tokens: contextTokens(resp.usage),
      text: resp.text,
      tool_calls: resp.toolCalls,
    });
    const notes: string[] = [];
    const calls = [...resp.toolCalls];
    if (resp.stopReason === "refusal") calls.length = 0;
    if (resp.stopReason === "max_tokens" && calls.length) {
      const cut = calls.pop()!;
      notes.push(`your reply hit the output limit (${resp.rawStopReason}); the last tool call (${cut.name}) may be incomplete and was not run`);
      logOnce(op, { event: "tool_call_dropped", id: cut.id, name: cut.name, reason: resp.rawStopReason });
    }
    transcript.appendAssistant(resp.text, calls, resp.stopReason === "end" ? resp.providerOutput : undefined);
    crashPoint("turn.after-assistant");
    return { calls, notes };
  };

  const endOfAnswer = async (turn: number, resp: ModelResponse): Promise<number | null | typeof CLEAR | TurnLimit> => {
    if (interrupted && chat) {
      transcript.appendNotes(["The user interrupted this task. Verify incomplete operations before resuming."]);
      rj.waiting(turn, transcript.path, log, { provider: providerName, model, price: values.price as string | undefined, cacheTtl, effort, contextWindow: budget.window });
    }
    const refused = resp.stopReason === "refusal";
    emit(refused ? { type: "Failed", msg: "Provider refused the request" } : { type: "Done" });
    const reply = resp.text.trim() || (refused ? "Provider refused the request." : "");
    if (chat) {
      chat.reply(reply);
      updateMeter();
    } else {
      progress?.close();
      logErr(`[meter] turn ${turn} | tokens in ${fmtTok(contextTokens(total))} out ${fmtTok(total.outputTokens)} | cost ${knownPrice ? costLabel() : "unknown"} | elapsed ${fmtDur(performance.now() - started)}`);
      finalText = reply;
      out(`${finalText}\n`);
    }
    if (chat) {
      if (turn >= maxTurns) return turnLimit(true);
      if (atCostLimit()) return stop("max_cost", `cost limit of $${maxCost} reached`);
      const summarize = async () => {
        const size = Math.ceil(transcript.bytes() / BYTES_PER_TOKEN);
        const result = await ctx.compact(turn, contextTokens(resp.usage), Math.min(compactAt ?? size, size), true);
        updateMeter();
        if (rj.journal.find(`t${turn}.x`, "answered")) rj.waiting(turn, transcript.path, log, {
          provider: providerName, model, price: values.price as string | undefined, cacheTtl, effort, contextWindow: budget.window,
        });
        return result;
      };
      if (recovered?.turn === turn && recovered.replaySummary) chat.activity(await summarize());
      const queued = !interrupted && !refused ? chatQueue?.take(false) : undefined;
      if (queued) chat.activity("Queued follow-up: " + queued);
      interrupted = false;
      const next = queued ?? await readChatMessage(chat, {
        current: { provider: providerName, model },
        ...controls, effort,
        setEffort: (value) => {
          if (value === effort) return;
          log.append({ event: "effort_change", turn, provider: providerName, model, effort: value ?? "default", by: "user" });
          rj.waiting(turn, transcript.path, log, {
            provider: providerName, model, price: values.price as string | undefined, cacheTtl, effort: value, contextWindow: budget.window,
          });
          values.effort = effort = value;
        },
        select: (next, nextEffort) => {
          const from = { provider: providerName, model };
          const notice = selectModel(values, next, (config) => {
            const candidate = connect(config.providerName, config.model, config.cacheTtl);
            try {
              rj.record(`t${turn}.d`, "reasoning_dropped", { turn: turn + 1 });
              log.append({ event: "model_change", from, ...next, turn, cache_ttl: config.cacheTtl, effort: nextEffort, by: "user" });
              rj.waiting(turn, transcript.path, log, {
                ...next, cacheTtl: config.cacheTtl, effort: nextEffort, contextWindow: budgetFor(next.provider, next.model).window,
              });
            } catch (e) {
              candidate.close?.();
              throw e;
            }
            provider.close?.();
            provider = candidate;
            budget = budgetFor(next.provider, next.model);
            ({ providerName, model, priceOverride, isSub, cacheTtl, knownPrice } = config);
          });
          values.effort = effort = nextEffort;
          ctx.resetCosts(model, cacheTtl, priceOverride);
          transcript.dropStoredReasoning();
          updateMeter();
          return notice;
        },
        compact: async () => {
          if (rj.journal.find(`t${turn}.x`, "answered")) return "Already summarized this turn. Send another message first.";
          if (atCostLimit() || performance.now() - started >= maxTimeMs) return "No budget left to compact.";
          return summarize();
        },
        sandbox: (command) => {
          if (command === "status") return `Sandbox is ${runtime.sandboxOn ? "on" : "off"}.`;
          const on = command === "on";
          if (!runtime.setSandbox(on)) return `Sandbox is already ${command}.`;
          log.append({ event: "sandbox_change", mode: on ? spec.mode : "none", by: "user", turn });
          transcript.appendNotes([sandboxNote(on)]);
          return on ? "Sandbox on again." : "Sandbox off: commands now run with your full file and network access. Type /sandbox on to restore it.";
        },
        extensions: extensions?.commandList,
        extension: (text) => extensionCommand(text, extensions, log, turn),
      });
      if (next === CLEAR) {
        finish(refused ? "refusal" : "completed", { turn, cleared: true });
        return CLEAR;
      }
      if (next !== null) {
        transcript.appendUser(next);
        log.append({ event: "user_message", text: next });
        ctx.markTaskStart();
        return null;
      }
    }
    if (plan && !refused && !check?.passed) throw new Error("Missing a passing check");
    finish(refused ? "refusal" : plan ? "verified" : "completed", { turn });
    finished = true;
    await progress?.landing();
    return refused ? 1 : 0;
  };

  const afterTools = async (turn: number, resp: ModelResponse, results: ToolResult[], notes: string[]) => {
    const meter = ctx.meterLine(turn, resp, results);
    if (!chat && turn === maxTurns - 1) {
      notes.push("One model turn remains. Finish any requested changes now if you have enough evidence. No further tool results will reach you.");
    }
    crashPoint("turn.before-results");
    transcript.appendResults(results, meter, notes);
    crashPoint("turn.after-results");
    for (const r of results) if (r.log_seq !== undefined) ctx.markResultTurn(r.log_seq, turn);
    const contextNow = contextTokens(resp.usage);
    ctx.maybeNudge(turn, contextNow);
    if (!interrupted && compactAt !== undefined && contextNow >= compactAt && turn < maxTurns && !atCostLimit()) {
      const result = await ctx.compact(turn, contextNow, compactAt);
      chat?.activity(result);
    }
    if (chat) updateMeter();
    else progress?.message(`[meter] ${meter}`);
  };

  let firstTurn = Math.max(1, recovered?.turn ?? 1);
  if (recovered?.waiting) {
    const saved = rj.journal.find(`t${firstTurn}.m`, "answered");
    if (!chat || !saved) throw new Error("Missing chat answer for recovery");
    lastUsage = (saved.response as ModelResponse).usage;
    interrupted = rj.records.some((r) => r.state === "interrupted" && r.turn === firstTurn);
    const response = saved.response as ModelResponse;
    const code = await endOfAnswer(firstTurn, interrupted ? { ...response, text: "Recovered after interruption. Review unfinished operations before continuing." } : response);
    if (code !== null) return code;
    firstTurn++;
  }
  for (let turn = firstTurn; turn <= maxTurns; turn++) {
    lastTurn = turn;
    if (performance.now() - started >= maxTimeMs) return stop("max_time", `time limit of ${fmtDur(maxTimeMs)} reached`);
    const replaying = !!recovered && turn === recovered.turn;
    const op = `t${turn}.m`;
    if (atCostLimit() && !(replaying && rj.journal.find(op, "answered"))) {
      return stop("max_cost", `cost limit of $${maxCost} reached ($${apiCost.toFixed(4)})`);
    }
    if (chat && !replaying && turn > 1 && !interrupted) {
      const steer = chatQueue?.take(true);
      if (steer) {
        transcript.appendUser(steer);
        log.append({ event: "user_message", text: steer, steer: true });
        chat.activity("Steering: " + steer);
      }
    }
    const messages = ctx.loadContext(turn, replaying);
    let resp: ModelResponse;
    try { resp = await askModel(turn, op, replaying, messages); }
    catch (e) {
      if (e instanceof ContextLimit) return stop("context_limit", e.message);
      if (isOverflow(e)) return stop("context_limit", "The provider rejected the reduced request. Set a smaller --context-window or shorten the input.");
      return providerFailed(turn, e);
    }
    const { calls, notes } = recordAnswer(turn, op, resp);
    if (chat && interrupted && !calls.length) {
      chat.replyReset?.();
      const code = await endOfAnswer(turn, { ...resp, text: "Interrupted by you. Completed edits are retained. Verification incomplete." });
      if (code === null) continue;
      return code;
    }
    if (resp.stopReason === "refusal" || (calls.length === 0 && resp.stopReason === "end" && resp.toolCalls.length === 0)) {
      if (plan && resp.stopReason !== "refusal") {
        const verdict = await tools.verify(turn, selfReview && reviewTurn === undefined ? "review" : "final");
        if (verdict === "retry") continue;
        if (verdict !== "pass") return verdict;
      }
      const code = await endOfAnswer(turn, resp);
      if (code === null) continue;
      return code;
    }
    if (calls.length === 0 && resp.toolCalls.length === 0) {
      notes.push(`your reply stopped early (${resp.rawStopReason}) without a tool call; nothing was run and the run continues`);
    }
    const results = await tools.runTools(turn, calls, resp);
    await afterTools(turn, resp, results, notes);
    if (chat && interrupted) {
      const code = await endOfAnswer(turn, { ...resp, text: "Interrupted by you. Check unfinished command effects before continuing. Completed edits are retained." });
      if (code === null) continue;
      return code;
    }
    if (atCostLimit()) return stop("max_cost", `cost limit of $${maxCost} reached ($${apiCost.toFixed(4)})`);
    if (plan && values["check-after-edit"] && turn < maxTurns && results.some((r, index) => {
      if (r.name !== "edit" || r.is_error) return false;
      const edit = rj.journal.find(`t${turn}.c${index}`, "intended")?.edit as ReturnType<ToolRuntime["editPlan"]> | undefined;
      return !!edit && edit.before !== edit.after;
    })) {
      const verdict = await tools.verify(turn, "edit");
      if (typeof verdict === "number") return verdict;
    }
  }
  return turnLimit(false);
}
