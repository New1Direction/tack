import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { contextBudget, ContextLimit, estimateRequest, fitRequest, isOverflow } from "../src/context-window.ts";
import { parseAccountModels } from "../src/providers/account-models.ts";
import { HttpError } from "../src/providers/http.ts";
import { sanitize } from "../src/transcript.ts";
import type { Message } from "../src/types.ts";
import { outcomeOf, readLog, runCli, tmpWorkspace } from "./helpers.ts";
import { fixtureSandbox } from "./host.ts";
import { responsesServer } from "./mock-apis.ts";
import { serveMock } from "./mock-transport.ts";

const user = (text: string): Message => ({role:"user",content:[{type:"text",text}]});
const round = (id: string, text: string): Message[] => [
  {role:"assistant", content:[], toolCalls:[{id, name:"read", arguments:{path:id}}]},
  {role:"user", content:[], toolResults:[{name:"read", tool_call_id:id, content:text, is_error:false}]},
];

test("context limits follow the selected model and reserve output and overhead", () => {
  const entries = parseAccountModels({models:[{visibility:"list",slug:"example",context_window:8192}]}, "chatgpt-sub");
  expect(contextBudget("chatgpt-sub","example",1024,undefined,entries[0]?.contextWindow)).toEqual({window:8192,output:1024,input:6348});
  expect(contextBudget("openrouter","openai/gpt-5.4",100).window).toBeGreaterThan(128000);
  expect(contextBudget("openrouter","openai/gpt-5.4",100,10000,12345).input).toBe(8900);
  expect(() => contextBudget("custom","x",1000,1000)).toThrow(ContextLimit);
  expect(isOverflow(new HttpError(400,"context_length_exceeded","api"))).toBe(true);
  expect(isOverflow(new HttpError(401,"context_length_exceeded","api"))).toBe(false);
  expect(isOverflow(new HttpError(400,"invalid tools","api"))).toBe(false);
});

test("an unchanged request keeps raw reasoning, images and tool schemas count against the budget", () => {
  const messages = [user("Pinned"), ...round("id","ok")];
  messages[1]!.providerOutput = [{encrypted_content:"opaque".repeat(500)}];
  const usage = estimateRequest("system",messages,[]);
  expect(usage).toBeGreaterThan(1000);
  expect(fitRequest("system",messages,[],usage).messages).toBe(messages);
  expect(fitRequest("system",messages,[],usage-1).messages[1]?.providerOutput).toBeUndefined();
  expect(estimateRequest("system",messages,[{name:"read",description:"tool",input_schema:{}}])).toBeGreaterThan(usage);
  messages[0]!.content.push({type:"image",mediaType:"image/png",base64:"AA",path:"image.png"});
  expect(estimateRequest("system",messages,[])).toBeGreaterThan(usage+1000);
});

test("long sessions retain the task, latest request, current run and paired tools without touching history", () => {
  const messages: Message[] = [user("Pinned"), {role:"assistant",content:[{type:"text",text:"done"}]}, user("Latest instructions")];
  messages[2]!.content.push({type:"text", text:"[meter]\nnote: run newest: execution log /tmp/log; transcript /tmp/transcript"});
  for (let i=0;i<250;i++) messages.push(...round(String(i),"result ".repeat(200)));
  const before = JSON.stringify(messages);
  const view = fitRequest("system",messages,[],2600);
  expect(view.omitted).toBeGreaterThan(240);
  expect(view.after).toBeLessThanOrEqual(2600);
  for (const text of ["Pinned","Latest instructions","run newest"]) expect(JSON.stringify(view.messages[0])).toContain(text);
  expect(view.messages.at(-1)?.toolResults?.[0]?.tool_call_id).toBe("249");
  expect(sanitize(view.messages)).toEqual(view.messages);
  expect(JSON.stringify(messages)).toBe(before);
});

test("a signed call stays intact when earlier rounds are omitted", () => {
  const messages = [user("task"), ...round("large", "x".repeat(5000)), ...round("latest", "ok")];
  const signed = [{ type: "gemini_model_parts", parts: [{ thoughtSignature: "signature" }] }];
  messages[3]!.providerOutput = signed;
  const view = fitRequest("system", messages, [], 800);
  expect(view.omitted).toBe(1);
  expect(view.messages[1]!.providerOutput).toEqual(signed);
});

test("a huge final assistant reply can be left out before the next user message", () => {
  const prior: Message = { role: "assistant", content: [{ type: "text", text: "x".repeat(30000) }] };
  const view = fitRequest("system", [user("pinned"), prior, user("next request")], [], 900);
  expect(view.after).toBeLessThanOrEqual(900);
  expect(view.omitted).toBe(1);
  expect(view.messages).toHaveLength(1);
  expect(view.messages[0]!.content).toContainEqual({ type: "text", text: "next request" });
});

