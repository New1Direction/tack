import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CLEAR, modelChoices, readChatMessage, type ChatCommand } from "../src/chat-commands.ts";
import { ExecutionLog } from "../src/log.ts";
import { listRuns, runIds } from "../src/session.ts";
import { CLI, readLog, tmpWorkspace } from "./helpers.ts";
import { fixtureSandbox, hasSandbox } from "./host.ts";

const current = { provider: "chatgpt-sub", model: "gpt-6.2-sol" };

test("slash syntax is local, including typos, invalid arguments and extensions", async () => {
  const input = ["/help", "/modle", "/sandbox oof", "/clear no", "/compact", "/echo test", "//path/to/file"];
  const shown: string[] = [];
  let menu: ChatCommand[] = [];
  const message = await readChatMessage({
    read: async () => input.shift() ?? null, commands: cs => { menu = cs; }, activity: s => shown.push(s),
  }, {
    current, select: () => "unexpected", sandbox: () => "unexpected",
    extensions: [{ name: "echo", description: "Repeat words", extension: "example" }],
    extension: async text => text === "/echo test" ? "Echoed locally" : null,
  });
  expect(menu.map(c => c.name)).toEqual(["model", "provider", "login", "cd", "effort", "help", "clear", "compact", "sandbox",
    "plan", "diff", "undo", "redo", "context", "cost", "resume", "rename", "copy", "theme", "notify", "exit", "echo"]);
  expect(shown[0]).toContain("/echo  Repeat words (example)");
  expect(shown[0]).toContain("Shift+Enter");
  expect(shown[1]).toContain("Unknown command /modle");
  expect(shown[2]).toContain("Use /sandbox");
  expect(shown[3]).toContain("without arguments");
  expect(shown[4]).toContain("Nothing to compact");
  expect(shown[5]).toBe("Echoed locally");
  expect(message).toBe("/path/to/file");
});

test("direct model selection supports provider defaults and slash IDs, and cancelled picks do nothing", async () => {
  const input = ["/model", "/model openrouter org/model", "/model org/other", "/model chatgpt-sub", "/clear"];
  const selected: string[] = [];
  expect(modelChoices(current).slice(0, 3).map(c => c.provider)).toEqual(Array(3).fill("chatgpt-sub"));
  const result = await readChatMessage({
    read: async () => input.shift() ?? null, chooseModel: async () => null, activity: () => {},
  }, { current, select: c => { selected.push(c.provider + " " + c.model); return ""; }, sandbox: () => "" });
  expect(result).toBe(CLEAR);
  expect(selected).toEqual(["openrouter org/model", "openrouter org/other", "chatgpt-sub gpt-6.2-sol"]);
});

