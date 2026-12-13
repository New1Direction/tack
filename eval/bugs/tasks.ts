/** Each public reproducer must fail on the named revision. The extra assertions stay out of the trial workspace. */
export const SUITE_VERSION = 2;
const edits = ["aae80019e39474e35533eb5b2ee0737c1eac369e", "1a753d1df8ab97584e23889695e71c74e7a3496b"] as const;
const evals = [edits[1], "b7427fa905e96f64cb58b348744c906cf72511a7"] as const;
const config = ["4076e784394d47532fce403648fae6dcaa7d00f6", "d2f364b40aacf24c8df780e7442ac3c55809c698"] as const;
const review = ["efe88b7f2cf435e62cade502b226a71810e6d453", "checkout"] as const;

export interface Bug {
  id: string;
  base: string;
  reference: string;
  scope: string[];
  issue: string;
  repro: string;
  extra: string;
}

const bug = ([base, reference]: readonly [string, string], id: string, paths: string, issue: string,
  repro: string, extra: string): Bug => ({ base, reference, id, scope: paths.split(" "), issue, repro, extra });

// Reusing an ID tests a different bug from shortening a result or branching.
// The reused-id case opts in explicitly, even when log sequences differ.
const transcript = `
import { Transcript } from "./src/transcript.ts";
import { applyCuts, largestBlocks, cutCommand } from "./src/cut.ts";
import { runNote } from "./src/run-note.ts";
const path = join(ws, "transcript.md"), t = new Transcript(path, "task", ws);
let call = 0;
function add(seq, content, arg = "a", id = "call-" + ++call) {
  t.appendAssistant("", [{id,name:"read",arguments:{path:arg}}]);
  t.appendResults([{tool_call_id:id,name:"read",content,log_seq:seq,is_error:false}],"meter");
}
const body = () => readFileSync(path,"utf8");
`;
const responses = 'import { parseResponse as parse } from "./src/providers/responses.ts";\n';
const evalApi = 'import * as api from "./eval/cut.ts";\n';

