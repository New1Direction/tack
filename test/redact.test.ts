import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ExecutionLog } from "../src/log.ts";
import { redactText, redactValue } from "../src/redact.ts";
import { tmpWorkspace } from "./helpers.ts";

// Same cases as memxD's redact.rs tests, so the port behaves like the original.
const run = (s: string) => {
  const r = redactText(s, "text");
  return { out: r.text, kinds: r.hits.map(h => h.kind) };
};

test("API keys, URL passwords, PEM and hex private keys are replaced by their kind", () => {
  expect(run("use sk-ant-api03-AbCdEf0123456789AbCdEf0123456789 ok")).toEqual({ out: "use [REDACTED:anthropic_api_key] ok", kinds: ["anthropic_api_key"] });
  expect(run("export OPENAI_API_KEY=sk-proj-abcDEF123456abcDEF123456abcd").out).not.toContain("abcDEF");
  expect(run("postgres://admin:hunter2pass@db.example.com/x")).toEqual({ out: "postgres://admin:[REDACTED:url_password]@db.example.com/x", kinds: ["url_password"] });
  expect(run("-----BEGIN RSA PRIVATE KEY-----\nMIIEow\nabc\n-----END RSA PRIVATE KEY-----\nafter").out).toBe("[REDACTED:private_key_pem]\nafter");
  const hex = run("PRIVATE_KEY=0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318");
  expect(hex.out.endsWith("[REDACTED:hex_private_key]")).toBe(true);
  expect(hex.kinds).toHaveLength(1);
});

test("long unbroken output preserves neighboring URL redactions", () => {
  const text = "a2.".repeat(100_000);
  const input = text + " 1.+git+ssh://user:" + "x".repeat(4) + "@example.invalid";
  const result = run(input);
  expect(result.kinds).toEqual(["url_password"]);
  expect(result.out).toBe(text + " 1.+git+ssh://user:[REDACTED:url_password]@example.invalid");
});

test("12 or more BIP-39 words in a row are a seed phrase", () => {
  const p = "legal winner thank year wave sausage worth useful legal winner thank yellow";
  // Adjacent words that happen to be BIP-39 words ("keep") go too: erring on the safe side.
  expect(run(`my seed: ${p} keep it safe`)).toEqual({ out: "my seed: [REDACTED:seed_phrase] it safe", kinds: ["seed_phrase"] });
  expect(run("1. legal 2. winner 3. thank 4. year 5. wave 6. sausage 7. worth 8. useful 9. legal 10. winner 11. thank 12. yellow").out).toContain("[REDACTED:seed_phrase]");
});

test("ordinary text is left alone", () => {
  for (const s of [
    "set max_tokens: 4096 and token_count = tokens.len()",
    "tx 0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318 confirmed",
    "The task-list about the ability to act: skip the abstract idea and add a test",
    "password = get_password_from_env()",
    "see https://example.com/a:b@c for the docs",
  ]) expect(run(s)).toEqual({ out: s, kinds: [] });
});

test("a hit records kind, where it was, length and a short fingerprint, never the secret", () => {
  const secret = "ghp_" + "a1".repeat(20);
  const r = redactValue({ output: { stdout: `token ${secret}` } });
  expect(r.value).toEqual({ output: { stdout: "token [REDACTED:github_token]" } });
  expect(r.hits).toEqual([{ kind: "github_token", field: "output.stdout", length: secret.length, fingerprint: expect.stringMatching(/^[0-9a-f]{8}$/) }]);
  expect(JSON.stringify(r.hits)).not.toContain(secret);
  // Same secret, same fingerprint: you can tell "same key again" without keeping the key.
  expect(redactValue({ x: `again ${secret}` }).hits[0]!.fingerprint).toBe(r.hits[0]!.fingerprint);
});

test("the execution log never stores a secret a command printed, and still verifies", () => {
  // Arrange
  const log = new ExecutionLog(join(tmpWorkspace(), "log"));
  const secret = "sk-ant-api03-" + "Xy9".repeat(10);

  // Act
  log.append({ event: "tool_exec", name: "bash", stdout: `env dump: ANTHROPIC_API_KEY=${secret}\n` });

  // Assert
  const text = readFileSync(log.path, "utf8");
  expect(text).not.toContain(secret);
  const entry = JSON.parse(text.trim());
  expect(entry.stdout).toContain("[REDACTED:anthropic_api_key]");
  expect(entry.redactions).toEqual([{ kind: "anthropic_api_key", field: "stdout", length: secret.length, fingerprint: expect.any(String) }]);
  expect(ExecutionLog.verifyFile(log.path, { chainOnly: true }).ok).toBe(true);
});
