import { readFileSync } from "node:fs";
import { CLIENTS, type Measurement, summarizeMatched } from "../bugs/results.ts";
import { MAX_REQUESTS } from "../bugs/bridge.ts";
import { cases, model, revision, sourceTree } from "./tasks.ts";

export interface Observation extends Omit<Measurement,"suiteVersion"|"checked"> {
  model:string; digest:string; expected:number; input:number; output:number;
}

export function summarize(rows:Observation[]) {
  const ids = cases.map(c=>c.name);
  const digest = rows[0]?.digest;
  const counts = new Map<string,number>();
  for (const row of rows) {
    if (row.model!==model || row.digest!==digest || !/^[a-f0-9]{64}$/.test(row.digest) ||
        !Number.isSafeInteger(row.expected) || row.expected<1 || row.requests>MAX_REQUESTS ||
        (row.result==="pass" && !row.changed) ||
        [row.input,row.output].some(n=>!Number.isSafeInteger(n) || n<0) ||
        (counts.has(row.task) && counts.get(row.task)!==row.expected)) {
      throw Error("Incompatible model, tests or measurement");
    }
    counts.set(row.task,row.expected);
  }
  const {matched,excluded,comparison,clients} = summarizeMatched(rows,ids);
  const valid = rows.filter(r=>!excluded.includes(r.task));
  const totals = clients.map(c=>{
    const set=valid.filter(r=>r.client===c.client);
    const sum = (key:"requests"|"input"|"output"|"seconds")=>set.reduce((a,r)=>a+r[key],0);
    const wins = new Set(set.filter(r=>r.result==="pass").map(r=>r.task));
    const tackWins = new Set(valid.filter(r=>r.client==="tack" && r.result==="pass").map(r=>r.task));
    const passed = (lang:string)=>cases.filter(t=>t.language===lang && wins.has(t.name)).length;
    return {...c,python:passed("python"),javascript:passed("javascript"),
      requests:sum("requests"),input:sum("input"),output:sum("output"),seconds:sum("seconds"),
      ...(c.client==="tack" ? {} : {
        tackOnly:[...tackWins].filter(id=>!wins.has(id)).length,
        competitorOnly:[...wins].filter(id=>!tackWins.has(id)).length,
      })};
  });
  return {comparison,model,digest,revision,sourceTree,requested:ids.length,expectedRows:ids.length*CLIENTS.length,
    observations:rows.length,matched,excluded,unavailable:rows.filter(r=>r.result==="unavailable").length,clients:totals};
}

if (import.meta.main) {
  const rows = readFileSync(0,"utf8").split("\n").filter(l=>l.startsWith("EXTERNAL ")).map(l=>JSON.parse(l.slice(9)));
  const summary=summarize(rows);
  console.log(JSON.stringify(summary,null,2));
  if (summary.comparison!=="complete") process.exitCode=1;
}
