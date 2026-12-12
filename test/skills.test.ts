import { afterAll, expect, test } from "bun:test";
import { mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { installSkills, MAX_DESCRIPTION_CHARS, parseFrontMatter, personalSkillsDir, skillsSection, workspaceSkillsDir } from "../src/skills.ts";
import { hasSandbox } from "./host.ts";
import { anthropicServer } from "./mock-apis.ts";
import { readLog, runCli, tmpWorkspace, outcomeOf } from "./helpers.ts";

const stops: Array<() => void> = [];
afterAll(() => stops.forEach((s) => s()));

function skill(base: string, folder: string, frontMatter: string, body = "Do the thing.") {
  mkdirSync(join(base, folder), { recursive: true });
  writeFileSync(join(base, folder, "SKILL.md"), `---\n${frontMatter}\n---\n${body}\n`);
  return join(base, folder);
}

test("front matter: name and description, quotes removed, other keys ignored", () => {
  expect(parseFrontMatter('---\nname: deploy\ndescription: "Ship it safely"\nallowed-tools: Bash\n---\nbody')).toEqual({ name: "deploy", description: "Ship it safely" });
  expect(parseFrontMatter("no front matter")).toEqual({});
});

test("skills are copied read-only with a hash; bad ones are skipped with a reason; personal wins a name clash", () => {
  // Arrange
  const ws = tmpWorkspace();
  const personal = personalSkillsDir();
  const project = workspaceSkillsDir(ws);
  skill(personal, "release", "name: release\ndescription: Personal release steps");
  skill(project, "release-copy", "name: release\ndescription: Project release steps");
  const lint = skill(project, "lint", "name: lint\ndescription: Run the linter", "LINT-BODY");
  mkdirSync(join(lint, "scripts"));
  writeFileSync(join(lint, "scripts", "run.sh"), "echo lint\n");
  skill(project, "nodesc", "name: nodesc");
  skill(project, "Bad Name", "name: Bad Name\ndescription: x");
  const outside = tmpWorkspace("tack-outside-");
  writeFileSync(join(outside, "secret.txt"), "OUTSIDE");
  const linky = skill(project, "linky", "name: linky\ndescription: has a link");
  symlinkSync(join(outside, "secret.txt"), join(linky, "secret.txt"));
  symlinkSync(skill(outside, "evil", "name: evil\ndescription: from outside"), join(project, "evil"));
  const dest = join(tmpWorkspace(), "skills");

  // Act
  const r = installSkills(ws, dest);

  // Assert
  expect(r.skills.map((s) => `${s.source}:${s.name}`).sort()).toEqual(["personal:release", "workspace:lint"]);
  const reasons = Object.fromEntries(r.skipped.map((s) => [s.path, s.reason]));
  expect(reasons["workspace:release-copy"]).toContain("personal skill has the same name");
  expect(reasons["workspace:nodesc"]).toContain("description");
  expect(reasons["workspace:Bad Name"]).toContain("lowercase");
  expect(reasons["workspace:linky"]).toContain("symbolic link");
  expect(reasons["workspace:evil"]).toContain("symbolic link");
  expect(readFileSync(join(dest, "lint", "scripts", "run.sh"), "utf8")).toBe("echo lint\n");
  expect(statSync(join(dest, "lint", "SKILL.md")).mode & 0o222).toBe(0);
  const again = installSkills(ws, join(tmpWorkspace(), "skills"));
  expect(again.skills.find((s) => s.name === "lint")!.sha256).toBe(r.skills.find((s) => s.name === "lint")!.sha256);
});

test("project skills cannot copy private state into the readable run directory", () => {
  const ws = tmpWorkspace(), project = workspaceSkillsDir(ws), dest = join(tmpWorkspace(), "skills");
  const configured = process.env.CODEX_HOME;
  try {
    const dir = skill(project, "sample", "name: sample\ndescription: A project skill");
    skill(project, "ordinary", "name: ordinary\ndescription: A safe sibling");
    process.env.CODEX_HOME = join(dir, "private");
    mkdirSync(process.env.CODEX_HOME);
    writeFileSync(join(process.env.CODEX_HOME, "data"), "synthetic");
    const result = installSkills(ws, dest);
    expect(result.skills.filter(s => s.source === "workspace").map(s => s.name)).toEqual(["ordinary"]);
    expect(result.skipped.find(s => s.path === "workspace:sample")?.reason).toContain("protected");
    process.env.CODEX_HOME = project;
    expect(installSkills(ws, join(tmpWorkspace(), "skills")).skills.some(s => s.source === "workspace")).toBe(false);
  } finally {
    if (configured === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = configured;
  }
});

test("the index lists names and descriptions only, under 50 tokens per skill", () => {
  const long = "word ".repeat(200);
  const ws = tmpWorkspace();
  skill(workspaceSkillsDir(ws), "big", `name: big\ndescription: ${long}`, "BODY-NEVER-IN-PROMPT");
  const r = installSkills(ws, join(tmpWorkspace(), "skills"));
  const section = skillsSection(r.skills);
  expect(section).not.toContain("BODY-NEVER-IN-PROMPT");
  const line = section.split("\n").find((l) => l.startsWith("- big:"))!;
  expect(line.length).toBeLessThanOrEqual(MAX_DESCRIPTION_CHARS + 10);
  expect(Math.ceil(line.length / 4)).toBeLessThan(50);
  expect(skillsSection([])).toBe("");
});

test.skipIf(!hasSandbox)("a run lists skills, the model reads one, and can't change its copy", async () => {
  // Arrange
  const ws = tmpWorkspace("tack-skills-e2e-");
  skill(workspaceSkillsDir(ws), "greet", "name: greet\ndescription: How to greet people", "SKILL-BODY-MARKER: say hello twice");
  let skillsDir = "";
  const results: string[] = [];
  const api = anthropicServer((turn, body) => {
    const text = JSON.stringify(body.messages);
    skillsDir ||= /; skills (\S+?)(?:\\n|")/.exec(text)?.[1] ?? "";
    if (turn > 1) results.push(JSON.stringify(body.messages.at(-1)));
    const file = `${skillsDir}/greet/SKILL.md`;
    if (turn === 1) return { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "read", input: { path: file } }] };
    if (turn === 2) return { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t2", name: "edit", input: { path: file, old_text: "hello", new_text: "bye" } }] };
    if (turn === 3) return { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t3", name: "bash", input: { command: `echo changed >> '${file}' && echo WROTE` } }] };
    return { stop_reason: "end_turn", content: [{ type: "text", text: "done" }] };
  });
  stops.push(api.stop);

  // Act
  const r = await runCli(["--provider", "claude-api", "--json", "-w", ws, "greet me"], { ANTHROPIC_API_KEY: "test-key", ANTHROPIC_BASE_URL: api.url }, ws);

  // Assert
  expect(r.code).toBe(0);
  const system = api.rec.bodies[0]!.system[0].text as string;
  expect(system).toContain("- greet: How to greet people");
  expect(system).not.toContain("SKILL-BODY-MARKER");
  expect(system).not.toContain(skillsDir);
  expect(results[0]).toContain("SKILL-BODY-MARKER");
  expect(results[1]).toContain("Permission denied");
  expect(results[2]).not.toContain("WROTE");
  expect(readFileSync(`${skillsDir}/greet/SKILL.md`, "utf8")).toContain("say hello twice");
  expect(readFileSync(`${skillsDir}/greet/SKILL.md`, "utf8")).not.toContain("changed");
  const start = readLog(outcomeOf(r).log)[0]!;
  expect(start.skills).toEqual([expect.objectContaining({ name: "greet", source: "workspace", files: 1 })]);
  expect(start.skills[0].sha256).toMatch(/^[0-9a-f]{64}$/);
}, 60_000);
