import { expect, test } from "bun:test";
import { checkedReply, decode, InvalidCall } from "../eval/bugs/tool-calls.ts";
import { TrialBridge, MAX_REQUESTS } from "../eval/bugs/bridge.ts";
import { tackProgress } from "../eval/bugs/progress.ts";
import { command } from "../eval/bugs/compare.ts";
import { applyChunk, finishResponse } from "../src/providers/chat-completions.ts";
import { parseResponse } from "../src/providers/responses.ts";
import { serveMock } from "./mock-transport.ts";
import { fixtureSandbox } from "./host.ts";
import { outcomeOf, readLog, runCli, tmpWorkspace } from "./helpers.ts";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CLIENTS, summarizeMatched, type Measurement } from "../eval/bugs/results.ts";

const tools = [{ name: "edit", parameters: { type: "object", properties: {
  path: { type: "string" }, new_text: { type: "string" },
}, required: ["path", "new_text"], additionalProperties: false } }];
const good = { name: "edit", arguments: { path: "src.ts", new_text: "" } };
const tag = (body: string) => "<tool_call>" + body + "</tool_call>";
const broken = tag('{"name":"edit","arguments":{"path":"src.ts"}');

test("malformed text calls receive one correction and never masquerade as a final answer", async () => {
  const received: (string | undefined)[] = [];
  const value = await checkedReply(async feedback => {
    received.push(feedback);
    return { content: feedback ? tag(JSON.stringify(good)) : broken };
  }, msg => decode(msg, tools));
  expect(received).toHaveLength(2);
  expect(received[1]).toContain("No tools ran");
  expect(decode(value, tools).calls).toEqual([good]);
  expect(decode({ content: "done" }, tools)).toEqual({ content: "done", calls: [] });
});

test("a mixed batch is rejected atomically and a second error is terminal", async () => {
  let attempts = 0;
  const delivered: unknown[] = [];
  const run = async () => {
    const msg = await checkedReply(async () => {
      attempts++;
      return { content: tag(JSON.stringify(good)) + broken };
    }, value => decode(value, tools));
    delivered.push(...decode(msg, tools).calls);
  };
  await expect(run()).rejects.toThrow(InvalidCall);
  expect(attempts).toBe(2);
  expect(delivered).toHaveLength(0);
});

test("reject ambiguous, unknown and incomplete calls instead of executing a guessed edit", () => {
  for (const content of ["<tool_call>{", "Example: " + tag(JSON.stringify(good)), tag("null")]) {
    expect(() => decode({ content }, tools)).toThrow(InvalidCall);
  }
  for (const args of [null, [], "{", {}, {path:"src.ts"}, {path:3,new_text:"x"}, {...good.arguments, typo:true}]) {
    expect(() => decode({ tool_calls: [{ function: { name:"edit", arguments:args } }] }, tools)).toThrow(InvalidCall);
  }
  expect(() => decode({ tool_calls: [{ ...good, name:"other" }] }, tools)).toThrow(InvalidCall);
  expect(decode({tool_calls:[{function:{name:"edit",arguments:JSON.stringify(good.arguments)}}]},tools).calls).toEqual([good]);
});

test("transport failures never consume a formatting retry", async () => {
  let attempts = 0;
  await expect(checkedReply(async () => { attempts++; throw Error("offline"); }, () => {})).rejects.toThrow("offline");
  expect(attempts).toBe(1);
});


function request(route = "chat/completions") {
  const body = route === "responses"
    ? {input:[{role:"user",content:[{type:"input_text",text:"fix"}]}],tools:[{type:"function",...tools[0]}]}
    : {messages:[{role:"user",content:"fix"}],tools:route === "messages"
      ? [{name:"edit",input_schema:tools[0]!.parameters}] : [{type:"function",function:tools[0]}]};
  return new Request("http://localhost/v1/"+route,{method:"POST",body:JSON.stringify(body)});
}
async function events(r: Response) {
  expect(r.status).toBe(200);
  return (await r.text()).split("\n").filter(l=>l.startsWith("data: {")).map(l=>JSON.parse(l.slice(6)));
}

