import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { authServer, responsesServer } from "./mock-apis.ts";
import { CLI, runCli, tmpWorkspace } from "./helpers.ts";
import { fixtureSandbox, hasLoopback } from "./host.ts";

const loginTest = test.skipIf(!hasLoopback);
let auth: ReturnType<typeof authServer>;
const configDir = tmpWorkspace("mh-cfg-");
const env = { TACK_CONFIG_DIR: configDir, MH_CHATGPT_AUTH_BASE: "" };
beforeAll(() => {
  if (hasLoopback) {
    auth = authServer();
    env.MH_CHATGPT_AUTH_BASE = auth.url;
  }
});
afterAll(() => auth?.stop());

const credsFile = join(configDir, "chatgpt.json");
const creds = () => JSON.parse(readFileSync(credsFile, "utf8"));

test("in-chat login accepts a browser callback or private paste and closes the prompt on cancellation", () => {
  // Isolate the fake loopback server, token endpoint and credential store from the rest of the suite.
  const script = `
    import { setupProvider } from ${JSON.stringify(join(import.meta.dir, "../src/chat-providers.ts"))};
    import { readCreds } from ${JSON.stringify(join(import.meta.dir, "../src/providers/chatgpt-auth.ts"))};
    import assert from "node:assert/strict";
    let server, stopped = 0, requests = 0;
    Bun.serve = opts => {
      server = opts;
      return { port: 1455, stop() { stopped++; } };
    };
    globalThis.fetch = async (url, init) => {
      assert.ok(url.endsWith("/oauth/token"));
      assert.equal(new URLSearchParams(init.body).get("code"), "sample-code");
      requests++;
      return Response.json({ access_token: "access-" + requests, refresh_token: "sample-refresh", scope: "chatgpt.tokens.use.direct" });
    };
    for (const mode of ["browser", "paste", "cancel"]) {
      let dismissed = false;
      const ui = {
        activity(text) { assert.doesNotMatch(text, /sample-|access-|callback|authorize/); },
        async readPrivate(title, hint, signal) {
          signal.addEventListener("abort", () => { dismissed = true; });
          const params = new URL(hint.split("\\n")[1]).searchParams;
          const redirect = new URL(params.get("redirect_uri"));
          redirect.searchParams.set("state", params.get("state"));
          redirect.searchParams.set("code", "sample-code");
          redirect.searchParams.set("client_id", "test-client");
          if (mode === "cancel") return null;
          if (mode === "paste") return redirect.href;
          server.fetch(new Request(redirect));
          return new Promise(resolve => signal.addEventListener("abort", () => resolve(null)));
        }
      };
      const result = await setupProvider(ui, "chatgpt", true, { provider: "", model: "" }, { noBrowser: true });
      assert.equal(result?.provider, mode === "cancel" ? undefined : "chatgpt-sub");
      assert.ok(dismissed);
    }
    assert.equal(stopped, 3);
    assert.equal(requests, 2);
    assert.equal(readCreds().access_token, "access-2");
  `;
  const result = Bun.spawnSync([process.execPath, "-e", script], {
    env: { PATH: process.env.PATH, TACK_CONFIG_DIR: tmpWorkspace() }, stdout: "pipe", stderr: "pipe",
  });
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
});