/** Run the real terminal and provider adapters with process-local, offline scripted responses. */
function fixture(fromHome = false) {
  const home = realpathSync(tmpWorkspace()), ws = fromHome ? home : tmpWorkspace();
  const config = join(home, "config"), preload = join(home, "offline.mjs");
  const requests = join(home, "requests.jsonl");
  mkdirSync(config);
  writeFileSync(join(config, "chatgpt.json"), JSON.stringify({ access_token: "fixture", expires_at: Date.now() + 3_600_000 }));
  writeFileSync(preload, `
    import { appendFileSync } from "node:fs";
    const replies = JSON.parse(process.env.REPLIES);
    globalThis.fetch = async (url, init) => {
      if (url === "https://api.openai.com/v1/models") {
        if (init.headers.authorization !== "Bearer fixture" || init.redirect !== "error") throw Error("wrong account");
        return Response.json({ models: [
          {slug: "gpt-6.2-sol", visibility: "list"},
          {slug: "hidden", visibility: "hide"},
          {slug: "gpt-6.3-astra", visibility: "list", display_name: "Live Astra"},
          {slug: "test-dynamic", visibility: "list", supported_reasoning_levels: [{effort:"low"}, {effort:"max"}]},
        ] });
      }
      const body = JSON.parse(init.body), text = replies.shift();
      appendFileSync(process.env.REQUESTS, JSON.stringify({model: body.model, effort: body.reasoning?.effort ?? body.output_config?.effort, content: body.messages ?? body.input}) + "\\n");
      if (!text) throw Error("unexpected request");
      const usage = {input_tokens: 1000};
      if (text.read) {
        const content = [{type: "tool_use", name: "read", id: "inspect", input: {path: text.read}}];
        return Response.json({content, usage, stop_reason: "tool_use"});
      }
      const content = [{type: "text", text}];
      if (body.messages) return Response.json({content, usage, stop_reason: "end_turn"});
      const output = [{type: "message", content: [{type: "output_text", text}]}];
      const event = {type: "response.completed", response: {status: "completed", usage, output}};
      return new Response("data: " + JSON.stringify(event) + "\\n\\n", {headers: {"content-type": "text/event-stream"}});
    };
  `);
  async function terminal(steps: [string, string][], replies: (string | { read: string })[], flags: string[] = [], crash = "", exit = 0) {
    const file = join(home, "steps.json");
    writeFileSync(file, JSON.stringify(steps));
    const recover = flags[0] === "recover";
    const args = recover ? ["recover", "last", ...(hasSandbox ? [] : ["--recover-unsandboxed"])]
      : ["--no-shell", "--no-extensions", "--no-mcp", "--no-skills", ...flags];
    const proc = Bun.spawn(["python3", "-I", join(import.meta.dir, "fixtures/pty_drive.py"), file, "--",
      process.execPath, "--preload", preload, CLI, ...args, ...fixtureSandbox], {
      cwd: ws, env: { HOME: home, PATH: process.env.PATH, TACK_CONFIG_DIR: config, TACK_ANIM: "off",
        ANTHROPIC_API_KEY: "fixture", ANTHROPIC_BASE_URL: "https://example.invalid", OPENAI_BASE_URL: "https://example.invalid",
        REPLIES: JSON.stringify(replies), REQUESTS: requests, TACK_CRASH_AT: crash },
      stderr: "pipe", stdout: "pipe",
    });
    const result = await new Response(proc.stdout).text();
    if (await proc.exited) throw new Error(await new Response(proc.stderr).text());
    const screen = JSON.parse(result);
    if (crash ? screen.signal !== 9 : screen.exit !== exit) throw new Error(screen.output.slice(-1600));
    return screen.output as string;
  }
  function log(index = 0, project = ws) {
    const path = join(project, ".harness", "runs", runIds(project)[index]!, "log", "execution.log.jsonl");
    expect(ExecutionLog.verifyFile(path, { store: join(config, "receipts") }).ok).toBe(true);
    return readLog(path);
  }
  return { ws, config, terminal, log, requests: () => readFileSync(requests, "utf8").trim().split("\n").map(s => JSON.parse(s)) };
}

test("a turn limit keeps the final answer visible and only a new message continues the saved chat", async () => {
  const f = fixture();
  const flags = ["--provider", "chatgpt-sub", "--max-turns", "1"];
  const screen = await f.terminal([
    ["Enter send", "First task\r"], ["Turn limit reached", "Follow up\r"],
    ["Second answer", "/exit\r"],
  ], ["First answer", "Second answer"], flags);
  expect(screen).toContain("First answer");
  expect(screen).not.toContain("Request failed");
  expect(f.requests()).toHaveLength(2);
  expect(JSON.stringify(f.requests()[1].content)).toContain("First answer");
  const ids = runIds(f.ws);
  expect(ids).toHaveLength(2);
  expect(f.log(1)[0]).toMatchObject({ parent: { run_id: ids[0] }, message: "Follow up" });
  for (const i of [0, 1]) {
    expect(f.log(i).at(-1)).toMatchObject({ reason: "max_turns", status: "budget_exhausted" });
  }
  const reopened = await f.terminal([["Second answer", "/exit\r"]], [], ["--resume", "last"]);
  expect(reopened).toContain("Second answer");
  expect(f.requests()).toHaveLength(2);
  expect(runIds(f.ws)).toEqual(ids);
}, 45_000);

test("the last turn can finish a tool and wait for /clear without another model call", async () => {
  const f = fixture();
  writeFileSync(join(f.ws, "note"), "old workspace text");
  const screen = await f.terminal([
    ["Enter send", "Read note\r"], ["Turn limit reached", "/clear\r"],
    ["New chat", "Fresh start\r"], ["New answer", "/exit\r"],
  ], [{ read: "note" }, "New answer"], ["--provider", "claude-api", "--max-turns", "1"]);
  expect(screen).toContain("Stopped before a final reply");
  expect(f.log().filter(e => e.event === "tool_exec")).toHaveLength(1);
  expect(f.log().at(-1)?.reason).toBe("max_turns");
  expect(f.log(1)[0]?.parent).toBeUndefined();
  expect(f.requests()).toHaveLength(2);
  expect(JSON.stringify(f.requests()[1])).not.toContain("old workspace text");
}, 45_000);

