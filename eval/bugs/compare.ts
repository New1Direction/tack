import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TrialBridge } from "./bridge.ts";
import { tackProgress } from "./progress.ts";
import { InvalidCall } from "./tool-calls.ts";
import { ROOT, snapshot } from "./fixtures.ts";
import { grade, inventory, diff } from "./run.ts";
import { SUITE_VERSION, TASKS, script, type Bug } from "./tasks.ts";
import { isolatedCommand } from "../../src/check.ts";

import { CLIENTS as clients, type Client, type Measurement } from "./results.ts";
const endpoint = "http://127.0.0.1:19100";
const capSeconds = 600;

type Timing = "off" | "final" | "edit-and-final";
export function command(client: Client, model: string, issue: string, timing: Timing = "off") {
  if (timing !== "off" && client !== "tack") throw Error("The visible check is only available for standalone Tack runs");
  switch (client) {
    case "tack": return ["bun","/tack/src/index.ts","--provider","openai-compatible","--base-url",endpoint+"/v1",
      "--model",model,"--max-turns","4","--max-tokens","768","--context-window","16384","--json","--no-cut",
      "--no-mcp","--no-skills","--no-extensions","--no-project-instructions","--no-shell",
      ...(timing === "off" ? ["--sandbox","none","--network"]
        : ["--sandbox","workspace","--check","bun --no-install repro.ts","--check-file","repro.ts"]),
      ...(timing === "edit-and-final" ? ["--check-after-edit"] : []), "--",issue];
    case "pi": return ["pi","--offline","--no-session","--no-context-files","--no-skills","--no-extensions","--no-mcp",
      "--no-prompt-templates","--no-themes","--provider","localtest","--model",model,"--tools","read,edit,write","--thinking","off","-p",issue];
    case "claude": return ["claude","--bare","-p","--model",model,"--no-session-persistence","--strict-mcp-config",
      "--permission-mode","acceptEdits","--tools","Read,Edit,Write","--allowedTools","Read,Edit,Write","--",issue];
    case "codex": return ["codex","exec","--ephemeral","--skip-git-repo-check","--json","--model",model,
      "-c",'model_provider="localtest"',"-c",'model_providers.localtest={name="Local",base_url="'+endpoint+'/v1",wire_api="responses"}',
      "-c",'approval_policy="never"',"-c","features.multi_agent=false","-s","danger-full-access","--",issue];
  }
}

// All four clients get the same excerpt from the starting file. No solution or hidden check is visible.
const lines: Record<string, [number,number]> = {
  "empty-edit":[177,206], "cache-accounting":[63,95], "missing-cache":[63,95], "cache-key":[108,157],
  "pass-rate":[99,150], "eval-budget":[108,140], "mixed-trials":[108,145], "short-result":[60,143],
  "reused-id":[1,60], "log-pages":[248,312], "byte-savings":[60,125], "gemini-block":[47,96],
  "response-refusal":[64,98], "stream-refusal":[60,120], "branch-collision":[1,60],
};
export function prompt(task: Bug, ws: string, calls = 4) {
  const file = task.scope[0]!;
  const [start,end] = lines[task.id] ?? [1,80];
  const excerpt = existsSync(join(ws,file)) ? readFileSync(join(ws,file),"utf8").split("\n").slice(start-1,end).join("\n") : "(new file)";
  return [task.issue, "Fix the implementation in this workspace. Use the available tools to edit files directly. " +
    `There are ${calls === 4 ? "four" : calls} model calls including corrections. Prefer one small edit. Leave repro.ts unchanged. ` +
    "Do not delegate or use the network. Reply briefly once done.", "Relevant files: "+task.scope.join(", "),
    "Visible check (repro.ts):\n"+script(task,false), file+" (from line "+start+"):\n"+excerpt].join("\n\n");
}

