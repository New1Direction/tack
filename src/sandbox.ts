import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readdirSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { canonical, credentialPaths, hiddenPaths, homePaths, privateDirs, within } from "./paths.ts";
import { readable, readPolicy } from "./read-policy.ts";

export type SandboxMode = "none" | "log" | "workspace";
export type SandboxKind = "bwrap" | "sandbox-exec" | null;

export interface SandboxSpec {
  mode: SandboxMode;
  kind: SandboxKind;
  workspace: string;
  /** Canonical read-only directories explicitly granted by the caller. */
  allowRead?: readonly string[];
  /** Canonical workspace subpaths hidden from reads and writes. */
  denyRead?: readonly string[];
  logDir: string;
  /** Full network. With `proxy`, this is false and only the proxy's allowed hosts are reachable. */
  network: boolean;
  proxy?: SandboxProxy;
}

/** The network allow-list's proxy, as the sandbox reaches it (see net-proxy.ts). */
export interface SandboxProxy {
  port: number;
  /** Linux: the proxy's socket file, relayed inside the sandbox by `bridge`. */
  socket?: string;
  bridge?: string[];
  hosts: string[];
}

/**
 * Package managers write caches in the home folder, which the sandbox doesn't allow. Inside the sandbox
 * their caches go to the run's scratch folder instead (fresh each run).
 */
export function cacheEnv(spec: SandboxSpec): Record<string, string> {
  const dir = join(scratchDir(spec), "cache");
  return {
    XDG_CACHE_HOME: dir, npm_config_cache: join(dir, "npm"), PIP_CACHE_DIR: join(dir, "pip"), YARN_CACHE_FOLDER: join(dir, "yarn"),
    BUN_INSTALL_CACHE_DIR: join(dir, "bun"), GOCACHE: join(dir, "go-build"), GOMODCACHE: join(dir, "go-mod"),
    UV_CACHE_DIR: join(dir, "uv"), npm_config_update_notifier: "false",
  };
}

/** Environment that points the model's tools at the proxy. Tools that ignore it get no network. */
export function proxyEnv(proxy: SandboxProxy): Record<string, string> {
  const url = `http://127.0.0.1:${proxy.port}`;
  return {
    HTTP_PROXY: url, HTTPS_PROXY: url, http_proxy: url, https_proxy: url, ALL_PROXY: url, all_proxy: url,
    NO_PROXY: "", no_proxy: "", npm_config_proxy: url, npm_config_https_proxy: url, NODE_USE_ENV_PROXY: "1",
  };
}

// Never let a command's PATH choose the program enforcing its confinement.
const BWRAP = "/usr/bin/bwrap";

export function detectSandboxKind(): SandboxKind {
  if (process.platform === "linux") {
    return spawnSync(BWRAP, ["--version"], { stdio: "ignore" }).status === 0 ? "bwrap" : null;
  }
  return process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec") ? "sandbox-exec" : null;
}

export const scratchDir = (s: SandboxSpec) => join(dirname(s.logDir), "tmp");
/** Where the model leaves requests (such as cuts) for the harness. The rest of the run directory is the harness's. */
export const requestsDir = (logDir: string) => join(dirname(logDir), "requests");

/**
 * For a run laid out as <workspace>/.harness/runs/<id>/log, the runs directory and the
 * current run. Every other run in there is history: read-only to the agent, so search
 * over old logs can trust them. Other layouts (tests, eval probes) have no history to lock.
 */
export function runHistory(s: SandboxSpec): { runs: string; current: string } | null {
  const log = canonical(s.logDir), current = dirname(log), runs = dirname(current);
  if (basename(log) !== "log" || runs !== join(canonical(s.workspace), ".harness", "runs")) return null;
  return { runs, current };
}