test("an oversized latest batch is shortened without slicing the pinned task or dropping call IDs", () => {
  const pair = round("a","first"+"🙂".repeat(10000)+"last");
  for (const id of ["b","c"]) {
    const extra = round(id,"text".repeat(20000));
    pair[0]!.toolCalls!.push(...extra[0]!.toolCalls!);
    pair[1]!.toolResults!.push(...extra[1]!.toolResults!);
  }
  const view = fitRequest("system",[user("keep"),...pair],[],1800);
  expect(view.after).toBeLessThanOrEqual(1800);
  expect(view.shortened).toBe(3);
  expect(view.messages.at(-1)?.toolResults?.map(r=>r.tool_call_id)).toEqual(["a","b","c"]);
  expect(view.messages.at(-1)?.toolResults?.[0]?.content).toMatch(/^first.*shortened.*last$/s);
  expect(view.messages.at(-1)?.toolResults?.[0]?.content).not.toContain("\uFFFD");
  expect(() => fitRequest("system",[user("x".repeat(5000))],[],900)).toThrow(ContextLimit);
});

const run = (ws: string, url: string, args: string[], task="Read the files") =>
  runCli([...fixtureSandbox,"--json","--provider","openai-api","-w",ws,...args,task],
    {OPENAI_API_KEY:"fixture",OPENAI_BASE_URL:url},ws);

test("preflight sees fresh tool output even when previous usage was tiny", async () => {
  const ws = tmpWorkspace();
  writeFileSync(join(ws,"file"),"full-line\n".repeat(1800));
  let turn = 0;
  const api = responsesServer({token:()=>true,usage:{input_tokens:1}, script:() => ++turn===1
    ? [{type:"function_call",call_id:"c",name:"read",arguments:JSON.stringify({path:"file",limit:2000})}]
    : [{type:"message",content:[{type:"output_text",text:"done"}]}]});
  try {
    const o = outcomeOf(await run(ws,api.url,["--context-window","6500","--max-tokens","500","--no-cut"]));
    expect(o.reason).toBe("completed");
    expect(JSON.stringify(api.rec.bodies[1])).toContain("shortened for context");
    expect(readFileSync(o.transcript,"utf8")).not.toContain("shortened for context");
    const event = readLog(o.log).find(e=>e.event==="context_window")!;
    expect(event.estimated_after).toBeLessThanOrEqual(event.input_limit);
    expect(api.rec.errors).toEqual([]);
    expect(turn).toBe(2);
  } finally { api.stop(); }
}, 30000);

test("oversized pinned input stops before sending a request", async () => {
  const ws=tmpWorkspace();
  let sent=0;
  const api=serveMock({fetch:async()=>{sent++;return new Response("unexpected",{status:400});}});
  try {
    const o=outcomeOf(await run(ws,api.url,["--context-window","4096"],"big ".repeat(4000)));
    expect(o.reason).toBe("context_limit");
    expect(o.error).toContain("cannot fit");
    expect(sent).toBe(0);
  } finally {api.stop();}
});

test("only a confirmed overflow gets one smaller retry, with no repeated tools", async () => {
  for (const rejectTwice of [false,true]) {
    const ws = tmpWorkspace();
    writeFileSync(join(ws,"file"),"line of test data\n".repeat(380));
    const sizes:number[]=[];
    const api=serveMock({fetch:async req=>{
      sizes.push((await req.text()).length);
      if (sizes.length===2 || (rejectTwice && sizes.length>2)) return Response.json({error:{code:"context_length_exceeded"}},{status:400});
      const output=sizes.length===1?[{type:"function_call",call_id:"c",name:"read",arguments:'{"path":"file"}'}]
        : [{type:"message",content:[{type:"output_text",text:"done"}]}];
      const data={type:"response.completed",response:{status:"completed",output,usage:{input_tokens:42,output_tokens:8}}};
      return new Response("data: "+JSON.stringify(data)+"\n\n",{headers:{"content-type":"text/event-stream"}});
    }});
    try {
      const o=outcomeOf(await run(ws,api.url,[]));
      expect(sizes).toHaveLength(3);
      expect(sizes[2]!).toBeLessThan(sizes[1]!);
      expect(o.reason).toBe(rejectTwice?"context_limit":"completed");
      const log=readLog(o.log);
      expect(log.filter(e=>e.event==="tool_exec")).toHaveLength(1);
      expect(log.filter(e=>e.event==="context_retry")).toHaveLength(1);
    } finally {api.stop();}
  }
},30000);