test("home chat uses scratch, resumes there and changes projects without carrying context", async () => {
  const f = fixture(true), scratch = join(f.ws, ".tack", "scratch"), project = join(f.ws, "My Project");
  const shared = join(f.ws, "shared");
  mkdirSync(shared);
  mkdirSync(project);
  writeFileSync(join(f.ws, "AGENTS.md"), "private home instructions");
  const screen = await f.terminal([
    ["Choose a provider", "chatgpt\r"], ["Enter send", "Scratch question\r"],
    ["Scratch answer", "/cd missing\r"], ["Folder not found", "/cd ~/My Project\r"],
    ["New chat in ~/My Project", "Project question\r"], ["Project answer", "/cd ~\r"],
    ["New chat in ~/.tack/scratch.", "/exit\r"],
  ], ["Scratch answer", "Project answer"], ["--allow-read", shared]);
  expect(screen).toContain("~/.tack/scratch");
  expect(existsSync(join(f.ws, ".harness"))).toBe(false);
  expect(f.log(0, scratch)[0]).toMatchObject({ workspace: scratch, task: "Scratch question",
    project_instructions: [], sandbox: { allowed_read: [shared] } });
  expect(f.log(0, scratch).at(-1)).toMatchObject({ cleared: true });
  expect(f.log(0, project)[0]).toMatchObject({ workspace: project, task: "Project question",
    project_instructions: [], sandbox: { allowed_read: [] } });
  expect(f.requests()).toHaveLength(2);
  expect(JSON.stringify(f.requests()[1])).not.toMatch(/Scratch question|Scratch answer|\/cd/);
  await f.terminal([["Enter send", "Continue\r"], ["Resumed", "/exit\r"]], ["Resumed"], ["--resume", "last"]);
  expect(JSON.stringify(f.requests()[2])).toContain("Scratch answer");
  expect(f.requests()[2].model).toBe("gpt-6.2-sol");
  expect(JSON.stringify(f.requests()[2])).not.toContain("Project answer");
  expect(runIds(scratch)).toHaveLength(2);
}, 90_000);

test("home chat can select a project before the first turn without creating scratch", async () => {
  const f = fixture(true), project = join(f.ws, "project");
  mkdirSync(project);
  const setup = await f.terminal([
    ["Choose a provider", "\x1b"], ["Use /provider", "/cd project\r"],
    ["New chat in ~/project", "/exit\r"],
  ], []);
  expect(setup.split("New chat in ~/project")[1]).not.toContain("Choose a provider · type to filter");
  const screen = await f.terminal([
    ["Enter send", "/cd ~/.ssh\r"], ["protected configuration", "/cd project\r"],
    ["New chat in ~/project", "Work here\r"], ["In project", "/exit\r"],
  ], ["In project"], ["--provider", "claude-api"]);
  expect(screen).toContain("/cd <project>");
  expect(existsSync(join(f.ws, ".tack"))).toBe(false);
  expect(f.log(0, project)[0]).toMatchObject({ workspace: project, task: "Work here" });
}, 90_000);

