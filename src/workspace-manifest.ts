/**
 * Fast, deterministic workspace snapshots and diff manifests stored in run_end so a sealed log
 * records every byte added, modified, or deleted on disk across all tools (edit, bash, extensions).
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { join, relative, sep } from "node:path";

export interface WorkspaceFileEntry {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  mtimeNs: bigint;
  ctimeNs: bigint;
  ino: bigint;
  sha256: string;
}

export interface WorkspaceSnapshot {
  files: Map<string, WorkspaceFileEntry>;
  truncated: boolean;
  takenAtMs: number;
}

export interface WorkspaceDiff {
  added: Array<{ path: string; sha256: string; size: number }>;
  modified: Array<{ path: string; before: string; after: string; size: number }>;
  deleted: Array<{ path: string; before: string }>;
  truncated: boolean;
  manifest_sha256: string;
}

const DEFAULT_MAX_FILES = 25_000;
const DEFAULT_MAX_FILE_BYTES = 16 * 1024 * 1024;
const RACY_WINDOW_MS = 2_000;
const SKIP_DIRS = new Set([".git", ".harness", "node_modules"]);

const sha256Hex = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

function normalizeRel(rel: string): string {
  return sep === "/" ? rel : rel.split(sep).join("/");
}

/** Snapshots regular files and symlinks in `workspace`, skipping .git, .harness, and node_modules. */
export function snapshotWorkspace(
  workspace: string,
  opts: { reuse?: WorkspaceSnapshot; maxFiles?: number; maxFileBytes?: number } = {},
): WorkspaceSnapshot {
  const files = new Map<string, WorkspaceFileEntry>();
  const maxFiles = opts.maxFiles ?? DEFAULT_MAX_FILES;
  const maxFileBytes = opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  let truncated = false;

  if (!existsSync(workspace)) return { files, truncated, takenAtMs: Date.now() };

  const walk = (dir: string): void => {
    if (truncated) return;
    let entries: string[];
    try {
      entries = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of entries) {
      if (truncated) return;
      if (SKIP_DIRS.has(name)) continue;
      const full = join(dir, name);
      let st;
      try {
        st = lstatSync(full, { bigint: true });
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        walk(full);
        continue;
      }
      if (files.size >= maxFiles) {
        truncated = true;
        return;
      }
      const rel = normalizeRel(relative(workspace, full));
      const size = Number(st.size);
      const mtimeMs = Number(st.mtimeMs);
      const ctimeMs = Number(st.ctimeMs);
      if (st.isSymbolicLink()) {
        let target = "";
        try { target = readlinkSync(full); } catch { /* unreadable symlink */ }
        files.set(rel, {
          size: 0,
          mtimeMs,
          ctimeMs,
          mtimeNs: st.mtimeNs,
          ctimeNs: st.ctimeNs,
          ino: st.ino,
          sha256: sha256Hex(`symlink:${target}`),
        });
        continue;
      }
      if (!st.isFile()) continue;
      const cached = opts.reuse?.files.get(rel);
      const reuseTakenAtMs = opts.reuse?.takenAtMs;
      // Git-style racy-clean window plus ctime/inode verification prevents coarse mtime ticks or utimes spoofing from hiding edits.
      if (
        cached &&
        reuseTakenAtMs !== undefined &&
        cached.size === size &&
        cached.ino === st.ino &&
        cached.mtimeNs === st.mtimeNs &&
        cached.ctimeNs === st.ctimeNs &&
        cached.mtimeMs < reuseTakenAtMs - RACY_WINDOW_MS &&
        cached.ctimeMs < reuseTakenAtMs - RACY_WINDOW_MS
      ) {
        files.set(rel, cached);
        continue;
      }
      let digest: string;
      if (size > maxFileBytes) {
        digest = sha256Hex(`large:${size}:${st.mtimeNs}:${st.ctimeNs}:${st.ino}`);
      } else {
        try {
          digest = sha256Hex(readFileSync(full));
        } catch {
          continue;
        }
      }
      files.set(rel, {
        size,
        mtimeMs,
        ctimeMs,
        mtimeNs: st.mtimeNs,
        ctimeNs: st.ctimeNs,
        ino: st.ino,
        sha256: digest,
      });
    }
  };

  walk(workspace);
  return { files, truncated, takenAtMs: Date.now() };
}

/** Computes a deterministic, sorted diff manifest between two workspace snapshots. */
export function diffSnapshots(before: WorkspaceSnapshot, after: WorkspaceSnapshot): WorkspaceDiff {
  const added: WorkspaceDiff["added"] = [];
  const modified: WorkspaceDiff["modified"] = [];
  const deleted: WorkspaceDiff["deleted"] = [];

  const keys = [...new Set([...before.files.keys(), ...after.files.keys()])].sort();
  for (const path of keys) {
    const prev = before.files.get(path);
    const next = after.files.get(path);
    if (!prev && next) {
      added.push({ path, sha256: next.sha256, size: next.size });
    } else if (prev && !next) {
      deleted.push({ path, before: prev.sha256 });
    } else if (prev && next && prev.sha256 !== next.sha256) {
      modified.push({ path, before: prev.sha256, after: next.sha256, size: next.size });
    }
  }

  const truncated = before.truncated || after.truncated;
  const manifest_sha256 = sha256Hex(JSON.stringify({ added, modified, deleted, truncated }));
  return { added, modified, deleted, truncated, manifest_sha256 };
}