loginTest("login chatgpt: PKCE + dynamic registration + loopback callback", async () => {
  const proc = Bun.spawn(["bun", "run", CLI, "login", "chatgpt", "--no-browser", "--port", "0"], {
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const reader = proc.stderr.getReader();
  let errText = "";
  let url: string | undefined;
  while (!url) {
    const { value, done } = await reader.read();
    if (done) break;
    errText += new TextDecoder().decode(value);
    url = /(http:\/\/127\.0\.0\.1:\d+\/api\/accounts\/authorize\?\S+)/.exec(errText)?.[1];
  }
  expect(url).toBeDefined();
  const page = await fetch(url!); // mock authorize redirects to the harness callback
  expect(await page.text()).toContain("Signed in");
  expect(await proc.exited).toBe(0);

  const p = auth.st.authorizeParams!;
  expect(p.get("client_id")).toBe("dynamic_agent_client");
  expect(p.get("agent_name_hint")).toBe("minimal-harness");
  expect(p.get("ext_agent_host_id")).toMatch(/^urn:uuid:[0-9a-f-]{36}$/);
  expect(p.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:[1-9]\d*\/auth\/callback$/);
  expect(p.get("scope")).toContain("chatgpt.tokens.use.direct");
  expect(p.get("code_challenge_method")).toBe("S256");

  const c = creds();
  expect(c.client_id).toBe("oaiapp_test123");
  expect(c.access_token).toBe("at-1");
  expect(c.email).toBe("dusk@example.com");
  expect(statSync(credsFile).mode & 0o777).toBe(0o600);
}, 30_000);

loginTest("chatgpt-sub: expired token refreshes; revoked token triggers refresh after 401", async () => {
  const ws = tmpWorkspace("mh-e2e-sub-");
  const api = responsesServer({
    token: auth.validToken,
    script: (body) => {
      const done = body.input.some((i: any) => i.type === "function_call_output");
      return done
        ? [{ type: "message", content: [{ type: "output_text", text: "DONE sub" }] }]
        : [{ type: "function_call", call_id: "c1", name: "bash", arguments: '{"command":"echo ok"}' }];
    },
  });
  try {
    // 1) expired locally -> proactive refresh
    writeFileSync(credsFile, JSON.stringify({ ...creds(), expires_at: Date.now() - 1000 }));
    let r = await runCli([...fixtureSandbox, "--provider", "chatgpt-sub", "-w", ws, "say ok"], { ...env, OPENAI_BASE_URL: api.url }, ws);
    if (r.code !== 0) console.error(r.stderr);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("DONE sub");
    expect(auth.st.refreshCount).toBe(1);
    expect(creds().access_token).toBe("at-2");
    expect(r.stderr.trimEnd().split("\n").at(-1)).toMatch(/\| cost ~\$[\d.]+ API-equivalent \(billed to ChatGPT plan\) \| elapsed /);

    // 2) still "valid" locally but revoked server-side -> 401 -> refresh -> retry
    auth.st.revoked.add("at-2");
    r = await runCli([...fixtureSandbox, "--provider", "chatgpt-sub", "-w", ws, "say ok"], { ...env, OPENAI_BASE_URL: api.url }, ws);
    expect(r.code).toBe(0);
    expect(api.rec.unauthorized).toBeGreaterThan(0);
    expect(auth.st.refreshCount).toBe(2);
    expect(creds().access_token).toBe("at-3");
  } finally {
    api.stop();
  }
}, 60_000);

loginTest("parallel processes sharing one sign-in refresh only once", async () => {
  writeFileSync(credsFile, JSON.stringify({ ...creds(), expires_at: Date.now() - 1000 }));
  const before = auth.st.refreshCount;
  const script = `
    process.env.TACK_CONFIG_DIR = ${JSON.stringify(configDir)};
    process.env.MH_CHATGPT_AUTH_BASE = ${JSON.stringify(auth.url)};
    const { ChatGPTAuth } = await import(${JSON.stringify(join(import.meta.dir, "..", "src", "providers", "chatgpt-auth.ts"))});
    console.log(await new ChatGPTAuth().token());
  `;
  const procs = Array.from({ length: 4 }, () => Bun.spawn(["bun", "-e", script], { stdout: "pipe", stderr: "pipe" }));
  const outs = await Promise.all(procs.map(async (p) => ({ out: (await new Response(p.stdout).text()).trim(), err: await new Response(p.stderr).text(), code: await p.exited })));
  for (const o of outs) expect(o.code).toBe(0);
  expect(auth.st.refreshCount - before).toBe(1);
  expect(new Set(outs.map((o) => o.out)).size).toBe(1);
}, 30_000);