test("only implicit home chats redirect, and symlinks cannot silently choose a workspace", () => {
  const home = realpathSync(tmpWorkspace()), other = tmpWorkspace();
  const run = (...args: string[]) => Bun.spawnSync([process.execPath, CLI, ...args], {
    cwd: home, env: { HOME: home, PATH: process.env.PATH, TACK_CONFIG_DIR: join(home, "config") },
    stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  expect(run("task").stderr.toString()).toContain("Choose a project directory");
  expect(run("-w", home, "task").stderr.toString()).toContain("Choose a project directory");
  expect(run("runs", "--plain").exitCode).toBe(0);
  expect(run("recover").exitCode).toBe(0);
  expect(existsSync(join(home, ".tack"))).toBe(false);
  symlinkSync(other, join(home, ".tack"));
  expect(run("runs").stderr.toString()).toContain("without symlinks");
  unlinkSync(join(home, ".tack"));
  mkdirSync(join(home, ".tack"));
  symlinkSync(other, join(home, ".tack", "scratch"));
  expect(run("recover").stderr.toString()).toContain("without symlinks");
  expect(existsSync(join(other, ".harness"))).toBe(false);
});

test("first launch picks a plan, remembers the model and reopens setup after sign-out", async () => {
  const f = fixture();
  const screen = await f.terminal([
    ["Choose a provider", "\r"], ["Switched to chatgpt-sub", "/model gpt-6.3-astra\r"], ["gpt-6.3-astra ▾", "/exit\r"],
  ], []);
  expect(screen).toContain("Signed in");
  expect(runIds(f.ws)).toEqual([]);
  const prefs = join(f.config, "chat-default.json");
  expect(JSON.parse(readFileSync(prefs, "utf8"))).toEqual({ provider: "chatgpt-sub", model: "gpt-6.3-astra" });
  const again = await f.terminal([["Enter send", "Hello\r"], ["Good day", "/exit\r"]], ["Good day"]);
  expect(again).not.toContain("Choose a provider · type to filter");
  expect(f.requests()[0].model).toBe("gpt-6.3-astra");
  await f.terminal([["claude-sonnet-5-5", "/exit\r"]], [], ["--provider", "claude-api"]);
  expect(JSON.parse(readFileSync(prefs, "utf8")).provider).toBe("chatgpt-sub");
  unlinkSync(join(f.config, "chatgpt.json"));
  await f.terminal([["Sign in with browser", "\x1b"], ["Use /provider", "/exit\r"]], []);
}, 90_000);

test("in-chat API setup keeps keys out of the terminal, history, requests, preferences and run log", async () => {
  const f = fixture();
  const sample = "private-fixture-value";
  const screen = await f.terminal([
    ["Choose a provider", "claude\r"], ["Switched to claude-api", "Initial question\r"],
    ["Initial response", "/login openai\r"], ["Input hidden", sample + "\r"],
    ["Switched to openai-api", "\x1b[A"], ["API key saved", "\x15Follow up\r"], ["Final response", "/exit\r"],
  ], ["Initial response", "Final response"]);
  const key = join(f.config, "secrets", "OPENAI_API_KEY");
  expect(readFileSync(key, "utf8")).toBe(sample);
  expect(statSync(key).mode & 0o777).toBe(0o600);
  expect(screen).not.toContain(sample);
  expect(JSON.stringify(f.log())).not.toContain(sample);
  expect(JSON.stringify(f.requests())).not.toContain(sample);
  expect(f.requests().map(c => c.model)).toEqual(["claude-sonnet-5-5", "gpt-6.2-sol"]);
  expect(readFileSync(join(f.config, "chat-default.json"), "utf8")).not.toContain(sample);
}, 90_000);

test("cancelling provider setup keeps a draft local until the user sends it", async () => {
  const f = fixture();
  const screen = await f.terminal([
    ["Choose a provider", "openai-api\r"], ["Input hidden", "discard\x1b"],
    ["Use /provider", "My draft\r"], ["Your draft is saved", "claude\r"],
    ["Switched to claude-api", "\r"], ["Draft received", "/provider\r"],
    ["active · Key from environment", "chatgpt\r"], ["Switched to chatgpt-sub", "/exit\r"],
  ], ["Draft received"]);
  expect(screen).not.toContain("discard");
  expect(existsSync(join(f.config, "secrets", "OPENAI_API_KEY"))).toBe(false);
  expect(f.log()[0]?.task).toBe("My draft");
  expect(f.requests()).toHaveLength(1);
}, 90_000);

test("keyboard picker, subscription to API switch, manual compaction and a fresh sealed run", async () => {
  const f = fixture();
  const screen = await f.terminal([
    ["Enter send", "/"], ["Commands", "mdl\t\r"], ["Choose a model", "\x1b[B\r"],
    ["Switched to chatgpt-sub", "/typo\r"], ["Unknown command", "Initial task\r"],
    ["First reply", "/model openai-api\r"], ["OPENAI_API_KEY", "/model claude-api\r"],
    ["Switched to claude-api", "Second task\r"], ["Second reply", "/compact\r"],
    ["Compacted older", "/compact\r"], ["Already summarized", "Third task\r"],
    ["Third reply", "/clear\r"], ["New chat", "Fresh task\r"], ["Fresh reply", "/exit\r"],
  ], ["First reply", "Second reply", "Summary here", "Third reply", "Fresh reply"], ["--provider", "chatgpt-sub"]);
  expect(screen).toContain("Live Astra");
  const calls = f.requests();
  expect(calls.map(c => c.model)).toEqual(["gpt-6.3-astra", ...Array(4).fill("claude-sonnet-5-5")]);
  expect(JSON.stringify(calls)).not.toContain("/typo");
  expect(JSON.stringify(calls[1])).toContain("First reply");
  expect(JSON.stringify(calls[2])).not.toContain("Second reply");
  expect(JSON.stringify(calls[3])).toContain("Summary here");
  expect(JSON.stringify(calls[3])).toContain("Second reply");
  expect(JSON.stringify(calls[3])).not.toContain("First reply");
  expect(JSON.stringify(calls[4])).not.toMatch(/Initial task|Summary here|Third reply/);
  const first = f.log();
  expect(first.filter(e => e.event === "model_change")).toHaveLength(1);
  expect(first.at(-1)).toMatchObject({ cleared: true, api_cost_usd: 0.006, cost_usd: 0.014 });
  expect(f.log(1)[0]).toMatchObject({ task: "Fresh task", model: "claude-sonnet-5-5" });
  expect(listRuns(f.ws)[0]?.provider).toBe("claude-api");
}, 160_000);

test("recovery reuses a manual summary and the new model, including the earlier model's cost", async () => {
  const f = fixture();
  await f.terminal([
    ["Enter send", "Task A\r"], ["Answer A", "Task B\r"], ["Answer B", "/model claude-opus-5-5\r"],
    ["Switched to", "/compact\r"],
  ], ["Answer A", "Answer B", "Saved summary"], ["--provider", "claude-api"], "compaction.after-replace");
  await f.terminal([["Compacted older", "Continue\r"], ["Done now", "/exit\r"]], ["Done now"], ["recover"]);
  const calls = f.requests();
  expect(calls).toHaveLength(4);
  expect(calls[3].model).toBe("claude-opus-5-5");
  expect(JSON.stringify(calls[3])).toContain("Saved summary");
  const log = f.log();
  expect(log.filter(e => e.event === "compaction_call")).toHaveLength(1);
  expect(log.at(-1)).toMatchObject({ reason: "completed", cost_usd: 0.012, turn: 3 });
}, 160_000);

test("a completed manual summary still counts against the API limit after recovery", async () => {
  const f = fixture();
  await f.terminal([
    ["Enter send", "Task one\r"], ["Reply one", "/compact\r"], ["Nothing to compact", "Task two\r"],
    ["Reply two", "/compact\r"],
  ], ["Reply one", "Reply two", "One summary"], ["--provider", "claude-api", "--max-cost", "0.005"], "chat.after-save");
  const screen = await f.terminal([], [], ["recover"], "", 2);
  expect(screen).toContain("cost limit");
  expect(f.requests()).toHaveLength(3);
  expect(f.log().at(-1)).toMatchObject({ reason: "max_cost", cost_usd: 0.006 });
}, 160_000);

test("the model picker can be cancelled and a custom endpoint cannot be reused across providers", async () => {
  const f = fixture();
  await f.terminal([
    ["Enter send", "/model\r"], ["Choose a model", "haiku"], ["claude-haiku", "\x1b"],
    ["Enter send", "/model chatgpt-sub\r"], ["without --base-url", "Start a task\r"],
    ["Original model", "/exit\r"],
  ], ["Original model"], ["--base-url", "https://example.invalid"]);
  expect(f.requests().map(c => c.model)).toEqual(["claude-sonnet-5-5"]);
}, 160_000);

// One-based SGR coordinates in the 80×24 PTY. A click always includes a press and release.
const click = (x: number, y: number) => `\x1b[<0;${x};${y}M\x1b[<0;${x};${y}m`;

test("click to edit, switch models and set effort without submitting or losing a draft", async () => {
  const f = fixture();
  await f.terminal([
    ["Enter send", "hell world" + click(6, 22) + "o" + click(4, 24)],
    ["Choose a model", click(12, 13)], ["Switched to", click(35, 24)],
    ["Reasoning effort", click(8, 20)], ["set to max", "\r"], ["Draft received", "/exit\r"],
  ], ["Draft received"], ["--provider", "chatgpt-sub"]);
  expect(f.requests()).toHaveLength(1);
  expect(f.requests()[0]).toMatchObject({ model: "gpt-6.3-astra", effort: "max" });
  expect(f.log()[0]?.task).toBe("hello world");
}, 160_000);

test("account efforts override local suggestions, incompatible levels reset, and recovery retains effort", async () => {
  const f = fixture();
  await f.terminal([
    ["Enter send", "Begin\r"], ["Reply one", "/effort medium\r"], ["set to medium", "/model test-dynamic\r"],
    ["Effort reset", "/reasoning high\r"], ["must be default, low, max", "Continue\r"],
    ["Reply two", "/effort max\r"],
  ], ["Reply one", "Reply two"], ["--provider", "chatgpt-sub"], "chat.after-save:3");
  await f.terminal([["Reply two", "Finish\r"], ["Last answer", "/exit\r"]], ["Last answer"], ["recover"]);
  const calls = f.requests();
  expect(calls).toHaveLength(3);
  expect(calls[1].model).toBe("test-dynamic");
  expect(calls[1].effort).toBeUndefined();
  expect(calls[2]).toMatchObject({ model: "test-dynamic", effort: "max" });
  expect(f.log().filter(e => e.event === "effort_change").map(e => e.effort)).toEqual(["medium", "max"]);
}, 160_000);
