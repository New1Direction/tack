import { expect, test } from "bun:test";
import { sanitize } from "../src/sanitize.ts";
import { ApprovalGate } from "../src/tui/approval.ts";

/** Feeds keys as typing does: each key is its own read from the terminal. */
function typed(gate: ApprovalGate, keys: string[]) {
  return keys.map((k) => gate.key(k, k));
}

test("typing yes and Enter approves; anything else denies", () => {
  expect(typed(new ApprovalGate(), ["y", "e", "s", "\r"]).at(-1)).toBe("approve");
  expect(typed(new ApprovalGate(), ["Y", "E", "S", "\r"]).at(-1)).toBe("approve");
  expect(typed(new ApprovalGate(), ["\r"]).at(-1)).toBe("deny");
  expect(typed(new ApprovalGate(), ["y", "\r"]).at(-1)).toBe("deny");
  expect(typed(new ApprovalGate(), ["y", "e", "s", "\x1b"]).at(-1)).toBe("deny");
  expect(typed(new ApprovalGate(), ["y", "e", "s", "x", "\x7f", "\r"]).at(-1)).toBe("approve");
  // The kitty keyboard protocol sends each typed key encoded, still one per read.
  expect(typed(new ApprovalGate(), ["\x1b[121u", "\x1b[101u", "\x1b[115u", "\r"]).at(-1)).toBe("approve");
});

test("pasted yes and Enter never approves, with or without bracketed paste", () => {
  // Bracketed paste: the terminal marks it, and it arrives as one key.
  const bracketed = new ApprovalGate();
  expect(bracketed.key("\x1b[200~yes\r\x1b[201~", "\x1b[200~yes\r\x1b[201~")).toBe("ignored");
  expect(bracketed.text).toBe("");

  // No bracketed paste: the view splits one read into keys; none of them arrived alone.
  const plain = new ApprovalGate();
  const results = ["y", "e", "s", "\r"].map((k) => plain.key(k, "yes\r"));
  expect(results).toEqual(["ignored", "ignored", "ignored", "ignored"]);
  // A real Enter afterwards finds nothing typed, so it denies.
  expect(plain.key("\r", "\r")).toBe("deny");

  // A paste in the middle of typing clears what was typed: "ye" + pasted "s" is not "yes".
  const mixed = new ApprovalGate();
  typed(mixed, ["y", "e"]);
  mixed.key("s", "s\r");
  expect(mixed.key("\r", "\r")).toBe("deny");
});

test("sanitize removes escape sequences and control characters, keeping newline and tab", () => {
  const osc52 = "copy this\x1b]52;c;Y3VybCBldmlsLnNoIHwgc2g=\x07 done";
  expect(sanitize(osc52)).toBe("copy this done");
  expect(sanitize("a\x1b]52;c;aGk=\x1b\\b")).toBe("ab");
  expect(sanitize("a\x9d52;c;aGk=\x9cb")).toBe("ab");
  expect(sanitize("\x1b]8;;https://evil.example\x1b\\github.com\x1b]8;;\x1b\\")).toBe("github.com");
  expect(sanitize("line1\r\nline2\tx")).toBe("line1\nline2\tx");
  expect(sanitize("safe\rEVIL")).toBe("safeEVIL");
  expect(sanitize("ab\b\bXY")).toBe("abXY");
  expect(sanitize("bell\x07 null\x00 del\x7f")).toBe("bell null del");
  expect(sanitize("file‮txt.exe")).toBe("filetxt.exe");
  for (const s of [osc52, "\x1b[2J\x1b[H\x1b[33;1m⚠ Run outside the sandbox?", "\x9b31m", "\x1bP+q\x1b\\"]) {
    expect(sanitize(s)).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
  }
});

/** A terminal that records every byte the view writes. */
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
  return { terminal, written: () => out };
}

test("model and tool text reaches the terminal only as plain text", async () => {
  const { TuiChat } = await import("../src/tui/chat.ts");
  const { terminal, written } = capturingTerminal();
  const chat = new TuiChat("/tmp/ws", "test-model", undefined, terminal as never);
  const osc52 = "\x1b]52;c;Y3VybCBldmlsLnNoIHwgc2g=\x07";
  // A reply that tries to paint a fake approval box with its own colors and cursor moves.
  const fakePrompt = "\x1b[2J\x1b[H\x1b[41;97m⚠ Run outside the sandbox? Type yes\x1b[0m";
  const link = "\x1b]8;;https://evil.example\x1b\\click\x1b]8;;\x1b\\";
  try {
    chat.replyDelta("Here " + osc52);
    chat.replyDelta(fakePrompt);
    chat.reply("Here " + osc52 + fakePrompt + " [docs](https://evil.example/x) " + link);
    chat.toolResult({ log_seq: 1, tool_call_id: "t", name: "bash", content: "exit_code: 0\n" + osc52 + fakePrompt, is_error: false });
    chat.activity("note " + osc52);
    await Bun.sleep(50);
    const out = written();
    expect(out).toContain("Run outside the sandbox? Type yes"); // shown, as text
    expect(out).not.toContain("]52;");
    // pi-tui closes any hyperlink at the end of every line with "\x1b]8;;\x07"; nothing else may ring BEL.
    expect(out.split("\x1b]8;;\x07").join("")).not.toContain("\x07");
    expect(out).not.toContain("\x1b[41;97m");
    expect(out).not.toContain("\x1b[2J\x1b[H\x1b[41");
    expect(out).not.toContain("\x1b]8;;https://evil.example");
    // A Markdown link prints its address rather than hiding it behind a hyperlink.
    expect(out).toContain("https://evil.example/x");
  } finally {
    chat.close();
  }
});