function gitPaths(workspace: string, project = workspace): string[] {
  const paths = new Set<string>();
  function add(dir: string) {
    const entry = join(dir, ".git");
    const st = lstatSync(entry, { throwIfNoEntry: false });
    if (!st) return;
    paths.add(entry);
    let git = canonical(entry);
    if (st.isFile()) {
      const match = /^gitdir: (.+)$/m.exec(readFileSync(entry, "utf8"));
      if (!match) throw new Error("Invalid Git worktree metadata: " + entry);
      git = canonical(resolve(dir, match[1]!.trim()));
    }
    paths.add(git);
    const common = join(git, "commondir");
    if (within(workspace, git) && lstatSync(common, { throwIfNoEntry: false })?.isFile()) {
      paths.add(canonical(resolve(git, readFileSync(common, "utf8").trim())));
    }
  }
  for (let dir = project;; dir = dirname(dir)) {
    add(dir);
    if (dirname(dir) === dir) break;
  }
  return [...paths];
}

const homeDirs = () => homePaths().flatMap(home => [".local/bin", ".cargo", ".bun", ".rustup"].map(name => canonical(join(home, name))));

export function assertWorkspace(path: string): void {
  const ws = canonical(path);
  if (ws === "/" || homePaths().some(home => within(ws, home))) throw new Error("Choose a project directory below or outside your home directory.");
  if (ws.split("/").some(part => part.toLowerCase() === ".git") ||
      [...hiddenPaths(), ...homeDirs()].some(p => within(p, ws))) {
    throw new Error("Workspace is inside protected configuration or tool installation directories.");
  }
}

export function checkPath(spec: SandboxSpec, path: string, write = false): string {
  const p = canonical(path);
  if (privateDirs().some(dir => within(dir, p))) throw new Error("Permission denied: private Tack state");
  if (credentialPaths().some(dir => within(dir, p))) throw new Error("Permission denied: credential files are hidden from the model");
  if ((spec.denyRead ?? []).some(dir => within(dir, p))) throw new Error("Permission denied: path is hidden by --deny-read");
  if (!write) {
    if (spec.mode !== "none" && !readable(readPolicy(spec), p)) {
      throw new Error("Permission denied: outside the workspace and permitted read paths");
    }
    return p;
  }
  if (within(canonical(spec.logDir), p)) throw new Error("Permission denied: read-only execution log");
  const history = runHistory(spec);
  if (history && within(history.runs, p) && !within(history.current, p)) {
    throw new Error("Permission denied: earlier runs are read-only");
  }
  // The transcript and other run files are written only by Tack; the model asks through requests/.
  const run = dirname(canonical(spec.logDir));
  if (within(run, p) && !within(join(run, "tmp"), p) && !within(join(run, "requests"), p)) {
    throw new Error("Permission denied: this run's files (transcript, skills) are written only by Tack; use tack cut to change the transcript");
  }
  if (spec.mode === "none") return p;
  if (p.split("/").some(part => part.toLowerCase() === ".git") ||
      [...homeDirs(), ...gitPaths(canonical(spec.workspace))].some(dir => within(dir, p))) {
    throw new Error("Permission denied: protected Git metadata or tool installation directory");
  }
  if (!within(canonical(spec.workspace), p) && !within(canonical(scratchDir(spec)), p)) {
    throw new Error("Permission denied: outside the workspace");
  }
  return p;
}

const quote = (p: string) => JSON.stringify(p);

