/**
 * The note that opens each run's own part of the context: where this run's log and transcript are.
 * It is not in the system prompt, so a resumed or branched run shares its parent's cached prefix.
 */
export function runNote(runId: string, logPath: string, transcriptPath: string, skillsDir?: string): string {
  return `run ${runId}: execution log ${logPath}; transcript ${transcriptPath}${skillsDir ? `; skills ${skillsDir}` : ""}`;
}

/** True for a METER block body that holds a run note. */
export function isRunNoteBlock(body: string): boolean {
  return runNoteId(body) !== undefined;
}

/** Paths in run notes may include spaces. */
export function runNoteId(body: string): string | undefined {
  return /^note: run ([A-Za-z0-9_-]+): execution log .+; transcript .+$/m.exec(body)?.[1];
}
