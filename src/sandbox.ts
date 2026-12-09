import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

/**
 * none:      no OS sandbox. The log is still chmod 0444 and checked before every write.
 * log:       bash may write anywhere except the log directory.
 * workspace: bash may write only the workspace, temp dirs and common tool caches;
 *            the log directory stays read-only.
 */
export type SandboxMode = "none" | "log" | "workspace";
export type SandboxKind = "bwrap" | "sandbox-exec" | null;

export interface SandboxSpec {
  mode: SandboxMode;
  kind: SandboxKind;
  workspace: string;
  logDir: string;
  network: boolean;
}

const CACHE_DIRS = [".cache", ".bun", ".npm", ".cargo", ".rustup", ".local", ".pnpm-store", ".yarn", "go", ".gradle", ".m2"];

function real(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

export function detectSandboxKind(): SandboxKind {
  if (process.platform === "linux") {
    const r = spawnSync("bwrap", ["--version"], { stdio: "ignore" });
    return r.status === 0 ? "bwrap" : null;
  }
  if (process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec")) return "sandbox-exec";
  return null;
}

/** Paths (besides the workspace) that stay writable in workspace mode. */
export function writableExtras(): string[] {
  const home = homedir();
  const out = new Set<string>([real(tmpdir()), "/tmp", "/var/tmp"]);
  if (process.platform === "darwin") {
    out.add("/private/tmp");
    out.add("/private/var/folders");
  }
  for (const d of CACHE_DIRS) {
    const p = join(home, d);
    if (existsSync(p)) out.add(real(p));
  }
  return [...out].filter((p) => existsSync(p));
}

function sbplString(s: string): string {
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function seatbeltProfile(spec: SandboxSpec): string {
  const rules = ["(version 1)", "(allow default)"];
  if (spec.mode === "workspace") {
    const allowed = [real(spec.workspace), ...writableExtras()].map((p) => `(subpath ${sbplString(p)})`);
    rules.push("(deny file-write*)");
    rules.push(
      `(allow file-write* ${allowed.join(" ")} (literal "/dev/null") (literal "/dev/zero") (literal "/dev/dtracehelper") (regex #"^/dev/tty") (regex #"^/dev/fd/"))`,
    );
  }
  // Later rules win in SBPL, so this comes last.
  rules.push(`(deny file-write* (subpath ${sbplString(real(spec.logDir))}))`);
  if (!spec.network) rules.push("(deny network*)");
  return rules.join("\n");
}

/** argv that runs `bash -lc command` inside the sandbox. */
export function wrapBash(spec: SandboxSpec, command: string): string[] {
  const bash = ["bash", "-lc", command];
  if (spec.mode === "none" || !spec.kind) return bash;

  if (spec.kind === "bwrap") {
    const args: string[] = ["bwrap", "--die-with-parent"];
    if (spec.mode === "workspace") {
      args.push("--ro-bind", "/", "/", "--dev", "/dev");
      for (const p of writableExtras()) args.push("--bind", p, p);
      args.push("--bind", spec.workspace, spec.workspace);
    } else {
      args.push("--dev-bind", "/", "/");
    }
    if (!spec.network) args.push("--unshare-net");
    // Last mount wins: the log directory is read-only no matter what is above it.
    args.push("--ro-bind", spec.logDir, spec.logDir);
    return [...args, "--", ...bash];
  }

  return ["/usr/bin/sandbox-exec", "-p", seatbeltProfile(spec), ...bash];
}

/**
 * Runs a probe inside the sandbox to prove it works on this machine:
 * the workspace must be writable, the log directory must not be.
 * Returns an error string, or null when the sandbox behaves as promised.
 */
export function probeSandbox(spec: SandboxSpec, probeDir: string): string | null {
  if (spec.mode === "none" || !spec.kind) return null;
  const marker = join(probeDir, `.sandbox-probe-${process.pid}`);
  const logMarker = join(spec.logDir, `.sandbox-probe-${process.pid}`);
  const outside = join(homedir(), `.mh-sandbox-probe-${process.pid}`);
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  let script = `touch ${q(marker)} || { echo "workspace not writable"; exit 3; }; rm -f ${q(marker)}; `;
  script += `if touch ${q(logMarker)} 2>/dev/null; then rm -f ${q(logMarker)}; echo "log dir is writable"; exit 4; fi; `;
  if (spec.mode === "workspace" && !outside.startsWith(real(spec.workspace))) {
    script += `if touch ${q(outside)} 2>/dev/null; then rm -f ${q(outside)}; echo "home is writable"; exit 5; fi; `;
  }
  script += "exit 0";
  const argv = wrapBash(spec, script);
  const r = spawnSync(argv[0]!, argv.slice(1), { cwd: spec.workspace, encoding: "utf8", timeout: 20_000 });
  if (r.status === 0) return null;
  return (r.stdout || r.stderr || r.error?.message || `exit ${r.status}`).trim().split("\n").slice(-3).join(" | ");
}
