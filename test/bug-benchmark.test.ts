import { expect, test } from "bun:test";
import { join } from "node:path";
import { readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { argsFor, diff, grade, inventory, summarize, type Trial } from "../eval/bugs/run.ts";
import { script, TASKS } from "../eval/bugs/tasks.ts";
import { ROOT, tmpWorkspace } from "./helpers.ts";
import { hasLoopback, hasSandbox } from "./host.ts";
import { anthropicServer } from "./mock-apis.ts";

test("20 distinct cases expose only the visible assertions to both arms", () => {
  expect(TASKS).toHaveLength(20);
  expect(new Set(TASKS.map(t => t.id)).size).toBe(20);
  const cfg = { provider: "mock", model: "model", budget: 5, perRun: 1 };
  for (const t of TASKS) {
    expect(t.base).toMatch(/^[0-9a-f]{40}$/);
    expect(script(t, false)).not.toContain(t.extra);
    expect(script(t, true)).toContain(t.extra);
    const args = argsFor(t,"checked",cfg);
    const start = args.indexOf("--check");
    expect(start).toBeGreaterThan(0);
    expect(args.splice(start,4)).toEqual(["--check", "bun --no-install repro.ts", "--check-file","repro.ts"]);
    expect(args).toEqual(argsFor(t,"baseline",cfg));
  }
});

test("only the reused-ID fixture repeats a provider ID across two calls", () => {
  const root = tmpWorkspace();
  for (const id of ["short-result", "reused-id", "branch-collision"]) {
    const task = TASKS.find(t=>t.id===id)!;
    // Inspect the actual fixture after its held-out assertions on trusted reference code.
    const inspect = `
      import { HEADER_RE, parseMeta } from "./src/transcript.ts";
      const calls = [...body().matchAll(new RegExp(HEADER_RE.source, "gm"))]
        .filter(m => m[1] === "TOOL_CALL").map(m => parseMeta(m[2]).id);
      assert.equal(calls.length, 2);
      assert.ok(calls.every(Boolean));
      assert.equal(new Set(calls).size, ${id==="reused-id" ? 1 : 2});
    `;
    const result = Bun.spawnSync([process.execPath,"--no-install","-e",script(task,true)+inspect],{
      cwd:ROOT, env:{HOME:root,TMPDIR:root,PATH:process.env.PATH},
    });
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
  }
});

test("metrics charge failed runs, distinguish false completions, and withhold incomplete comparisons", () => {
  const a: Trial = { task:"one", base:"revision", arm:"baseline", reason:"completed", cost_usd:1,
    elapsed_ms:900, changed:[], outside_scope:[], completed:true, passed:true };
  const b: Trial = { ...a, task:"two", cost_usd:2, passed:false, outside_scope:["other.ts"] };
  const c: Trial = { ...a, arm:"checked", completed:false, passed:false, reason:"max_turns" };
  const summary = summarize([a,b,c],["one","two"]);
  expect(summary.comparison).toBe("inconclusive");
  expect(summary.baseline).toMatchObject({ cost_per_verified_usd:3, success_rate:0.5, median_verified_ms:900,
    false_completion_rate:0.5, false_completions:1, runs_outside_scope:1 });
  expect(summary.checked).toMatchObject({ cost_per_verified_usd:null, false_completion_rate:null, success_rate:0 });
  expect(summarize([a,b,c,{...c,task:"two"}],["one","two"]).comparison).toBe("complete");
  expect(summarize([a,b,c,c],["one","two"]).comparison).toBe("inconclusive");
});

test("change accounting includes deletions, edits and additions, and refuses symlinks", () => {
  const ws = tmpWorkspace();
  writeFileSync(join(ws, "file"), "after");
  writeFileSync(join(ws, "new"), "extra");
  const before = new Map([["file","old"],["removed","old"]]);
  expect(diff(before,inventory(ws),["file"])).toEqual({changed:["file","new","removed"],outside_scope:["new","removed"]});
  symlinkSync("file",join(ws,"link"));
  expect(() => inventory(ws)).toThrow("Non-regular");
});

test.skipIf(!hasSandbox)("a passing public test cannot mask a failed held-out assertion", async () => {
  const task = TASKS[0]!, ws = tmpWorkspace();
  writeFileSync(join(ws, "repro.ts"), "process.exit(0)");
  const fixture = { ...task, repro:"assert.equal(1,1);", extra:"assert.equal(1,2);" };
  expect(await grade(fixture, ws, inventory(ws))).toBe(false);
  expect(await grade({ ...fixture, extra:"assert.equal(2,2);" }, ws, inventory(ws))).toBe(true);
}, 30_000);

// The workflow fetches the history needed for this paired run. No live credentials or provider calls.
test.skipIf(!hasSandbox || !hasLoopback || process.env.TACK_REQUIRE_INTEGRATION !== "1")(
  "the same premature answer fails the baseline and is repaired after a real check", async () => {
    const out = join(tmpWorkspace(), "results");
    const api = anthropicServer((turn, body) => {
      if (turn === 3) {
        if (!JSON.stringify(body.messages).includes("required check failed")) throw Error("missing feedback");
        return { stop_reason: "tool_use", content: [{
          type: "tool_use", id: "fix", name: "edit", input: { path: "src/tools.ts",
            old_text: "if (oldText === undefined) {", new_text: "if (!oldText) {" },
        }] };
      }
      return { stop_reason: "end_turn", content: [{ type: "text", text: "done" }] };
    });
    try {
      const proc = Bun.spawn([process.execPath, join(ROOT, "eval/bugs/run.ts"), "--run", "--out", out,
        "--task", "empty-edit", "--provider", "claude-api", "--model", "claude-sonnet-5-5",
        "--per-run", "0.50", "--budget", "1"], {
        env: { ...process.env, ANTHROPIC_API_KEY: "test-key", ANTHROPIC_BASE_URL: api.url },
        stderr: "inherit", stdout: "ignore",
      });
      expect(await proc.exited).toBe(0);
      expect(api.rec.errors).toEqual([]);
      expect(api.rec.bodies).toHaveLength(4);
      expect(JSON.parse(readFileSync(join(out,"summary.json"),"utf8"))).toMatchObject({
        comparison: "complete", paired: 1, baseline: { false_completions: 1 }, checked: { passed: 1 },
      });
    } finally { api.stop(); }
  }, 60_000,
);