// The only connection out of the network namespace is a per-trial socket to a model-only adapter.
// The checkout, runner environment, git metadata, other trials, and grading scripts are absent.
export function box(client: Client, model: string, dir: string, issue: string, timing: Timing) {
  const prefix = process.env.BENCH_CLIENTS;
  if (!prefix || !existsSync(client === "tack" ? prefix : join(prefix,"node_modules/.bin",client))) {
    throw Error("Missing benchmark client installation");
  }
  const bin = "/clients/node_modules/.bin:/tools:/usr/bin:/bin";
  return ["bwrap","--unshare-all","--die-with-parent","--new-session","--clearenv",
    "--ro-bind","/usr","/usr","--symlink","usr/bin","/bin","--symlink","usr/lib","/lib","--symlink","usr/lib64","/lib64",
    "--dev","/dev","--proc","/proc","--tmpfs","/tmp","--ro-bind","/etc/ld.so.cache","/etc/ld.so.cache",
    "--ro-bind",prefix,"/clients","--ro-bind",process.execPath,"/tools/bun","--ro-bind",Bun.which("node")!,"/tools/node",
    ...(client === "tack" ? ["--ro-bind",join(ROOT,"src"),"/tack/src","--ro-bind",join(ROOT,"package.json"),"/tack/package.json",
      "--ro-bind",join(ROOT,"node_modules"),"/tack/node_modules"] : []),
    "--ro-bind",join(dir,"endpoint"),"/endpoint","--bind",join(dir,"home"),"/client-home","--bind",join(dir,"ws"),"/work",
    "--chdir","/work","--setenv","PATH",bin,"--setenv","HOME","/client-home","--setenv","LANG","C.UTF-8",
    "--setenv","PI_CODING_AGENT_DIR","/client-home","--setenv","ANTHROPIC_BASE_URL",endpoint,
    "--setenv","ANTHROPIC_AUTH_TOKEN","offline","--setenv","CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC","1",
    "--setenv","NO_COLOR","1","--setenv","TERM","dumb","--setenv","CODEX_HOME","/client-home",
    "/bin/bash","-ec",'socat TCP4-LISTEN:19100,bind=127.0.0.1,reuseaddr,fork UNIX-CONNECT:/endpoint & sleep 0.1; exec "$@"',
    "client",...command(client,model,issue,timing)];
}

