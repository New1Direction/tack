import { spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { detectSandboxKind } from "../src/sandbox.ts";

// Probe the host independently of the policy under test. A broken Tack profile
// must reach the assertions on a machine that can launch the native backend.
function unavailable(reason: string): false {
  if (process.env.TACK_REQUIRE_INTEGRATION === "1") throw new Error(reason);
  console.warn(`[test] Skipping dependent integration tests: ${reason}`);
  return false;
}

function canLaunchSandbox(): boolean {
  const kind = detectSandboxKind();
  if (!kind) return unavailable("no supported OS sandbox installed");
  const command = kind === "sandbox-exec"
    ? ["/usr/bin/sandbox-exec", "-p", "(version 1)(allow default)", "/usr/bin/true"]
    : ["bwrap", "--ro-bind", "/", "/", "--", "/bin/true"];
  const result = spawnSync(command[0]!, command.slice(1), { encoding: "utf8" });
  if (result.status === 0) return true;
  const reason = result.stderr.trim();
  if (/operation not permitted|permission denied|No permissions to create (?:a )?new namespace/i.test(reason)) {
    return unavailable(reason);
  }
  throw result.error ?? new Error(`Sandbox launch failed: ${reason || result.status}`);
}

async function canListen(): Promise<boolean> {
  try {
    await new Promise<void>((resolve, reject) => {
      const server = createServer();
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => server.close(err => err ? reject(err) : resolve()));
    });
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES") return unavailable(`loopback listeners denied (${code})`);
    throw error;
  }
}

export const hasLoopback = await canListen();
export const hasSandbox = canLaunchSandbox();
