import { closeSync, constants, fstatSync, ftruncateSync, lstatSync, openSync, readFileSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { relative, resolve } from "node:path";
import { within } from "./paths.ts";
import { checkPath, type SandboxSpec } from "./sandbox.ts";

export interface Change { path: string; before: string | null; after: string | null }
export interface Patch { rows: string[]; added: number; removed: number }

/** Keep final newlines significant. Bound the LCS matrix for unrelated large files. */
export function diff(change: Change): Patch {
  const lines = (s: string | null) => s?.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const a = lines(change.before), b = lines(change.after);
  let start = 0, end = 0;
  while (start < a.length && a[start] === b[start]) start++;
  while (end < Math.min(a.length, b.length) - start && a[a.length - end - 1] === b[b.length - end - 1]) end++;
  const m = a.length - end - start, n = b.length - end - start;
  const stride = n + 1;
  const lcs = (m + 1) * stride <= 1_000_000 ? new Uint32Array((m + 1) * stride) : undefined;
  if (lcs) for (let i = m - 1; i >= 0; i--) for (let j = n - 1; j >= 0; j--) {
    const k = i * stride + j;
    lcs[k] = a[start + i] === b[start + j] ? 1 + lcs[k + stride + 1]! : Math.max(lcs[k + stride]!, lcs[k + 1]!);
  }
  let added = 0, removed = 0;
  const rows: string[] = [];
  const row = (sign: string, line: number, text: string) => rows.push(`${sign} ${String(line + 1).padStart(4)}  ${text.replace(/\r?\n$/, "")}${text.endsWith("\n") ? "" : " ⏎ missing"}`);
  if (start) row(" ", start - 1, a[start - 1]!);
  for (let i = 0, j = 0; i < m || j < n;) {
    const k = i * stride + j;
    if (i < m && j < n && a[start + i] === b[start + j]) {
      row(" ", start + j, b[start + j]!); i++; j++;
    } else if (i < m && (j === n || !lcs || lcs[k + stride]! >= lcs[k + 1]!)) {
      row("-", start + i, a[start + i++]!); removed++;
    } else { row("+", start + j, b[start + j++]!); added++; }
  }
  if (end) row(" ", b.length - end, b[b.length - end]!);
  return { rows, added, removed };
}

// Never restore through a symlink, outside the workspace, over an unrelated
// edit or through a multiply linked inode. These snapshots are session-local.
export class Changes {
  private applied: Change[] = [];
  private undone: Change[] = [];
  private size = 0;
  constructor(private workspace: string, private sandbox: SandboxSpec) {}
  private target(path: string) {
    const p = resolve(this.workspace, path);
    if (!within(this.workspace, p) || checkPath(this.sandbox, p, true) !== p || /(^|\/)\.(git|harness)(\/|$)/.test(relative(this.workspace, p))) throw Error("Not a restorable workspace file");
    return p;
  }
  record(edit: Change): Change | undefined {
    const size = (edit.before?.length ?? 0) + (edit.after?.length ?? 0);
    if (edit.after === null || /[\x00-\x1f\x7f]/.test(edit.path) || edit.after === edit.before || size > 300_000 || this.size + size > 8_000_000 || edit.before?.includes("\ufffd")) return;
    try {
      const p = this.target(edit.path), st = lstatSync(p);
      if (!st.isFile() || st.nlink !== 1 || st.size > 1_200_000 || !readFileSync(p).equals(Buffer.from(edit.after!))) return;
      const saved = { ...edit, path: relative(this.workspace, p) };
      this.applied.push(saved); this.undone = []; this.size += size;
      return saved;
    } catch { return; }
  }
  list() { return this.applied; }
  restore(redo: boolean, path: string, confirm: boolean) {
    const from = redo ? this.undone : this.applied;
    const index = from.findLastIndex(c => !path || c.path === path);
    if (index < 0) throw Error("No matching checkpoint in this chat.");
    const change = from[index]!;
    const before = redo ? change.before : change.after, after = redo ? change.after : change.before;
    const verb = redo ? "redo" : "undo";
    if (!confirm) return `Preview ${verb}: ${change.path}${after === null ? " (delete created file)" : ""}\n${diff({path, before, after}).rows.slice(0, 16).join("\n")}\nUse /${verb} --yes ${change.path} to apply this one edit.`;
    const p = this.target(change.path);
    if (before === null) writeFileSync(p, after!, {flag: "wx", mode: 0o600});
    else {
      const fd = openSync(p, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size !== Buffer.byteLength(before) || !readFileSync(fd).equals(Buffer.from(before)) || lstatSync(p).ino !== stat.ino) throw Error("Conflict: file changed since checkpoint. Nothing restored.");
        if (after === null) unlinkSync(p);
        else {
          const data = Buffer.from(after);
          for (let pos = 0; pos < data.length;) {
            const written = writeSync(fd, data, pos, data.length - pos, pos);
            if (!written) throw Error("Incomplete restore: check the file before continuing.");
            pos += written;
          }
          ftruncateSync(fd, data.length);
        }
      } finally { closeSync(fd); }
    }
    from.splice(index, 1);
    (redo ? this.applied : this.undone).push(change);
    return `${redo ? "Redid" : "Undid"} one edit: ${change.path}. Shell effects unchanged.`;
  }
}
