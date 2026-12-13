import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TrialBridge } from "../bugs/bridge.ts";
import { box } from "../bugs/compare.ts";
import { CLIENTS, type Client } from "../bugs/results.ts";
import { InvalidCall } from "../bugs/tool-calls.ts";
import { cases, check, loadTask, model, prompt, revision, sourceTree, validate, type Task } from "./tasks.ts";
import { type Observation } from "./summary.ts";

export function order(index:number):Client[] {
  return CLIENTS.map((_,i)=>CLIENTS[(index+i+Math.floor(index/4))%CLIENTS.length]!);
}

function git(dir:string, ...args:string[]) {
  const r = Bun.spawnSync(["git","-C",dir,...args]);
  if (r.exitCode) throw Error("Could not verify checkout");
  return r.stdout.toString().trim();
}

function verifySources(root:string) {
  if (process.platform!=="linux" || git(root,"rev-parse","HEAD")!==revision ||
    git(root,"status","--porcelain","--untracked-files=all") ||
    git(".","rev-parse","HEAD:src")!==sourceTree ||
    git(".","rev-parse","HEAD:bun.lock")!=="9b8482f258b9cc2ca07c12a8007f9bc05fa8f488" ||
    git(".","rev-parse","HEAD:package.json")!=="23a1a39dc6be2019765a900d1c3cf087c46ce1d7" ||
    git(".","status","--porcelain","--","src","package.json","bun.lock")) {
    throw Error("Use a clean pinned dataset and frozen Tack checkout on Linux.");
  }
}

const backend = "http://127.0.0.1:11434/api";
async function weights() {
  const res = await fetch(backend+"/tags");
  const {models} = await res.json() as {models:{name:string;digest:string}[]};
  const digest = models.find(r=>r.name===model)?.digest;
  if (!digest || !/^[0-9a-f]{64}$/.test(digest)) throw Error("Model unavailable");
  return digest;
}

export function submission(ws:string, task:Task):string | null {
  // Only copy the named regular file. No links, extra tests, dependencies or run state.
  const path = join(ws,task.file);
  const stat = lstatSync(path,{throwIfNoEntry:false});
  if (!stat?.isFile() || stat.nlink!==1 || !stat.size || stat.size>512*1024) return null;
  const code = readFileSync(path,"utf8");
  return code===task.starter ? null : code;
}

async function trial(task:Task, client:Client, digest:string, expected:number, probe=false):Promise<Observation> {
  const dir = mkdtempSync(join(tmpdir(),"tack-external-"));
  const ws = join(dir,"ws"), home = join(dir,"home");
  const abort = new AbortController();
  let input=0, output=0;
  const bridge = new TrialBridge(model, async body=>{
    if (probe) return {message:{content:"ready"}};
    const res = await fetch(backend+"/chat",{
      method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body),
      signal:abort.signal,timeout:false,
    } as RequestInit);
    if (!res.ok) {
      if (/error parsing tool call|failed to parse (?:the )?tool call/i.test(await res.text())) {
        throw new InvalidCall("Unparseable tool call. Return complete JSON.");
      }
      throw Error("Backend unavailable");
    }
    const record = await res.json() as Record<string,any>;
    if (record.model!==model || !record.done) throw Error("Model mismatch or incomplete reply");
    input+=record.prompt_eval_count ?? 0;
    output+=record.eval_count ?? 0;
    return record;
  });
  const server = Bun.serve({unix:join(dir,"endpoint"),fetch(req,server) {
    server.timeout(req,0);
    return bridge.respond(req);
  }});
  try {
    mkdirSync(ws); mkdirSync(home);
    writeFileSync(join(ws,task.file),task.starter);
    writeFileSync(join(home,"models.json"),JSON.stringify({providers:{localtest:{
      baseUrl:"http://127.0.0.1:19100/v1",api:"openai-completions",apiKey:"offline",
      models:[{id:model,name:model,reasoning:false,input:["text"],contextWindow:16384,maxTokens:768}],
    }}}));
    const args = box(client,model,dir,probe ? "Reply only with ready." : prompt(task),"off");
    const start=Date.now();
    const proc = Bun.spawn(["timeout","-k","5",probe?"60":"600",...args],{
      env:{PATH:"/usr/bin:/bin"},stdin:"ignore",stdout:"ignore",stderr:"ignore",
    });
    const code=await proc.exited;
    const seconds=Math.round((Date.now()-start)/1000);
    const timedOut=code===124 || code===137;
    abort.abort();
    if (probe && (code!==0 || bridge.answers===0 || bridge.error)) throw Error("Client probe failed: "+client);
    const ready = bridge.attempts>0 && !bridge.error && (bridge.answers>0 || bridge.invalid>0);
    const source=submission(ws,task);
    const passed=ready && source!==null && await check(task,source)===expected;
    return {client,task:task.name,model,digest,expected,requests:bridge.attempts,changed:source!==null,
      completed:code===0,seconds,timedOut,invalid:bridge.invalid,corrections:bridge.corrected,input,output,
      result: !ready ? "unavailable" : passed ? "pass" : "fail"};
  } finally {
    abort.abort();
    server.stop(true);
    rmSync(dir,{recursive:true,force:true});
  }
}

async function main() {
  const root = process.env.EXERCISES;
  if (!root) throw Error("Set EXERCISES to the pinned checkout.");
  verifySources(root);
  const [mode,part] = Bun.argv.slice(2);
  if (mode==="validate") {
    let failed=0;
    for (const item of cases) {
      try {
        const task=loadTask(root,item);
        console.log("Validated",task.name,await validate(task));
      } catch { failed++; console.log("Invalid fixture",item.name); }
    }
    if (failed) throw Error("Fixture checks failed");
    return;
  }
  if (mode==="probe") {
    for (const client of CLIENTS) {
      await trial(loadTask(root,cases[0]!),client,"",0,true);
      console.log("Probe passed",client);
    }
    return;
  }
  const index=Number(part);
  if (mode!=="run" || !Number.isInteger(index) || index<0 || index>=25) throw Error("Expected run <0..24>");
  const digest=await weights();
  for (const i of [index*2,index*2+1]) {
    const task=loadTask(root,cases[i]!);
    const expected=await validate(task);
    for (const client of order(i)) {
      const row=await trial(task,client,digest,expected);
      console.log("EXTERNAL "+JSON.stringify(row));
    }
  }
  if (await weights()!==digest) throw Error("Weights changed during run");
}
if (import.meta.main) await main();
