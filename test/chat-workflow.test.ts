import { expect, test } from "bun:test";
import { existsSync, realpathSync, readFileSync, writeFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { Changes, diff } from "../src/changes.ts";
import { ChatQueue } from "../src/chat-queue.ts";
import type { RunJournal } from "../src/durable.ts";
import { tmpWorkspace } from "./helpers.ts";

function fixture() {
  const workspace = realpathSync(tmpWorkspace());
  const changes = new Changes(workspace, {workspace, logDir: join(workspace,".harness","runs","test","log"), mode:"none", network:false, kind:null});
  return {changes, path:join(workspace,"a.ts")};
}

test("restore previews, checks file versions and handles creation and redo", () => {
  const {changes,path} = fixture();
  writeFileSync(path,"first\n");
  expect(changes.record({path,before:null,after:"first\n"})).toBeDefined();
  writeFileSync(path,"second\n");
  changes.record({path,before:"first\n",after:"second\n"});
  expect(changes.restore(false,"",false)).toContain("/undo --yes a.ts");
  expect(readFileSync(path,"utf8")).toBe("second\n");
  writeFileSync(path,"extern\n");
  expect(() => changes.restore(false,"a.ts",true)).toThrow("Conflict");
  writeFileSync(path,"second\n");
  changes.restore(false,"",true);
  expect(readFileSync(path,"utf8")).toBe("first\n");
  changes.restore(false,"",true);
  expect(existsSync(path)).toBe(false);
  changes.restore(true,"",true);
  changes.restore(true,"",true);
  expect(readFileSync(path,"utf8")).toBe("second\n");
});

test("checkpoints exclude symlinks, invalid byte sequences and outside paths", () => {
  const {changes,path} = fixture();
  writeFileSync(path,"data");
  symlinkSync(path,path+".link");
  for (const p of [path+".link",join(tmpWorkspace(),"other")]) expect(changes.record({path:p,before:null,after:"data"})).toBeUndefined();
  expect(changes.record({path,before:"\ufffd",after:"data"})).toBeUndefined();
});

test("diff distinguishes noncontiguous changes and final newlines", () => {
  const patch = diff({path:"x",before:"a\nb\nc\nd\n",after:"a\nB\nc\nd"});
  expect([patch.added,patch.removed]).toEqual([2,2]);
  expect(patch.rows.join("\n")).toContain("missing");
});

test("queue retains uncheckpointed messages across recovery, separating steering from follow-ups", () => {
  const records: unknown[] = [];
  const journal = { records, record(op:string,state:string,data:object) {
    const entry = {op,state,n:records.length,...data}; records.push(entry); return entry;
  }} as unknown as RunJournal;
  const q = new ChatQueue(journal,{});
  q.add({text:"later",steer:false}); q.add({text:"now",steer:true});
  expect(q.take(true)).toBe("now");
  expect(new ChatQueue(journal,{}).take(true)).toBe("now");
  journal.record("t2.m","requested");
  const resumed = new ChatQueue(journal,{});
  expect(resumed.take(true)).toBeUndefined();
  expect(resumed.take(false)).toBe("later");
});
