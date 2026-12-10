// A mock Anthropic API for the GitHub Action self-check: one bash call, then a fixed answer.
// Prints its URL on the first line and serves until killed.
import { anthropicServer } from "../mock-apis.ts";

const api = anthropicServer((turn) =>
  turn === 1
    ? { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "bash", input: { command: "echo ran-in-sandbox" } }] }
    : { stop_reason: "end_turn", content: [{ type: "text", text: "ACTION-OK" }] });
console.log(api.url);
