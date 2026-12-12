import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, openSync, readFileSync, readSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { dlopen } from "bun:ffi";
import { crashPoint } from "./crash.ts";

// Lock the stable run directory, since atomic replacement changes the transcript inode.
// The kernel releases the advisory lock when its owning process exits.
function loadLock() {
  const symbols = { flock: { args: ["i32", "i32"], returns: "i32" } } as const;
  if (process.platform === "darwin") return dlopen("/usr/lib/libSystem.B.dylib", symbols);
  try { return dlopen("libc.so.6", symbols); }
  catch { return dlopen("libc.so", symbols); }
}
let lock: ReturnType<typeof loadLock> | undefined;
export function withTranscriptLock<T>(path: string, work: () => T): T {
  lock ??= loadLock();
  const fd = openSync(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const until = Date.now() + 5000;
    while (lock.symbols.flock(fd, 6) !== 0) { // LOCK_EX | LOCK_NB
      if (Date.now() >= until) throw new Error("Transcript is busy. Retry the command.");
      Bun.sleepSync(10);
    }
    return work();
  } finally { closeSync(fd); }
}

export function withRegularFile<T>(path: string, flags: number, op: (fd: number, size: number) => T): T {
  const fd = openSync(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1) throw new Error("Expected a regular file with one hard link");
    return op(fd, st.size);
  } finally { closeSync(fd); }
}

export function readRegularFile(path: string): string {
  return withRegularFile(path, constants.O_RDONLY, fd => readFileSync(fd, "utf8"));
}

export const readTranscript = readRegularFile;

export function appendTranscript(path: string, chunk: string, pinned: string): void {
  withTranscriptLock(path, () => withRegularFile(path, constants.O_RDWR | constants.O_APPEND | constants.O_CREAT, (fd, size) => {
    const tail = Buffer.alloc(Math.min(size, 2));
    readSync(fd, tail, 0, tail.length, size - tail.length);
    const sep = !size ? pinned : tail.toString() === "\n\n" ? "" : tail.at(-1) === 10 ? "\n" : "\n\n";
    crashPoint("transcript.before-append");
    writeFileSync(fd, sep + chunk);
    crashPoint("transcript.after-append");
  }));
}

export function replaceTranscript(path: string, data: string): void {
  const temp = join(dirname(path), ".transcript-" + randomUUID());
  const fd = openSync(temp, "wx", 0o600);
  try {
    try { writeFileSync(fd, data); fsyncSync(fd); } finally { closeSync(fd); }
    crashPoint("transcript.before-rename");
    renameSync(temp, path);
  } finally {
    try { unlinkSync(temp); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
  }
}