test("Tack and Pi receive complete corrected arguments with combined request accounting", async () => {
  let n = 0;
  const bridge = new TrialBridge("fixture",async body => {
    n++;
    if (n===2) expect(body.messages.at(-1).content).toContain("No tools ran");
    return {message: {content:n===1 ? broken : tag(JSON.stringify(good))},prompt_eval_count:18,eval_count:4};
  });
  const state: Parameters<typeof applyChunk>[0] = {text:"",reasoning:"",calls:new Map(),finish:null,usage:null};
  for (const e of await events(await bridge.respond(request()))) applyChunk(state,e);
  const out=finishResponse(state);
  expect(out.toolCalls).toHaveLength(1);
  expect(out.toolCalls[0]).toMatchObject(good);
  expect(out.usage.inputTokens).toBe(36);
  expect(out.usage.outputTokens).toBe(8);
  expect(bridge.corrected).toBe(1);
});

test("Messages and Responses preserve exactly one validated tool call", async () => {
  const bridge = new TrialBridge("fixture",async () => ({message:{tool_calls:[{function:good}]}}));
  const blocks = await events(await bridge.respond(request("messages")));
  expect(blocks.filter(e=>e.type==="content_block_start")).toHaveLength(1);
  expect(blocks[1].content_block.name).toBe("edit");
  expect(JSON.parse(blocks[2].delta.partial_json)).toEqual(good.arguments);
  const responses = await events(await bridge.respond(request("responses")));
  const parsed = parseResponse(responses.at(-1).response);
  expect(parsed.toolCalls).toHaveLength(1);
  expect(parsed.toolCalls[0]).toMatchObject(good);
});

test("correction attempts count against the same cap as ordinary requests", async () => {
  let n=0;
  const bridge=new TrialBridge("fixture",async () => ({message:{content:++n===MAX_REQUESTS ? broken : "done"}}));
  for (let i=1; i<MAX_REQUESTS; i++) expect((await bridge.respond(request())).ok).toBe(true);
  expect((await bridge.respond(request())).ok).toBe(false);
  expect((await bridge.respond(request())).ok).toBe(false);
  expect(n).toBe(MAX_REQUESTS);
  expect(bridge.exhausted).toBe(true);
  expect(bridge.error).toBe("");
});

test("backend parsing errors get one retry, and a malformed retry closes the trial", async () => {
  let attempts=0;
  const bridge = new TrialBridge("fixture",async () => {
    attempts++;
    if (attempts===1) throw new InvalidCall("Unparseable tool call");
    return {message:{content:broken}};
  });
  expect((await bridge.respond(request())).status).toBe(400);
  expect((await bridge.respond(request())).status).toBe(400);
  expect(attempts).toBe(2);
  expect(bridge.invalid).toBe(1);
  expect(bridge.answers).toBe(0);
});


test("a broken local-model edit is corrected before Tack executes it exactly once", async () => {
  const ws=tmpWorkspace();
  const target=join(ws,"src.ts");
  writeFileSync(target,"before");
  let n=0;
  const bridge=new TrialBridge("local",async body => {
    n++;
    if (n===1) return {message:{content:broken}};
    if (n===2) {
      expect(readFileSync(target,"utf8")).toBe("before");
      expect(body.messages.at(-1).content).toContain("No tools ran");
      return {message:{content:tag(JSON.stringify({name:"edit",arguments:{
        path:"src.ts",old_text:"before",new_text:"after",
      }}))}};
    }
    return {message:{content:"Done"}};
  });
  const server=serveMock({fetch:r=>bridge.respond(r)});
  try {
    const o=outcomeOf(await runCli([...fixtureSandbox,"--no-shell","--json","--provider","openai-compatible",
      "--model","local","--base-url",server.url+"/v1","-w",ws,"Patch src.ts"],{},ws));
    expect(o.reason).toBe("completed");
    expect(readFileSync(target,"utf8")).toBe("after");
    expect(readLog(o.log).filter(e=>e.event==="tool_exec")).toHaveLength(1);
    expect(bridge.corrected).toBe(1);
    expect(bridge.attempts).toBe(3);
  } finally {server.stop();}
},30000);