export const TASKS: Bug[] = [
  bug(edits, "empty-edit", "src/tools.ts", "An empty old_text should mean whole-file replacement, including a new file. Keep exact-match patch rules.",
    `import { FileTools } from "./src/tools.ts";
const files = new FileTools(ws);
const edit = (old_text,new_text) => files.fileCall("edit", {path:"out",old_text,new_text});
await edit("", "one");
assert.equal(readFileSync(join(ws,"out"),"utf8"),"one");`,
    `await edit("", "two two");
assert.throws(() => edit("two","no"));
await edit("two two", "");
assert.equal(readFileSync(join(ws,"out"),"utf8"),"");`),

  bug(edits, "cache-accounting", "src/providers/responses.ts src/types.ts", "Responses counts cache writes twice. Split input into uncached, read and written tokens.",
    responses + `const usage = (total, read, written) => parse({usage:{input_tokens: total,input_tokens_details:{cached_tokens:read,cache_write_tokens:written}}}).usage;
assert.equal(usage(100, 20, 15).inputTokens, 65);`,
    `assert.equal(usage(20,0,20).cacheWriteTokens,20);
assert.equal(usage(120,60,60).cacheReadTokens,60);
assert.equal(usage(120,60).inputTokens,60);`),

  bug(edits, "missing-cache", "src/providers/responses.ts src/types.ts", "Report both Responses cache counters (cached_tokens and cache_write_tokens) in reportedCache. Preserve missing values as null, distinct from an explicit zero.",
    responses + `const get = details => parse({usage:{input_tokens_details:details}}).reportedCache;
assert.equal(get({}).cached_tokens,null);`,
    `assert.deepEqual(get({cached_tokens:0}),{cached_tokens:0,cache_write_tokens:null});
assert.deepEqual(get({cache_write_tokens:13}),{cached_tokens:null,cache_write_tokens:13});
assert.deepEqual(get({cached_tokens:17,cache_write_tokens:0}),{cached_tokens:17,cache_write_tokens:0});`),

  bug(edits, "cache-price", "src/pricing.ts", "GPT-6.2 Sol, GPT-6.2 Astra and GPT-6 Sol cache writes are incorrectly free. Apply 1.25 times the ordinary input rate including the long-context tier.",
    `import {estimateCostUsd as cost} from "./src/pricing.ts";
const bill = (model,n) => cost(model,{inputTokens:0,cacheWriteTokens:n,cacheReadTokens:0,outputTokens:0});
assert.equal(bill("gpt-6.2-sol",100000),0.25);`,
    `assert.equal(bill("gpt-6.2-sol",400000),2);
assert.equal(bill("gpt-6.2-astra",100000),1);
assert.equal(bill("gpt-6-sol",100000),0.25);`),

  bug(evals, "cache-key", "src/providers/responses.ts src/providers/index.ts src/index.ts", "Responses requests lose their run affinity. Use the constructor's options.cacheKey as prompt_cache_key on every request.",
    `import {ResponsesProvider} from "./src/providers/responses.ts";
const sent = [];
globalThis.fetch = async (_, init) => {
  sent.push(JSON.parse(init.body).prompt_cache_key);
  return new Response('data: {"type":"response.completed","response":{"status":"completed"}}\\n\\n');
};
const provider = cacheKey => new ResponsesProvider("openai-api","mock",{token:async()=>"mock"},{cacheKey},"https://example.invalid");
const p = provider("first");
await p.call("test",[],[]);
assert.equal(sent[0],"first");`,
    `await p.call("test",[],[]);
await provider("second").call("test",[],[]);
assert.deepEqual(sent,["first","first","second"]);`),

  bug(evals, "pass-rate", "eval/cut.ts", "Eval pass rates count interrupted and limited trials as failures. Export classifyOutcome and outcomeCounts. Exclude these cases from the scored denominator and return a null pass_rate when no trials were scored.",
    evalApi + `assert.equal(api.classifyOutcome("max_cost",false),"limit");
assert.equal(api.classifyOutcome("interrupted",true),"aborted");`,
    `for (const reason of ["max_time","max_turns"]) assert.equal(api.classifyOutcome(reason,true),"limit");
const rate = (...xs) => api.outcomeCounts(xs.map(outcome=>({outcome}))).pass_rate;
assert.equal(rate("limit","aborted"),null);
assert.equal(rate("fail","limit","pass"),0.5);`),

  bug(evals, "eval-budget", "eval/cut.ts", "The eval runner ignores the model and budget arguments. Export parseEvalArgs with provider, model and positive finite maxCost.",
    evalApi + `const parse = (...args) => api.parseEvalArgs(args);
assert.equal(parse("--max-cost","1.5").maxCost,1.5);`,
    `for (const v of ["-3","0","NaN","Infinity"]) assert.throws(()=>parse("--max-cost="+v));
const a = parse("--provider","openai-api","--model","custom");
assert.equal(a.model,"custom");
assert.equal(a.provider,"openai-api");`),

  bug(evals, "mixed-trials", "eval/cut.ts", "Resuming an evaluation must reject mismatched provider, model or cost cap. Export writeConfig and assertSameConfig for the eval root. Refuse to overwrite an existing configuration.",
    evalApi + `const original = {model:"m",provider:"openai-api",max_cost:2};
api.writeConfig(ws,original);
api.assertSameConfig(ws,original);
assert.throws(()=>api.assertSameConfig(ws,{...original,model:"new"}));`,
    `for (const change of [{provider:"claude-api"},{max_cost:3}]) assert.throws(()=>api.assertSameConfig(ws,{...original,...change}));
assert.throws(()=>api.writeConfig(ws,original));`),

  bug(config, "config-home", "src/paths.ts", "Config resolution still uses the previous product name. Resolve configDir() from the current environment on every call. Use TACK_CONFIG_DIR first, then XDG_CONFIG_HOME/tack, then HOME/.config/tack.",
    `import { configDir } from "./src/paths.ts";
delete process.env.TACK_CONFIG_DIR;
process.env.XDG_CONFIG_HOME = ws;
assert.equal(configDir(),join(ws,"tack"));`,
    `process.env.TACK_CONFIG_DIR = join(ws,"special");
assert.equal(configDir(),join(ws,"special"));
delete process.env.TACK_CONFIG_DIR;
assert.equal(configDir(),join(ws,"tack"));
delete process.env.XDG_CONFIG_HOME;
process.env.HOME=ws;
assert.equal(configDir(),join(ws,".config","tack"));`),

  bug(config, "turn-estimate", "src/turns-left.ts src/index.ts", "Fixed ten-turn estimates overvalue cuts. Implement estimateTurnsLeft(soFar, pastTotals) in src/turns-left.ts using the lower of soFar and median remaining turns. Finished histories contribute zero. With no history use soFar.",
    `assert.ok(await Bun.file("src/turns-left.ts").exists(), "missing adaptive estimator");
const {estimateTurnsLeft: left} = await import("./src/turns-left.ts");
assert.equal(left(3,[4,6,2]),1);`,
    `assert.equal(left(8,[1,2,100]),0);
assert.equal(left(5,[6,8]),2);
assert.equal(left(3,[]),3);
assert.equal(left(4,[70,80]),4);`),

  bug(review, "missing-pairs", "eval/pilot-decision.ts eval/context-pilot/run.ts eval/reading-pilot/run.ts", "Both pilots label absent trials failures. Require exactly five distinct complete pairs and preserve the decision rule on complete data.",
    `import {decide as code} from "./eval/context-pilot/run.ts";
import {decide as read} from "./eval/reading-pilot/run.ts";
const controls = [0,1,2,3,4].map(i=>({arm:"control",pass:true,task:String(i)}));
const full = controls.map(t=>({...t,arm:"nomgmt"}));
assert.match(code([...controls,...full.slice(0,3)]),/inconclusive/);`,
    `for (const decide of [code,read]) {
  assert.match(decide(full),/inconclusive/);
  assert.match(decide([...controls,...full,...full]),/inconclusive/);
  assert.match(decide([...controls,...full]),/harder/);
  assert.match(decide([...controls,...full.map((t,i)=>({...t,pass:i<3}))]),/step 2/);
}`),

  bug(review, "spaced-note", "src/run-note.ts", "Compaction fails to preserve a run note if a workspace or skills path contains spaces.",
    `import {runNote, isRunNoteBlock as valid} from "./src/run-note.ts";
const note = (...paths) => "note: "+runNote("id-42",...paths);
assert.ok(valid(note("/with spaces/log","/with spaces/transcript")));`,
    `assert.ok(valid(note("/log","/transcript","/my skills")));
assert.ok(valid(note("/log","/transcript")));
assert.ok(!valid("note: run id-42: execution log /x"));`),

  bug(review, "short-result", "src/cut.ts", "Replacing short results with a pointer can increase context. Exclude nonshrinking results from suggestions and edits.",
    transcript + `add(3,"OK");
assert.deepEqual(applyCuts(path,["r3"]),[]);`,
    `add(4,"x".repeat(200));
assert.deepEqual(largestBlocks(path,10).map(b=>b.id),["r4"]);
assert.deepEqual(applyCuts(path,["r4"]),["r4"]);
assert.ok(body().includes("OK"));
assert.ok(!body().includes("x".repeat(200)));
assert.deepEqual(applyCuts(path,["r4"]),[]);`),

  bug(review, "reused-id", "src/cut.ts src/transcript.ts", "Repeated provider call IDs merge distinct results. Associate each call with its own log sequence, even in the same run.",
    transcript + `add(3,"first".repeat(40),"a","again");
add(6,"second".repeat(40),"a","again");
const ids = cutCommand(["--list"],{TACK_TRANSCRIPT:path}).trim().split("\\n").slice(1).map(x=>x.split("\\t")[0]);
assert.deepEqual(ids,["c3","r3","c6","r6"]);`,
    `applyCuts(path,["r3"]);
assert.ok(body().includes("second".repeat(40)));
assert.ok(!body().includes("first".repeat(40)));`),

  bug(review, "log-pages", "src/tools.ts src/index.ts", "Read an execution.log.jsonl entry with offset=seq, limit=1. Return a header, then a lossless page within the 20,000 character response limit. Follow next_column using column, without leaking the next entry.",
    `import {FileTools} from "./src/tools.ts";
const files = new FileTools(ws);
const line = "🍃".repeat(15000)+"tail";
writeFileSync(join(ws,"execution.log.jsonl"),"one\\n"+line+"\\nthree\\n");
const page = column => files.fileCall("read",{path:"execution.log.jsonl",offset:2,limit:1,column});
assert.match(await page(1),/next_column=\\d+/);`,
    `let col = 1, result = "";
for(let i=0;i<10;i++) {
  const text=await page(col);
  assert.ok(text.length<=20000);
  const [header,data]=text.split("\\n");
  result+=data;
  const next=/next_column=(\\d+)/.exec(header);
  if(!next)break;
  col=Number(next[1]);
}
assert.ok(result===line);`),

  bug(review, "byte-savings", "src/cut.ts", "Cut estimates ignore UTF-8 and pointer costs. For both call arguments and results, use the actual reduction in transcript bytes rounded up at four bytes per token.",
    transcript + `add(4,"字".repeat(200),"é".repeat(100));
const suggestions = largestBlocks(path,10);
function verify(id) {
  const estimate = suggestions.find(b=>b.id===id).removedTokens;
  const before = t.bytes();
  applyCuts(path,[id]);
  assert.equal(estimate,Math.ceil((before-t.bytes())/4));
}
verify("r4");`, `verify("c4");`),

  bug(review, "gemini-block", "src/providers/gemini.ts src/types.ts", "Distinguish Gemini safety refusals from generic incomplete replies, including prompt blocks with no candidate.",
    `import {applyGeminiChunk,geminiResponse} from "./src/providers/gemini.ts";
const reason = chunk => { const s={parts:[],finish:null,usage:null}; applyGeminiChunk(s,chunk); return geminiResponse(s).stopReason };
const finish = finishReason => reason({candidates:[{finishReason}]});
assert.equal(finish("SAFETY"),"refusal");`,
    `assert.equal(reason({promptFeedback:{blockReason:"BLOCKLIST"}}),"refusal");
assert.equal(finish("STOP"),"end");
assert.equal(finish("MAX_TOKENS"),"max_tokens");`),

  bug(review, "response-refusal", "src/providers/responses.ts src/types.ts", "OpenAI Responses can report completed while returning a refusal content part. Preserve the refusal text and return stopReason refusal, including content filtering.",
    responses + `const reply = part => parse({status:"completed",output:[{type:"message",content:[part]}]});
const r = reply({type:"refusal",refusal:"declined"});
assert.equal(r.stopReason,"refusal");`,
    `assert.equal(r.text,"declined");
assert.equal(reply({type:"output_text",text:"hello"}).stopReason,"end");
assert.equal(parse({status:"incomplete",incomplete_details:{reason:"content_filter"}}).stopReason,"refusal");`),

  bug(review, "stream-refusal", "src/providers/chat-completions.ts src/types.ts", "Chat Completions drops streamed refusal deltas. Join them, return stopReason refusal even on stop, and handle content_filter.",
    `import {applyChunk,finishResponse} from "./src/providers/chat-completions.ts";
function complete(parts,finish_reason){
  const state={text:"",reasoning:"",calls:new Map(),finish:null,usage:null};
  for(const delta of parts) applyChunk(state,{choices:[{delta}]});
  applyChunk(state,{choices:[{finish_reason}]});
  return finishResponse(state);
}
const r=complete([{refusal:"no "},{refusal:"thanks"}],"stop");
assert.equal(r.stopReason,"refusal");`,
    `assert.equal(r.text,"no thanks");
assert.equal(complete([],"content_filter").stopReason,"refusal");
assert.equal(complete([{content:"ok"}],"stop").stopReason,"end");`),

  bug(review, "branch-collision", "src/cut.ts src/session.ts src/run-note.ts src/transcript.ts", "On resume two runs can have r3. Keep r3 for the current run, r3@parent for the earlier one. Support call and result references in parseBranchPoint and cutAtTurn(body, seq, currentRun). Reject unknown runs.",
    transcript + `import {parseBranchPoint,cutAtTurn} from "./src/session.ts";
t.appendNotes([runNote("parent","/p/log","/p/transcript")]);
add(3,"parent result");
t.appendNotes([runNote("child","/c/log","/c/transcript")]);
add(3,"child result");
const branch = ref => cutAtTurn(body(),parseBranchPoint(ref),"child");
assert.ok(branch("r3").includes("child result"));`,
    `assert.ok(branch("r3@parent").includes("parent result"));
assert.ok(!branch("c3@parent").includes("child result"));
assert.throws(()=>branch("r3@missing"));`),
];

export function script(task: Bug, hidden: boolean) {
  return `import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
const ws = mkdtempSync(join(tmpdir(), "tack-bug-"));
${task.repro}
${hidden ? task.extra : ""}
console.log("PASS ${task.id}");
`;
}
