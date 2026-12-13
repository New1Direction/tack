import { expect, test } from "bun:test";
import { symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cases, model, prompt } from "../eval/external/tasks.ts";
import { order, submission } from "../eval/external/run.ts";
import { summarize, type Observation } from "../eval/external/summary.ts";
import { CLIENTS } from "../eval/bugs/results.ts";
import { tmpWorkspace } from "./helpers.ts";

test("fifty distinct assignments use a balanced rotating order",()=>{
  expect(new Set(cases.map(c=>c.name)).size).toBe(50);
  expect(cases.filter(c=>c.language==="python")).toHaveLength(25);
  expect(cases.filter(c=>c.language==="javascript")).toHaveLength(25);
  const orders=cases.map((_,index)=>order(index));
  for (const row of orders) expect(new Set(row)).toEqual(new Set(CLIENTS));
  for (const client of CLIENTS) for (let pos=0; pos<4; pos++) {
    expect([12,13]).toContain(orders.filter(r=>r[pos]===client).length);
  }
});

test("only task inputs reach the model and only its regular source file reaches grading",()=>{
  const task={...cases[0]!, file:"main.py",instructions:"public",starter:"starter",test:"hidden",reference:"answer"};
  expect(prompt(task)).toContain("starter");
  expect(prompt(task)).toContain("public");
  expect(prompt(task)).not.toMatch(/hidden|answer/);
  const ws=tmpWorkspace(), file=join(ws,task.file);
  expect(submission(ws,task)).toBeNull();
  writeFileSync(file,task.starter);
  expect(submission(ws,task)).toBeNull();
  writeFileSync(file,"candidate");
  expect(submission(ws,task)).toBe("candidate");
  symlinkSync(file,join(ws,"other.py"));
  expect(submission(ws,{...task,file:"other.py"})).toBeNull();
});

const rows = cases.flatMap(({name},i)=>CLIENTS.map((client):Observation=>({
  task:name,client,model,digest:"a".repeat(64),requests:2,invalid:0,corrections:0,seconds:1,
  timedOut:false,completed:true,expected:3,changed:true,input:20,output:10,
  result:(i%2 || client==="tack") ? "pass" : "fail",
})));

test("score all 200 trials only with matching weights, budgets, and grader counts",()=>{
  const full=summarize(rows);
  expect(full).toMatchObject({comparison:"complete",observations:200,matched:50,excluded:[]});
  expect(full.clients[0]).toMatchObject({passed:50,requests:100,python:25,javascript:25});
  expect(full.clients[1]).toMatchObject({passed:25,requests:100,tackOnly:25,competitorOnly:0});
  for (const change of [{digest:"b".repeat(64)},{model:"other"},{requests:5},{expected:4}]) {
    expect(()=>summarize([{...rows[0]!,...change},...rows.slice(1)])).toThrow();
  }
  expect(()=>summarize([...rows,rows[0]!])).toThrow();
  const partial=summarize([{...rows[0]!,result:"unavailable"},...rows.slice(1)]);
  expect(partial).toMatchObject({comparison:"inconclusive",matched:49,unavailable:1});
  expect(partial.clients.map(c=>c.requests)).toEqual([98,98,98,98]);
  expect(summarize(rows.slice(1)).comparison).toBe("inconclusive");
});
