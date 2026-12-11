import type { Rng } from "./filler.ts";

export type Files = Record<string, string>;

/** One pilot task: a new repo with one real bug, judged by tests the model never sees. */
export interface PilotTask {
  id: string;
  /** What the model is told, written like a bug report. */
  issue: string;
  /** The files the bug involves, plus visible tests. The control arm gets only these (and the excerpt). */
  core: Files;
  /** The few lines of evidence that matter, for the control arm. */
  excerpt: Files;
  /** Everything else in the full repo: unrelated modules, docs, and the full evidence. */
  extra: (r: Rng) => Files;
  /** Added only after the run; they decide pass or fail. */
  hidden: Files;
  /** A known-good fix, used only to prove the hidden tests can pass. */
  fix: { file: string; from: string; to: string };
}
