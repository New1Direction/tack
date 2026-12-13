import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chatDirectory, defaultChatWorkspace, prepareChatWorkspace } from "../src/chat-workspace.ts";
import { cutQueuePath, queuedCuts, setQueue } from "../src/cut.ts";
import { McpBroker } from "../src/mcp.ts";
import { ExecutionLog } from "../src/log.ts";
import { readGrants } from "../src/read-policy.ts";
import { recoveryValues } from "../src/recover.ts";
import { checkPath, detectSandboxKind, probeSandbox, wrapCommand, type SandboxSpec } from "../src/sandbox.ts";
import { ToolRuntime } from "../src/tools.ts";
import { Transcript } from "../src/transcript.ts";
import { tmpWorkspace, writePng } from "./helpers.ts";
import { hasSandbox } from "./host.ts";

function fixture() {
  const root = realpathSync(tmpWorkspace());
  const ws = join(root, "project"), other = join(root, "project-other"), shared = join(root, "shared files");
  for (const dir of [ws, other, shared]) mkdirSync(dir);
  writeFileSync(join(ws, "data"), "inside");
  writeFileSync(join(shared, "data"), "granted");
  writeFileSync(join(other, "data"), "unrelated-marker");
  symlinkSync(other, join(ws, "link"));
  symlinkSync(other, join(shared, "link"));
  const log = new ExecutionLog(join(ws, ".harness", "runs", "synthetic", "log"));
  const spec: SandboxSpec = { mode: "workspace", kind: detectSandboxKind(), workspace: ws, logDir: log.dir,
    network: false, allowRead: readGrants(ws, ["../shared files"]) };
  return { ws, other, shared, spec, log };
}

test("starting at home grants only scratch, even with a link to a sibling project", () => {
  const previous = process.env.HOME, home = realpathSync(tmpWorkspace());
  try {
    process.env.HOME = home;
    const project = join(home, "My Project");
    mkdirSync(project);
    const ws = defaultChatWorkspace(home);
    expect(ws).toBe(join(home, ".tack", "scratch"));
    expect(chatDirectory(ws, '"My Project"')).toBe(project);
    expect(chatDirectory(project, "~")).toBe(ws);
    expect(() => chatDirectory(project, "/")).toThrow("Choose a project directory");
    prepareChatWorkspace(ws);
    symlinkSync(project, join(ws, "link"));
    const spec: SandboxSpec = { mode: "workspace", kind: detectSandboxKind(), workspace: ws,
      logDir: join(ws, ".harness", "runs", "synthetic", "log"), network: false };
    expect(checkPath(spec, join(ws, "new"), true)).toBe(join(ws, "new"));
    for (const path of [home, join(home, "AGENTS.md"), project, join(ws, "link", "data")]) {
      expect(() => checkPath(spec, path)).toThrow("Permission denied");
      expect(() => checkPath(spec, path, true)).toThrow("Permission denied");
    }
  } finally {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
  }
});

test("the read boundary is canonical, not a string prefix, and grants never widen writes", () => {
  const { ws, shared, other, spec } = fixture();
  expect(checkPath(spec, join(ws, "data"))).toBe(join(ws, "data"));
  expect(checkPath(spec, join(shared, "data"))).toBe(join(shared, "data"));
  expect(() => checkPath({ ...spec, allowRead: [] }, shared)).toThrow("Permission denied");
  expect(() => checkPath(spec, join(shared, "new"), true)).toThrow("outside the workspace");
  for (const path of [other, join(other, "data"), join(ws, "link/data"), join(shared, "link/data")]) {
    expect(() => checkPath(spec, path)).toThrow("Permission denied");
  }
  expect(() => readGrants(ws, ["/"])).toThrow("--allow-read");
  for (const path of [ws, "..", join(shared, "data"), join(ws, "missing"), ""]) {
    expect(() => readGrants(ws, [path])).toThrow("--allow-read");
  }
  renameSync(shared, shared + "-old");
  symlinkSync(other, shared);
  expect(() => wrapCommand({ ...spec, kind: "bwrap" }, ["true"])).toThrow("Read grant changed");
});

