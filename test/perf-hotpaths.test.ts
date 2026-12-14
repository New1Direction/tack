import { afterAll, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Terminal } from "@earendil-works/pi-tui";
import { addSecretValues, redactText } from "../src/redact.ts";
import { TuiChat } from "../src/tui/chat.ts";
import { tmpWorkspace } from "./helpers.ts";
import { hasSandbox } from "./host.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function tempWs(prefix = "tack-hot-"): string {
  const ws = tmpWorkspace(prefix);
  dirs.push(ws);
  return ws;
}

function capturingTerminal() {
  let out = "";
  const terminal = new Proxy({} as Record<string | symbol, unknown>, {
    get(_, key) {
      if (key === "write") return (data: string) => { out += data; };
      if (key === "columns") return 100;
      if (key === "rows") return 30;
      if (key === "kittyProtocolActive") return false;
      if (key === "drainInput") return async () => {};
      return () => {};
    },
  });
  return { terminal: terminal as unknown as Terminal, written: () => out, reset: () => { out = ""; } };
}

test("McpBroker and mcpClientCli wake immediately via fs.watch without waiting for 100ms polls", async () => {
  const ws = tempWs();
  const script = `
    import { expect } from "bun:test";
    import { join } from "node:path";
    import { ExecutionLog } from ${JSON.stringify(join(import.meta.dir, "../src/log.ts"))};
    import { McpBroker, mcpClientCli } from ${JSON.stringify(join(import.meta.dir, "../src/mcp.ts"))};

    const ws = ${JSON.stringify(ws)};
    const log = new ExecutionLog(join(ws, ".harness", "runs", "r1", "log"));
    const broker = new McpBroker({}, { mode: "none", kind: null, workspace: ws, logDir: log.dir, network: false }, log);
    broker.start();
    try {
      const origWrite = process.stdout.write.bind(process.stdout);
      const t0 = performance.now();
      for (let i = 0; i < 10; i++) {
        let out = "";
        process.stdout.write = ((chunk: string | Uint8Array) => {
          out += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
          return true;
        }) as typeof process.stdout.write;
        const code = await mcpClientCli([], log.path);
        process.stdout.write = origWrite;
        expect(code).toBe(0);
        expect(out.trim()).toBe("no MCP servers are configured");
      }
      const elapsed = performance.now() - t0;
      expect(elapsed).toBeLessThan(600);
    } finally {
      broker.stop();
    }
  `;
  const proc = Bun.spawn([process.execPath, "-e", script], { cwd: ws, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  expect(stderr, stdout).toBe("");
  expect(code).toBe(0);
});

test("TuiChat.replyDelta coalesces rapid deltas, strips split escapes, and flushes before toolCall", async () => {
  const { terminal, written, reset } = capturingTerminal();
  const chat = new TuiChat("/tmp/ws", "test-model", undefined, terminal);
  reset();
  try {
    chat.replyDelta("First ");
    const md = chat["streaming"]!.md;
    let setTextCalls = 1; // first delta flushed immediately
    const origSetText = md.setText.bind(md);
    md.setText = (text: string) => {
      setTextCalls++;
      origSetText(text);
    };

    const parts = [
      ...Array.from({ length: 196 }, (_, i) => `w${i} `),
      "\x1b", "[2J\x1b[H\x1b[41;97m", // split CSI clear + fake banner
      "\x1b]52;c;YWJj", "\x07", // split OSC52
      "Tail",
    ];
    for (const p of parts) chat.replyDelta(p);
    expect(setTextCalls).toBeLessThanOrEqual(5);

    // Calling toolCall() triggers endStream(), which must flush pending buffered text synchronously.
    chat.toolCall({ id: "t1", name: "read", arguments: { path: "a.ts" } });
    expect(setTextCalls).toBeLessThanOrEqual(6);
    const convText = chat["conversation"].render(100).join("\n");
    expect(convText).toContain("First");
    expect(convText).toContain("w195");
    expect(convText).toContain("Tail");
    expect(convText).not.toContain("\x1b[2J");
    expect(convText).not.toContain("\x1b[41;97m");
    expect(convText).not.toContain("]52;");
    await Bun.sleep(50);
    const out = written();
    expect(out).toContain("w195");
    expect(out).toContain("Tail");
    expect(out).not.toContain("\x1b[41;97m");
    expect(out).not.toContain("\x1b[2J\x1b[H\x1b[41");
    expect(out).not.toContain("]52;");
  } finally {
    chat.close();
  }
});

test("Transcript caches validated images by file stat and detects changes or symlinks into private config", async () => {
  const ws = tempWs();
  const priv = tempWs("tack-priv-");
  const script = `
    import { expect } from "bun:test";
    import { mkdirSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    import { detectSandboxKind } from ${JSON.stringify(join(import.meta.dir, "../src/sandbox.ts"))};
    import { Transcript } from ${JSON.stringify(join(import.meta.dir, "../src/transcript.ts"))};

    const ws = ${JSON.stringify(ws)};
    const priv = ${JSON.stringify(priv)};
    process.env.TACK_CONFIG_DIR = priv;
    const png1 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64");
    const png2 = Buffer.concat([png1, Buffer.from([0, 0])]);
    writeFileSync(join(priv, "secret.png"), png1);

    for (const mode of ${JSON.stringify(hasSandbox ? ["none", "workspace"] : ["none"])}) {
      const runDir = join(ws, ".harness", "runs", "r-" + mode);
      mkdirSync(join(runDir, "log"), { recursive: true });
      const imgPath = join(ws, "ok-" + mode + ".png");
      writeFileSync(imgPath, png1);
      const t = new Transcript(join(runDir, "transcript.md"), "task", ws, {
        mode,
        kind: mode === "none" ? null : detectSandboxKind(),
        workspace: ws,
        logDir: join(runDir, "log"),
        network: false,
      });
      t.appendUser('<image path="ok-' + mode + '.png" />');

      const load1 = t.load().messages.flatMap((m) => m.content).find((p) => p.type === "image");
      const load2 = t.load().messages.flatMap((m) => m.content).find((p) => p.type === "image");
      expect(t.imageReads).toBe(1);
      expect(load1?.type).toBe("image");
      expect(load2?.type === "image" && load2.base64).toBe(png1.toString("base64"));

      writeFileSync(imgPath, png2);
      utimesSync(imgPath, new Date(Date.now() + 2000), new Date(Date.now() + 2000));
      const load3 = t.load().messages.flatMap((m) => m.content).find((p) => p.type === "image");
      expect(t.imageReads).toBe(2);
      expect(load3?.type === "image" && load3.base64).toBe(png2.toString("base64"));

      writeFileSync(imgPath, "not-actually-a-png");
      utimesSync(imgPath, new Date(Date.now() + 4000), new Date(Date.now() + 4000));
      const texts = t.load().messages.flatMap((m) => m.content).filter((p) => p.type === "text").map((p) => p.text).join("\\n");
      expect(texts).toContain("is not a image/png file");

      unlinkSync(imgPath);
      symlinkSync(join(priv, "secret.png"), imgPath);
      const symTexts = t.load().messages.flatMap((m) => m.content).filter((p) => p.type === "text").map((p) => p.text).join("\\n");
      expect(symTexts).toContain("image not shown");
    }
  `;
  const proc = Bun.spawn([process.execPath, "-e", script], { cwd: ws, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  expect(stderr, stdout).toBe("");
  expect(code).toBe(0);
});

test("redactText catches all 16 secret patterns, short configured secrets, and seed phrases accurately", () => {
  addSecretValues(["tiny6!"]);
  expect(redactText("val=tiny6!", "x").text).toBe("val=[REDACTED:configured_secret]");

  const samples: Array<[string, string]> = [
    ["-----BEGIN EC PRIVATE KEY-----\nabc\n-----END EC PRIVATE KEY-----", "private_key_pem"],
    ["sk-ant-api03-" + "Ab12".repeat(6), "anthropic_api_key"],
    ["sk-proj-" + "Ab12".repeat(6), "openai_api_key"],
    ["AKIAIOSFODNN7EXAMPLE", "aws_access_key_id"],
    ["ghp_" + "A1b2C3d4E5f6G7h8I9j0".repeat(2), "github_token"],
    ["github_pat_" + "a1B2c3D4e5".repeat(4), "github_token"],
    ["xoxb-123456-abcdef", "slack_token"],
    ["AIza" + "SyA1B2C3D4E5F6G7H8I9J0K1L2M3N4O5P6Q", "google_api_key"],
    ["sk_live_" + "Ab12Cd34Ef56Gh78", "stripe_secret_key"],
    ["hf_" + "aBcDeFgHiJkLmNoPqRsTuVwXyZ123456", "huggingface_token"],
    ["npm_" + "A1b2C3d4E5f6".repeat(3), "npm_token"],
    ["123456789:AA" + "a1B2c3D4e5".repeat(3) + "xyz", "telegram_bot_token"],
    ["eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.SflKxwRJSMeKKF2QT4", "jwt"],
    ["Authorization: Bearer " + "Ab12Cd34Ef56Gh78Ij90", "bearer_token"],
    ["postgres://user:secretpass@db.local/app", "url_password"],
    ["priv_key=" + "0".repeat(63) + "a", "hex_private_key"],
    ["my_api_token=" + "a1B2c3D4e5F6g7H8", "assigned_secret"],
    ["token=" + "a1B2c3D4e5F6g7H8", "assigned_secret"],
  ];

  for (const [text, expectedKind] of samples) {
    const r = redactText(text, "f");
    expect(r.hits.map((h) => h.kind), text).toContain(expectedKind);
    expect(r.text, text).toContain(`[REDACTED:${expectedKind}]`);
  }

  const twelve = "legal winner thank year wave sausage worth useful legal winner thank yellow";
  const r1 = redactText(`${twelve} alligator`, "f");
  expect(r1.hits.map((h) => h.kind)).toEqual(["seed_phrase"]);
  expect(r1.text).toBe("[REDACTED:seed_phrase] alligator");

  const split = redactText(`${twelve} notbipword ${twelve}`, "f");
  expect(split.hits.map((h) => h.kind)).toEqual(["seed_phrase", "seed_phrase"]);
  expect(split.text).toBe("[REDACTED:seed_phrase] notbipword [REDACTED:seed_phrase]");
});