export function wrapCommand(spec: SandboxSpec, command: string[]): string[] {
  if (spec.mode === "none") return command;
  if (!spec.kind) throw new Error("Requested OS sandbox is unavailable");
  const ws = canonical(spec.workspace), log = canonical(spec.logDir), run = dirname(log);
  const scratch = scratchDir(spec);
  if (!existsSync(scratch)) mkdirSync(scratch, { mode: 0o700 });
  if (canonical(scratch) !== join(run, "tmp")) throw new Error("Unsafe sandbox scratch directory");
  const requests = requestsDir(log);
  if (!existsSync(requests)) mkdirSync(requests, { mode: 0o700 });
  if (canonical(requests) !== join(run, "requests")) throw new Error("Unsafe sandbox requests directory");
  // When MCP is enabled, its inbox is also a stable directory: the broker reads
  // untrusted leaf files here from outside the sandbox.
  const inbox = join(requests, "mcp");
  if (canonical(inbox) !== inbox) throw new Error("Unsafe sandbox MCP directory");
  const reads = readPolicy(spec);
  const deniedReads = (spec.denyRead ?? []).map(p => canonical(p));
  const privatePaths = hiddenPaths();
  const maskedPaths = [...new Set([...privatePaths, ...deniedReads])];
  const history = runHistory(spec);
  const locked = [...new Set([log, ...gitPaths(ws), ...homeDirs()])];
  if (spec.kind === "sandbox-exec") {
    // Reading a parent directory would disclose siblings. Allow traversal/metadata only.
    const traversal = new Set(["/var", "/tmp", "/etc", "/System/Volumes/Data"]);
    for (const path of [...reads.dirs, ...reads.files]) {
      for (let dir = dirname(path); dir !== "/"; dir = dirname(dir)) traversal.add(dir);
    }
    const rules = ["(version 1)", "(allow default)", "(deny file-read* process-exec)",
      // macOS libignition opens / as an openat root. Only the directory itself, not its children.
      '(allow file-read* (literal "/"))',
      ...[...traversal].map(p => `(allow file-read-metadata (literal ${quote(p)}))`),
      ...reads.dirs.map(p => `(allow file-read* process-exec (subpath ${quote(p)}))`),
      ...reads.files.map(p => `(allow file-read* process-exec (literal ${quote(p)}))`),
      "(deny file-write*)",
      `(allow file-write* (subpath ${quote(ws)}) (subpath ${quote(canonical(scratch))}) (literal "/dev/null") (literal "/dev/zero") (regex #"^/dev/fd/"))`,
      '(deny file-write* (regex #"(^|/)[.][gG][iI][tT](/|$)"))',
      // Earlier runs and the current run's transcript are read-only; only scratch and requests stay writable.
      ...(history ? [`(deny file-write* (subpath ${quote(history.runs)}))`] : []),
      `(deny file-write* (subpath ${quote(run)}))`,
      `(allow file-write* (subpath ${quote(canonical(scratch))}) (subpath ${quote(requests)}))`,
      ...locked.map(p => `(deny file-write* (subpath ${quote(p)}))`),
      ...maskedPaths.map(p => `(deny file-read* file-write* process-exec (subpath ${quote(p)}))`)];
    // Keep the trusted names of the run, its log, and other protected directories stable.
    const ancestors = new Set<string>();
    for (const protectedPath of [...locked, ...maskedPaths, run, canonical(scratch), requests, inbox]) {
      for (let dir = protectedPath; within(ws, dir); dir = dirname(dir)) {
        ancestors.add(dir);
        if (dir === ws) break;
      }
    }
    for (const dir of ancestors) rules.push(`(deny file-write-unlink (literal ${quote(dir)}))`);
    if (!spec.network) rules.push("(deny network*)");
    if (!spec.network && spec.proxy) rules.push(`(allow network-outbound (remote ip ${quote(`localhost:${spec.proxy.port}`)}))`);
    return ["/usr/bin/sandbox-exec", "-p", rules.join("\n"), ...command];
  }

  // Start with bubblewrap's empty filesystem. Only mount the named resources; in
  // particular neither host /tmp nor a tool's installation parent comes along.
  const args = [BWRAP, "--die-with-parent", "--new-session", "--unshare-pid", "--dev", "/dev", "--proc", "/proc"];
  const resources = [...reads.dirs, ...reads.files];
  if (!spec.network && spec.proxy?.socket) resources.push(spec.proxy.socket);
  for (const p of resources) {
    if (within(ws, p) || !existsSync(p)) continue;
    // A bind of a child would expose it even when its private parent is absent
    // from the empty root. Never import a runtime installed under protected state.
    const source = canonical(p);
    if (privatePaths.some(dir => within(dir, source))) throw new Error("Sandbox resource is inside protected state");
    args.push("--ro-bind", p, p);
  }
  args.push("--bind", ws, ws);
  // Pin ancestors as mount points so their names cannot be replaced during the run.
  const parents = [];
  for (let p = run; p !== ws && within(ws, p); p = dirname(p)) parents.unshift(p);
  // Both the runs directory and the current run are mounted read-only.
  for (const p of parents) args.push(p === history?.runs || p === run ? "--ro-bind" : "--bind", p, p);
  // Only scratch and requests are writable inside the run; the transcript and log are not.
  args.push("--bind", canonical(scratch), canonical(scratch), "--bind", requests, requests);
  if (existsSync(inbox)) args.push("--bind", inbox, inbox);
  if (!spec.network) args.push("--unshare-net");
  // Linux mount policy is path based. Include existing nested repositories and
  // linked worktrees below writable roots before granting control to the shell.
  const nested = new Set(locked);
  const skip = new Set<string>([...privatePaths, ...(history ? [history.runs] : [run])]);
  function scan(dir: string) {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const child = join(dir, e.name);
      if (e.name === ".git") {
        for (const path of gitPaths(ws, dir)) nested.add(path);
      } else if (e.isDirectory() && e.name !== "node_modules" && !nested.has(child) && !skip.has(child)) {
        scan(child);
      }
    }
  }
  scan(ws);
  for (const p of nested) if (within(ws, p) && existsSync(p) && canonical(p) === p) args.push("--ro-bind", p, p);
  for (const p of maskedPaths) {
    if (!readable(reads, p)) continue;
    const st = lstatSync(p, { throwIfNoEntry: false });
    if (st?.isDirectory()) args.push("--tmpfs", p, "--remount-ro", p);
    else if (st) args.push("--ro-bind", "/dev/null", p);
  }
  // In its own network namespace, the command reaches the proxy through a relay on the same port.
  const proxied = !spec.network && spec.proxy?.socket && spec.proxy.bridge
    ? [...spec.proxy.bridge, spec.proxy.socket, String(spec.proxy.port), "--", ...command]
    : command;
  return [...args, "--remount-ro", "/", "--", ...proxied];
}

