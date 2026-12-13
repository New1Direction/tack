import { expect, test } from "bun:test";
import { join } from "node:path";
import { astraArgs, astraOptions, lookupAstra, selectAstra, summarizeAstra } from "../eval/bugs/astra.ts";
import { AccountModels } from "../src/providers/account-models.ts";
import { CALLS, limited } from "../eval/bugs/astra-limit.ts";
import { TASKS, script } from "../eval/bugs/tasks.ts";
import { snapshot } from "../eval/bugs/fixtures.ts";
import { prompt } from "../eval/bugs/compare.ts";
import { tmpWorkspace } from "./helpers.ts";

test("subscription runs require Astra and never substitute another model or lower effort", () => {
  const model = "gpt-6.3-astra";
  expect(()=>selectAstra()).toThrow("sign-in");
  expect(()=>selectAstra([{model:"gpt-6.2-sol"}])).toThrow("did not list");
  expect(()=>selectAstra([{model,levels:["low"]}])).toThrow("High");
  expect(()=>selectAstra([{model,levels:[]}])).toThrow("High");
  expect(selectAstra([{model,levels:["high"]}]).model).toBe(model);
});

test("Astra preflight allows a full OAuth refresh and keeps lookup errors private", async () => {
  let failure: Error | undefined;
  class Catalog extends AccountModels {
    override async list(provider: string, refresh: boolean, timeoutMs = 4500) {
      expect(provider).toBe("chatgpt-sub");
      expect(refresh).toBe(true);
      expect(timeoutMs).toBeGreaterThan(60_000);
      if (failure) throw failure;
      return [{model:"gpt-6.3-astra",levels:["high"]}];
    }
  }
  const catalog = new Catalog(false);
  expect((await lookupAstra(catalog)).model).toBe("gpt-6.3-astra");
  failure = new Error("private details");
  await expect(lookupAstra(catalog)).rejects.toThrow(/^Could not retrieve the subscription model catalog\. Check connectivity and Tack sign-in\.$/);
  failure.name = "TimeoutError";
  await expect(lookupAstra(catalog)).rejects.toThrow(/^Subscription lookup timed out\. No inference requests were made\.$/);
});

test("Astra runs require an explicit output path and an explicit review choice", () => {
  expect(astraOptions(["--preflight"])).toEqual({out:undefined,selfReview:false});
  expect(astraOptions(["--run","target"])).toEqual({out:"target",selfReview:false});
  expect(astraOptions(["--run","target","--self-review"])).toEqual({out:"target",selfReview:true});
  for (const args of [["--run"],["--run","--self-review"],["--preflight","target"],["--run","target","--typo"]]) {
    expect(()=>astraOptions(args)).toThrow();
  }
});

test("the 20 public prompts keep the same fixtures, hints and independent grading boundary", () => {
  const root = tmpWorkspace();
  const seen = new Set<string>();
  expect(TASKS).toHaveLength(20);
  for (const t of TASKS) {
    const ws = join(root,t.base);
    if (!seen.has(t.base)) snapshot(t.base,ws);
    seen.add(t.base);
    const args = astraArgs(t,ws,128000);
    const reviewArgs = astraArgs(t,ws,128000,true);
    expect(reviewArgs).toContain("--self-review");
    expect(reviewArgs.filter(arg=>arg!=="--self-review")).toEqual(args);
    const option = (name: string) => args[args.indexOf(name)+1];
    expect(option("--provider")).toBe("chatgpt-sub");
    expect(option("--model")).toBe("gpt-6.3-astra");
    expect(option("--effort")).toBe("high");
    expect(option("--max-turns")).toBe("20");
    expect(option("--max-time")).toBe("10");
    expect(option("--sandbox")).toBe("workspace");
    expect(option("--check-file")).toBe("repro.ts");
    expect(option("--check")).toBe("bun --no-install repro.ts");
    for (const flag of ["--no-network","--no-shell","--no-project-instructions","--no-skills",
      "--no-extensions","--no-mcp","--check-after-edit"]) expect(args).toContain(flag);
    expect(args.at(-1)).toBe(prompt(t,ws).replace("four model calls", "20 model calls"));
    expect(args.at(-1)).toContain(script(t,false));
    expect(args.at(-1)).not.toContain(t.extra);
  }
});

test("the request ceiling counts failed requests and retries without counting OAuth", async () => {
  let sent = 0, counted = 0;
  const send = (async (_:unknown,options:RequestInit) => {
    expect(options.redirect).toBe("error");
    sent++;
    return new Response("fixture",{status:503});
  }) as typeof fetch;
  const call = limited(send,()=>counted++);
  expect((await call("https://example.invalid/v1/responses")).status).toBe(400);
  await call("https://auth.openai.com/api/accounts/oauth/token");
  const url = "https://api.openai.com/v1/responses";
  for(let i=0;i<CALLS;i++) expect((await call(url)).status).toBe(503);
  expect((await call(url)).status).toBe(400);
  expect(counted).toBe(20);
  expect(sent).toBe(21);
});

test("the summary keeps provider failures separate and counts cached input only once", () => {
  const rows = TASKS.map((t,i) => ({task:t.id, status:i < 15 ? "pass" as const : "fail" as const,
    completed:i!==0,reviewed:false,timedOut:i===0,calls:1,seconds:5,input:10,cached:3,output:4,
    changed:1,outsideScope:0,progress:null}));
  const s = summarizeAstra(rows);
  expect(s).toMatchObject({suiteVersion:2,selfReview:false,reviewed:0,complete:true,targetFixes:19,targetMet:false,passed:15,falseCompletions:5,
    timedOut:1,input:200,cached:60,output:80,seconds:100});
  for (const n of [18,19,20]) {
    const cases = rows.map((r,i)=>({...r,status:i<n ? "pass" as const : "fail" as const}));
    expect(summarizeAstra(cases).targetMet).toBe(n>=19);
  }
  const reviewed = rows.map(r=>({...r, reviewed:r.completed}));
  expect(summarizeAstra(reviewed,true)).toMatchObject({suiteVersion:2,selfReview:true,reviewed:19,passed:15});
  expect(()=>summarizeAstra(reviewed,false)).toThrow();
  expect(()=>summarizeAstra(rows,true)).toThrow();
  expect(summarizeAstra([...rows.slice(0,-1),{...rows[19]!,status:"unavailable"}]))
    .toMatchObject({complete:false,scored:19,targetMet:null});
  expect(()=>summarizeAstra([rows[0]!,rows[0]!])).toThrow();
  expect(()=>summarizeAstra([{...rows[0]!,calls:21}])).toThrow();
});
