import { afterEach, expect, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { detectSandboxKind, type SandboxSpec } from "../src/sandbox.ts";
import { sniffImage, Transcript } from "../src/transcript.ts";
import { tmpWorkspace, writePng } from "./helpers.ts";

const oldConfig = process.env.TACK_CONFIG_DIR;
afterEach(() => { process.env.TACK_CONFIG_DIR = oldConfig; });

const hasSandbox = detectSandboxKind() !== null;

/** A run whose model reply carries an image tag; returns what the next request would show. */
let runs = 0;
function shown(tagPath: string, mode: "none" | "workspace", ws: string): string {
  const runDir = join(ws, ".harness", "runs", `r${++runs}`);
  mkdirSync(join(runDir, "log"), { recursive: true });
  const spec: SandboxSpec = { mode, kind: mode === "none" ? null : detectSandboxKind(), workspace: ws, logDir: join(runDir, "log"), network: false };
  const t = new Transcript(join(runDir, "transcript.md"), "task", ws, spec);
  t.appendAssistant(`look: <image path="${tagPath}" />`, [{ id: "a", name: "bash", arguments: { command: "true" } }]);
  t.appendResults([{ tool_call_id: "a", name: "bash", content: "ok", is_error: false }], "m");
  const parts = t.load().messages.flatMap((m) => m.content);
  return parts.some((p) => p.type === "image") ? "image" : JSON.stringify(parts.filter((p) => p.type === "text"));
}

for (const mode of ["none", "workspace"] as const) {
  test.skipIf(mode === "workspace" && !hasSandbox)(`an image tag pointing into private Tack state is not loaded, directly or by symlink (${mode})`, () => {
    // Arrange
    const ws = tmpWorkspace(), config = tmpWorkspace("tack-private-");
    process.env.TACK_CONFIG_DIR = config;
    writePng(config, "secret.png");
    symlinkSync(join(config, "secret.png"), join(ws, "link.png"));
    writePng(ws, "ok.png");

    // Act + Assert
    expect(shown(join(config, "secret.png"), mode, ws)).toContain("image not shown");
    expect(shown("link.png", mode, ws)).toContain("image not shown");
    expect(shown("ok.png", mode, ws)).toBe("image");
  });
}

test("a file named like an image but holding something else is not loaded", () => {
  const ws = tmpWorkspace();
  writeFileSync(join(ws, "fake.png"), "OPENAI_API_KEY=not-an-image\n");
  writeFileSync(join(ws, "notes.txt"), "text");
  expect(shown("fake.png", "none", ws)).toContain("is not a image/png file");
  expect(shown("notes.txt", "none", ws)).toContain("is not png/jpeg/webp/gif");
});

test("sniffImage recognises the four types by their first bytes only", () => {
  expect(sniffImage(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]))).toBe("image/png");
  expect(sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
  expect(sniffImage(Buffer.from("GIF89a...."))).toBe("image/gif");
  expect(sniffImage(Buffer.from("RIFF\0\0\0\0WEBPVP8 "))).toBe("image/webp");
  expect(sniffImage(Buffer.from("PK\x03\x04"))).toBeUndefined();
});