export const wrapBash = (spec: SandboxSpec, command: string) =>
  wrapCommand(spec, ["bash", "--noprofile", "--norc", "-c", command]);

export function probeSandbox(spec: SandboxSpec): string | null {
  if (spec.mode === "none") return null;
  if (!spec.kind) return "Requested OS sandbox is unavailable";
  // Check both directions with our own files, never a user's data. A writable scratch
  // directory alone cannot distinguish a strict profile from a read-only host root.
  const reads = readPolicy(spec);
  const base = [tmpdir(), "/tmp"].map(p => canonical(p)).find(p => !readable(reads, p));
  if (!base) return "No independent temporary directory for sandbox read probe";
  const dir = mkdtempSync(join(base, "tack-probe-"));
  try {
    const outside = join(dir, "outside");
    writeFileSync(outside, "outside", { mode: 0o600, flag: "wx" });
    const script = `set -e
      echo ok > "$1"; test "$(cat "$1")" = ok; rm "$1"
      for f in "$2" "$3"; do if touch "$f" 2>/dev/null; then rm "$f"; exit 4; fi; done
      if cat "$4" >/dev/null 2>&1; then echo 'outside read allowed' >&2; exit 5; fi`;
    const name = basename(dir);
    const argv = wrapCommand(spec, ["/bin/sh", "-c", script, "tack-probe",
      join(scratchDir(spec), name), join(spec.logDir, name), join(dirname(spec.logDir), name), outside]);
    const r = spawnSync(argv[0]!, argv.slice(1), { cwd: spec.workspace, encoding: "utf8", timeout: 20_000,
      env: { PATH: "/usr/bin:/bin", TMPDIR: scratchDir(spec) } });
    return r.status === 0 ? null : (r.stderr || r.stdout || r.error?.message || "").trim() || r.signal || `exit ${r.status}`;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
