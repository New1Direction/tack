/**
 * The two libc calls Tack needs that Bun doesn't expose: flock (advisory locks the kernel releases when the
 * owning process dies) and, on macOS, fcntl(F_FULLFSYNC) (fsync there doesn't flush the drive's cache).
 * Both locks are local-disk only: flock on network filesystems is unreliable.
 */
import { fsyncSync } from "node:fs";
import { dlopen } from "bun:ffi";

const LOCK_EX = 2, LOCK_NB = 4, LOCK_UN = 8;
const F_FULLFSYNC = 51;

function load() {
  const symbols = {
    flock: { args: ["i32", "i32"], returns: "i32" },
    // fcntl is variadic; F_FULLFSYNC takes no third argument, so a two-argument call is correct on every ABI.
    fcntl: { args: ["i32", "i32"], returns: "i32" },
  } as const;
  if (process.platform === "darwin") return dlopen("/usr/lib/libSystem.B.dylib", symbols);
  try { return dlopen("libc.so.6", symbols); }
  catch { return dlopen("libc.so", symbols); }
}
let lib: ReturnType<typeof load> | undefined;
const libc = () => (lib ??= load());

/** Takes an exclusive lock without waiting. Returns false if another open file description holds it. */
export const tryLockExclusive = (fd: number): boolean => libc().symbols.flock(fd, LOCK_EX | LOCK_NB) === 0;

export const unlock = (fd: number): void => { libc().symbols.flock(fd, LOCK_UN); };

/** How hard a write is pushed to disk: "full" survives power loss on macOS; "data" survives a process kill. */
export type SyncLevel = "full" | "data";

export function syncFd(fd: number, level: SyncLevel): void {
  if (level === "full") fullSync(fd);
  else fsyncSync(fd);
}

/** Refuse to release an effect when the disk cannot confirm a full flush. */
export function fullSync(fd: number): void {
  if (process.platform !== "darwin") return fsyncSync(fd);
  if (libc().symbols.fcntl(fd, F_FULLFSYNC) !== 0) {
    throw new Error("Cannot flush the recovery journal to disk (F_FULLFSYNC failed). Use a local disk that supports full sync.");
  }
}
