import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { canonical, hiddenPaths, homePaths, within } from "./paths.ts";
import type { SandboxSpec } from "./sandbox.ts";

const SECRET_FILE_RE = /^(?:\.env(?:\..+)?|id_rsa|id_ed25519|.*\.(?:pem|key))$/i;
const SAFE_DOTENV_RE = /^\.env\.(?:example|sample|template|dist)$/i;

/** In-workspace paths hidden from reads and writes (even under --sandbox none). */
export function denyReads(workspace: string, paths: readonly string[], hideDotenv = false): string[] {
  const ws = canonical(workspace);
  const out = new Set<string>();
  for (const raw of paths) {
    if (!raw.trim()) throw new Error("--deny-read needs a workspace path");
    const target = resolve(ws, raw);
    const p = canonical(target);
    if (!within(ws, target) || !within(ws, p)) {
      throw new Error(`--deny-read must be inside the workspace: ${raw}`);
    }
    if (p === ws) throw new Error("--deny-read cannot hide the entire workspace");
    if (within(join(ws, ".harness"), p)) throw new Error(`--deny-read cannot target .harness: ${raw}`);
    out.add(p);
  }
  if (hideDotenv && existsSync(ws)) {
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === ".git" || entry.name === ".harness" || entry.name === "node_modules") continue;
        const p = join(dir, entry.name);
        if (entry.isSymbolicLink() || lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) continue;
        if (entry.isDirectory()) walk(p);
        else if (entry.isFile() && SECRET_FILE_RE.test(entry.name) && !SAFE_DOTENV_RE.test(entry.name)) {
          out.add(canonical(p));
        }
      }
    };
    walk(ws);
  }
  return [...out].sort();
}

/** Grants are directories, not glob patterns. Resolve relative to -w, not the launcher's cwd. */
export function readGrants(workspace: string, paths: readonly string[]): string[] {
  if (!paths.length) return [];
  const ws = canonical(workspace), homes = homePaths(), hidden = hiddenPaths();
  const overlaps = (a: string, b: string) => within(a, b) || within(b, a);
  const grants = new Set<string>();
  for (const path of paths) {
    const requested = resolve(ws, path);
    if (!path.trim() || !existsSync(requested) || !statSync(requested).isDirectory()) {
      throw new Error(`--allow-read needs an existing directory: ${path}`);
    }
    const dir = realpathSync(requested);
    if (dir === "/" || homes.some(h => within(dir, h)) || hidden.some(p => overlaps(dir, p)) ||
        ["/dev", "/proc", "/sys"].some(p => within(p, dir))) {
      throw new Error(`--allow-read cannot grant a home, system pseudo-filesystem or protected state: ${dir}`);
    }
    if (within(ws, requested) || overlaps(ws, dir)) {
      throw new Error(`--allow-read must be separate from the writable workspace: ${dir}`);
    }
    grants.add(dir);
  }
  return [...grants];
}

// Trusted runtime trees, not PATH, HOME, /tmp, all of /etc or the checkout containing Tack.
// A tool installed elsewhere needs an explicit grant. Linux supplies its own /dev and /proc.
const COMMON = ["/bin", "/sbin", "/usr/bin", "/usr/sbin", "/usr/include", "/usr/lib", "/usr/libexec",
  "/usr/share/locale", "/usr/share/zoneinfo", "/usr/share/terminfo", "/usr/share/git-core"];
const LINUX = ["/lib", "/lib64", "/usr/lib64", "/usr/share/nodejs", "/usr/share/ca-certificates",
  "/etc/ssl/certs", "/etc/alternatives"];
// dyld's shared cache lives on a sealed OS cryptex on recent macOS. Never expose
// /System as a whole: that would include /System/Volumes/Data.
const MAC = ["/System/Library", "/Library/Apple/System/Library", "/Library/Developer/CommandLineTools",
  "/System/Cryptexes/OS", "/System/Volumes/Preboot/Cryptexes/OS",
  "/private/var/db/dyld", "/private/var/db/timezone", "/dev/fd"];
const ETC = ["hosts", "resolv.conf", "nsswitch.conf", "host.conf", "services", "protocols", "localtime",
  "passwd", "group", "ld.so.cache", "ssl/cert.pem", "ssl/openssl.cnf"];

// Capture the trusted locations before the workspace can change, not on each command.
const executable = canonical(process.execPath);
const source = import.meta.dir.startsWith("/$bunfs/") ? undefined : canonical(import.meta.dir);

/** One positive list for the native sandbox and Tack's path checks. Private exclusions always win. */
export function readPolicy(spec: SandboxSpec) {
  const mac = spec.kind === "sandbox-exec";
  const dirs = [canonical(spec.workspace), ...COMMON, ...(mac ? MAC : LINUX)];
  const files = ETC.map(name => (mac ? "/private/etc/" : "/etc/") + name);
  if (mac) files.push("/private/var/select/sh", "/dev/null", "/dev/zero", "/dev/random", "/dev/urandom", "/dev/stdin", "/dev/stdout", "/dev/stderr");
  // The file helper, cut and the network bridge re-enter this executable. From source they also
  // import Tack's modules; never grant the executable's parent (often a user's bin directory).
  files.push(executable);
  if (source) dirs.push(source);
  const grants = readGrants(spec.workspace, spec.allowRead ?? []);
  // Don't follow a replacement symlink into a different tree on a later tool call.
  if (spec.allowRead?.some((dir, i) => dir !== grants[i])) throw new Error("Read grant changed");
  dirs.push(...grants);
  return { dirs: [...new Set(dirs)], files: [...new Set(files)] };
}

export function readable(policy: ReturnType<typeof readPolicy>, path: string): boolean {
  return policy.files.includes(path) || policy.dirs.some(root => within(root, path));
}