async function trial(task: Bug, client: Client, model: string, probe: boolean, timing: Timing) {
  const checked = timing !== "off";
  const dir = mkdtempSync(join(tmpdir(),"paired-"));
  const ws = join(dir,"ws");
  const start = Date.now();
  const abort = new AbortController();
  let probeTurn = 0;
  const adapter = new TrialBridge(model, async body => {
    if (probe) {
      // Prove failure feedback, a sandboxed repair and a subsequent pass before downloading weights.
      if (checked && ++probeTurn === 2) {
        if (!body.messages.at(-1).content.includes("required check failed")) throw Error("Missing check feedback");
        return { message:{tool_calls:[{function:{name:"edit",arguments:{
          path:"probe.ts",old_text:"false",new_text:"true",
        }}}]} };
      }
      return { message:{content:"ready"} };
    }
    const res = await fetch("http://127.0.0.1:11434/api/chat", {
      method:"POST", headers:{"content-type":"application/json"},body:JSON.stringify(body),signal:abort.signal,timeout:false,
    } as RequestInit);
    if (!res.ok) {
      const error = await res.text();
      if (/error parsing tool call|failed to parse (?:the )?tool call/i.test(error)) {
        throw new InvalidCall("The backend could not parse the tool call. Return complete JSON.");
      }
      throw Error("Inference unavailable");
    }
    return await res.json() as Record<string,unknown>;
  });
  const server = Bun.serve({unix:join(dir,"endpoint"), fetch(req, server) { server.timeout(req, 0); return adapter.respond(req); }});
  try {
    snapshot(task.base,ws);
    if (checked && probe) {
      writeFileSync(join(ws,"probe.ts"),"export default false;");
      writeFileSync(join(ws,"repro.ts"),'import ready from "./probe.ts"; if (!ready) throw Error("not ready");');
    } else writeFileSync(join(ws,"repro.ts"),script(task,false));
    const before = inventory(ws);
    mkdirSync(join(dir,"home"));
    writeFileSync(join(dir,"home/models.json"),JSON.stringify({providers:{localtest:{
      baseUrl:endpoint+"/v1",api:"openai-completions",apiKey:"offline",models:[
        {id:model,name:model,reasoning:false,input:["text"],contextWindow:16384,maxTokens:768}],
    }}}));
    const argv = box(client,model,dir,probe ? "Reply only with ready." : prompt(task,ws),timing);
    const p = Bun.spawn(["timeout","-k","5",String(probe ? 60 : capSeconds),...argv],{
      stdin:"ignore",stdout:"ignore",stderr:"pipe",env:{PATH:"/usr/bin:/bin"},
    });
    const [code,err] = await Promise.all([p.exited,new Response(p.stderr).text()]);
    const elapsed = Math.round((Date.now()-start)/1000);
    const progress = client === "tack" ? tackProgress(ws, start) : undefined;
    if (probe) {
      const expectedChecks = timing === "edit-and-final" ? 3 : 2;
      if (!adapter.answers || code || (checked && (progress?.checks !== expectedChecks || progress.failedChecks !== 1 ||
          progress.blockedChecks || progress.firstChangeTurn !== 2))) {
        console.log("probe",client,code,adapter.attempts,err.slice(-500).replaceAll(/[^ -~]/g," "));
        return false;
      }
      console.log("probe",client,"ok");
      return true;
    }
    const after = inventory(ws);
    const changes = diff(before,after,task.scope);
    const ready = adapter.attempts > 0 && !adapter.error && (adapter.answers > 0 || adapter.invalid > 0)
      && (!checked || progress?.blockedChecks === 0);
    const passed = ready && changes.changed.length > 0 && !changes.changed.includes("repro.ts") && await grade(task,ws,after);
    const row: Measurement = {suiteVersion:SUITE_VERSION,client,task:task.id,completed:code===0,requests:adapter.attempts,corrections:adapter.corrected,
      invalid:adapter.invalid,changed:changes.changed.length>0,seconds:elapsed,timedOut:code===124,
      result:!ready ? "unavailable" : passed ? "pass" : "fail"};
    console.log("CHECK "+JSON.stringify({ ...row, checked, timing, progress }));
    return ready;
  } finally {
    abort.abort();
    server.stop(true);
    rmSync(dir,{recursive:true,force:true});
  }
}

async function main() {
  const [model, mode, part="0", count="1"] = Bun.argv.slice(2);
  if (!model || !["probe","sample","run"].includes(mode ?? "") || process.platform !== "linux") {
    throw Error("Expected a model and probe, sample or run on a Linux sandbox host");
  }
  const size = Number(count), index = Number(part);
  if (!Number.isInteger(size) || !Number.isInteger(index) || index < 0 || index >= size || size > TASKS.length) throw Error("Invalid partition");
  const check = await isolatedCommand(ROOT,[process.execPath,"--no-install","-e","console.log(1)"],10000);
  if (check.exitCode !== 0 || check.stdout.trim() !== "1") throw Error("Grader sandbox preflight failed");
  let complete = true;
  const selected = process.env.BENCH_TACK_ONLY === "true" ? ["tack"] as const : clients;
  const timing = process.env.BENCH_VISIBLE_CHECK ?? "off";
  if (timing !== "off" && timing !== "final" && timing !== "edit-and-final") throw Error("Invalid BENCH_VISIBLE_CHECK");
  if (timing !== "off" && selected.length !== 1) throw Error("BENCH_VISIBLE_CHECK requires BENCH_TACK_ONLY");
  for (const [i,task] of TASKS.entries()) {
    if (mode !== "run" ? i !== 1 : i%size !== index) continue;
    for (let j=0; j<selected.length; j++) {
      const client = selected[(i+j)%selected.length]!;
      if (!await trial(task,client,model,mode === "probe",timing)) complete = false;
    }
  }
  if (!complete) throw Error("Incomplete comparison");
}
if (import.meta.main) await main();
