import { spawn } from "node:child_process";

export interface ProcResult {
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  stdoutBytes: number;
  stderrBytes: number;
  timedOut: boolean;
  /** stdout/stderr were still held open by a background process when the command exited. */
  detachedOutput: boolean;
  spawnError?: string;
  durationMs: number;
}

export interface ProcOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  input?: string;
  timeoutMs: number;
  /** Bytes kept per stream; the rest is counted and dropped. */
  maxCaptureBytes: number;
  /** Called with the pid (also the process-group id) right after spawn. */
  onSpawn?: (pid: number) => void;
}

/** Kills a whole process group. Ignores groups that are already gone. */
export function killGroup(pid: number, signal: NodeJS.Signals = "SIGKILL"): void {
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      /* already gone */
    }
  }
}

/**
 * Runs argv in its own process group with stdin closed. On timeout the whole group
 * is killed, so children holding the output pipes cannot hang the runtime.
 * If the main process exits while a background child still holds the pipes,
 * the call returns after a short grace period and leaves that child running.
 */
export function runProcess(argv: string[], opts: ProcOptions): Promise<ProcResult> {
  const start = performance.now();
  return new Promise((resolveResult) => {
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let outKept = 0;
    let errKept = 0;
    let timedOut = false;
    let exitCode: number | null = null;
    let signal: string | null = null;
    let done = false;
    let spawnError: string | undefined;

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(argv[0]!, argv.slice(1), {
        cwd: opts.cwd,
        env: opts.env,
        stdio: [opts.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
        detached: true,
      });
    } catch (e) {
      resolveResult({
        exitCode: null, signal: null, stdout: "", stderr: "", stdoutBytes: 0, stderrBytes: 0,
        timedOut: false, detachedOutput: false, spawnError: e instanceof Error ? e.message : String(e),
        durationMs: Math.round(performance.now() - start),
      });
      return;
    }
    if (opts.input !== undefined) {
      child.stdin?.on("error", () => {}); // A failed sandbox launch can close stdin early.
      child.stdin?.end(opts.input);
    }
    if (child.pid) opts.onSpawn?.(child.pid);

    child.stdout?.on("data", (d: Buffer) => {
      outBytes += d.length;
      if (outKept < opts.maxCaptureBytes) {
        const slice = d.subarray(0, opts.maxCaptureBytes - outKept);
        out.push(slice);
        outKept += slice.length;
      }
    });
    child.stderr?.on("data", (d: Buffer) => {
      errBytes += d.length;
      if (errKept < opts.maxCaptureBytes) {
        const slice = d.subarray(0, opts.maxCaptureBytes - errKept);
        err.push(slice);
        errKept += slice.length;
      }
    });

    const finish = (detachedOutput: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      if (detachedOutput) {
        child.stdout?.destroy();
        child.stderr?.destroy();
      }
      resolveResult({
        exitCode,
        signal,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
        stdoutBytes: outBytes,
        stderrBytes: errBytes,
        timedOut,
        detachedOutput,
        spawnError,
        durationMs: Math.round(performance.now() - start),
      });
    };

    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) killGroup(child.pid);
      // If something escaped the group and still holds the pipes, give up on it.
      graceTimer = setTimeout(() => finish(true), 2000);
    }, opts.timeoutMs);

    child.on("error", (e) => {
      spawnError = e.message;
      finish(false);
    });
    child.on("exit", (code, sig) => {
      exitCode = code;
      signal = sig;
      if (!timedOut) graceTimer = setTimeout(() => finish(true), 500);
    });
    child.on("close", () => finish(false));
  });
}