test("the CLI can retry a rejected patch within budget and only reports numeric progress", async () => {
  const ws = tmpWorkspace();
  const path = "target.ts";
  const file = join(ws, path);
  const original = "  first\n  second\n";
  writeFileSync(file, original);
  const start = Date.now();
  const seen: string[] = [];
  const bridge = new TrialBridge("local", async body => {
    seen.push(body.messages.slice(-2).map((m: any) => m.content).join("\n"));
    const call = (name: string, args: object) => ({message: {tool_calls: [{function:{name, arguments:args}}]}});
    switch (seen.length) {
      case 1: return call("read", {path,offset:1,limit:2});
      case 2: return call("edit", {path,old_text:"first\nsecond",new_text:"changed"});
      case 3: return call("edit", {path,old_text:"  first",new_text:"  first"});
      default: return call("edit", {path,old_text:original,new_text:"  changed\n"});
    }
  });
  const server = serveMock({fetch:req => bridge.respond(req)});
  try {
    const o = outcomeOf(await runCli([...fixtureSandbox,"--no-shell","--no-cut","--json","--max-turns","4",
      "--provider","openai-compatible","--model","local","--base-url",server.url+"/v1","-w",ws,"Patch target.ts"],{},ws));
    expect(o.reason).toBe("max_turns");
    expect(bridge.attempts).toBe(4);
    expect(seen[2]).toContain('old_text="  first\\n  second"');
    expect(seen[3]).toContain("Unchanged");
    expect(seen[3]).toContain("One model turn remains");
    expect(readFileSync(file,"utf8")).toBe("  changed\n");
    expect(tackProgress(ws,start)).toEqual({reads:1, edits:3, rejected:1, unchanged:1, checks:0, failedChecks:0, blockedChecks:0,
      editChecks:0, firstChangeTurn:4, firstChangeMs:expect.any(Number)});
  } finally { server.stop(); }
}, 30000);

test("progress reporting ignores a workspace link even when the target looks like a run", () => {
  const ws = tmpWorkspace();
  const outside = tmpWorkspace();
  const log = join(outside, "runs", "other", "log");
  mkdirSync(log,{recursive:true});
  writeFileSync(join(log, "execution.log.jsonl"), "");
  symlinkSync(outside, join(ws, ".harness"));
  expect(tackProgress(ws, 0)).toBeNull();
});

test("a visible check pins only the public reproducer and preserves limits and user input", () => {
  const issue = "fix an issue";
  const plain = command("tack","m",issue);
  const checked = command("tack","m",issue,"final");
  const early = command("tack","m",issue,"edit-and-final");
  expect(early.filter(x=>x!=="--check-after-edit")).toEqual(checked);
  expect(early).toContain("--check-after-edit");
  expect(checked.slice(0,checked.indexOf("--sandbox"))).toEqual(plain.slice(0,plain.indexOf("--sandbox")));
  expect(checked.slice(checked.indexOf("--sandbox"))).toEqual(["--sandbox","workspace",
    "--check","bun --no-install repro.ts","--check-file","repro.ts","--",issue]);
  expect(checked).toContain("--no-shell");
  expect(checked).not.toContain("--network");
  expect(plain).not.toContain("--check");
  expect(() => command("pi","m",issue,"final")).toThrow("standalone");
});

test("comparison excludes all clients for an unavailable task and rejects duplicates", () => {
  const rows = CLIENTS.map((client): Measurement => ({
    client,task:"first",result:client==="tack"?"pass":"fail",completed:true,changed:true,requests:2,
    corrections:0,invalid:0,seconds:9,timedOut:false,
  }));
  const missing = rows.map((row): Measurement => ({...row,task:"second",result:row.client==="pi"?"unavailable":"pass"}));
  const partial = summarizeMatched([...rows,...missing],["first","second"]);
  expect(partial.comparison).toBe("inconclusive");
  expect(partial.matched).toBe(1);
  expect(partial.excluded).toEqual(["second"]);
  expect(partial.clients.map(c=>c.passed)).toEqual([1,0,0,0]);
  expect(summarizeMatched(rows,["first"]).comparison).toBe("complete");
  expect(summarizeMatched(rows,["first"]).suiteVersion).toBe(1);
  expect(summarizeMatched(rows.map(r=>({...r,suiteVersion:2})),["first"]).suiteVersion).toBe(2);
  expect(()=>summarizeMatched(rows.map((r,i)=>i ? r : {...r,suiteVersion:2}),["first"])).toThrow("Mixed");
  expect(() => summarizeMatched(rows.map(r=>({...r,checked:r.client==="tack"})),["first"])).toThrow("standalone");
  expect(() => summarizeMatched([...rows,rows[0]!],["first"])).toThrow("Duplicate");
});