test("known credentials and agent sessions cannot be granted, even by alias or enclosing directory", () => {
  const { ws, spec } = fixture();
  const home = realpathSync(tmpWorkspace()), custom = realpathSync(tmpWorkspace());
  const saved = { HOME: process.env.HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, CODEX_HOME: process.env.CODEX_HOME };
  try {
    process.env.HOME = home;
    process.env.CLAUDE_CONFIG_DIR = join(custom, "claude");
    process.env.CODEX_HOME = join(custom, "codex");
    for (const path of [join(home, ".ssh"), join(home, ".aws"), join(home, ".claude/projects/example"),
      join(home, ".codex/sessions"), join(custom, "claude/projects/example"), join(custom, "codex/sessions")]) {
      mkdirSync(path, { recursive: true });
      writeFileSync(join(path, "data"), "synthetic");
      expect(() => readGrants(ws, [path])).toThrow("--allow-read");
      expect(() => checkPath({ ...spec, mode: "none" }, join(path, "data"))).toThrow("credential");
    }
    symlinkSync(join(home, ".codex"), join(ws, "alias"));
    for (const path of [home, custom, join(ws, "alias")]) expect(() => readGrants(ws, [path])).toThrow("--allow-read");
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});

test("both backends start closed, include only the runtime and grants, and retain network isolation", () => {
  const { ws, shared, other, spec } = fixture();
  const socket = join(other, "proxy.sock");
  writeFileSync(socket, "synthetic socket path");
  const proxy = { port: 8080, socket, bridge: ["bridge"], hosts: ["example.invalid"] };
  const linux = wrapCommand({ ...spec, kind: "bwrap", proxy }, ["true"]);
  const mounts = linux.flatMap((flag, i) => flag === "--ro-bind" ? [linux[i + 1]] : []);
  for (const path of ["/", "/tmp", "/home", "/Users", "/etc", "/var"]) expect(mounts).not.toContain(path);
  expect(mounts).toContain(socket);
  expect(mounts).not.toContain(other);
  expect(mounts).toContain(shared);
  expect(mounts).toContain(realpathSync(process.execPath));
  expect(linux).toContain("--unshare-net");
  const profile = wrapCommand({ ...spec, kind: "sandbox-exec" }, ["true"])[2]!;
  expect(profile).toContain("(deny file-read* process-exec)");
  expect(profile).toContain("(deny network*)");
  for (const dir of [ws, shared]) expect(profile).toContain(`(allow file-read* process-exec (subpath "${dir}"))`);
  expect(profile).not.toContain(other);
  expect(probeSandbox({ ...spec, kind: null })).toContain("unavailable");
  expect(() => wrapCommand({ ...spec, kind: null }, ["true"])).toThrow("unavailable");
});

test("Linux never mounts a runtime tree from inside a protected directory", () => {
  const { spec } = fixture();
  const saved = process.env.CODEX_HOME;
  try {
    // Simulate a source installation inside a protected directory, using this checkout.
    process.env.CODEX_HOME = join(import.meta.dir, "..");
    expect(() => wrapCommand({ ...spec, kind: "bwrap" }, ["true"])).toThrow("protected");
  } finally {
    if (saved === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = saved;
  }
});

test("the host does not follow links in the sandbox request inbox", async () => {
  const { spec, log, other } = fixture();
  const broker = new McpBroker({}, spec, log);
  broker.start();
  try {
    const queue = cutQueuePath(log.dir);
    const outside = join(other, "request");
    writeFileSync(outside, JSON.stringify({ op: "servers" }));
    symlinkSync(outside, join(log.dir, "..", "requests", "mcp", "fixture.req.json"));
    await broker.poll();
    expect(log.lastSeq).toBe(0);
    symlinkSync(outside, queue);
    const transcript = new Transcript(join(log.dir, "..", "transcript.md"), "task", spec.workspace, spec);
    expect(() => queuedCuts(queue, transcript.path)).toThrow();
    setQueue(queue, ["r1"]);
    expect(readFileSync(outside, "utf8")).toBe(JSON.stringify({ op: "servers" }));
  } finally { broker.stop(); }
});

test("recovery never restores a read grant implicitly", () => {
  const previous = { "allow-read": ["old"] };
  expect(recoveryValues(previous, {})).toEqual({ values: {}, dropped: ["allow-read"] });
  expect(recoveryValues(previous, { "allow-read": ["new"] }).values["allow-read"]).toEqual(["new"]);
});

test.skipIf(!hasSandbox)("native shell, file tools and hydrated images share the same strict read boundary", async () => {
  const { ws, shared, other, spec, log } = fixture();
  expect(probeSandbox(spec)).toBeNull();
  const rt = new ToolRuntime({ workspace: ws, sandbox: spec, log, bashTimeoutMs: 10_000, maxCaptureBytes: 16384, maxResultChars: 4096 });
  const call = (name: string, args: Record<string, unknown>) => rt.execute({ id: "probe", name, arguments: args });
  try {
    const command = `cat data; echo; cat "${shared}/data"; echo; cat "${other}/data" link/data "${shared}/link/data" 2>/dev/null; ` +
      `ls "${other}" >/dev/null 2>&1 && echo listed; echo changed > "${shared}/data"`;
    const r = await call("bash", { command });
    expect(r.content).toContain("inside\ngranted");
    expect(r.content).not.toContain("unrelated-marker");
    expect(r.content).not.toContain("listed");
    expect((await call("bash", { command: "pwd", cwd: other })).is_error).toBe(true);
    expect((await call("read", { path: join(shared, "data") })).content).toContain("1| granted");
    expect((await call("search", { path: shared, pattern: "granted" })).content).toContain("data:1:granted");
    for (const path of [join(other, "data"), "link/data"]) expect((await call("read", { path })).is_error).toBe(true);
    expect((await call("search", { path: other, pattern: "unrelated" })).is_error).toBe(true);
    expect((await call("edit", { path: join(shared, "data"), new_text: "changed" })).is_error).toBe(true);
    expect(readFileSync(join(shared, "data"), "utf8")).toBe("granted");
    const ok = writePng(shared), hidden = writePng(other);
    const t = new Transcript(join(ws, "fixture.md"), "task", ws, spec);
    t.appendUser(`<image path="${ok}" /><image path="${hidden}" /><image path="link/dot.png" />`);
    expect(t.load().messages.flatMap(m => m.content).filter(p => p.type === "image").map(p => p.path)).toEqual([ok]);
  } finally { rt.cleanup(); }
}, 30_000);
