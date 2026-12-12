type Trial = { task: string; arm: "control" | "nomgmt"; pass: boolean };

/** Both pilots prescribe a five-pair experiment. An absent observation is not a failed trial. */
export function decide(trials: readonly Trial[]): string {
  const controls = new Map<string, boolean>(), full = new Map<string, boolean>();
  for (const t of trials) {
    const results = t.arm === "control" ? controls : full;
    if (results.has(t.task)) return "inconclusive (duplicate trial)";
    results.set(t.task, t.pass);
  }
  const pairs = [...full].filter(([id]) => controls.has(id));
  if (pairs.length !== 5 || trials.length !== 10) {
    return `inconclusive (incomplete experiment, ${pairs.length}/5 paired tasks, ${full.size} full runs, ${controls.size} controls)`;
  }
  const passed = pairs.filter(([, pass]) => pass).length;
  const hurt = pairs.filter(([id, pass]) => controls.get(id) && !pass).length;
  if (passed >= 4) return `nomgmt passed ${passed}/5: make the tasks harder.`;
  if (hurt >= 2) return `nomgmt failed ${hurt} task(s) that control passed: go to step 2.`;
  return `inconclusive (nomgmt ${passed}/5, ${hurt} failure(s) control passed): fix the tasks and rerun.`;
}
