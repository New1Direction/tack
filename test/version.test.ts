import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const pkg = JSON.parse(readFileSync("package.json", "utf8")) as { version: string };

test("--version and -v print the package version", () => {
  for (const flag of ["--version", "-v"]) {
    const r = Bun.spawnSync(["bun", "src/index.ts", flag]);
    expect(r.exitCode).toBe(0);
    expect(r.stdout.toString()).toBe(`${pkg.version}\n`);
  }
});

test("CHANGELOG.md has an entry for the package version", () => {
  expect(readFileSync("CHANGELOG.md", "utf8").split("\n")).toContain(`## v${pkg.version}`);
});
