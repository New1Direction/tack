/** Tool transport used by the paired harness benchmark. Never infer an edit from partial JSON. */
export interface Schema {
  type?: string;
  properties?: Record<string, Schema>;
  required?: string[];
  items?: Schema;
  additionalProperties?: boolean;
}
export interface Definition { name: string; description?: string; parameters?: Schema }
export interface Call { name: string; arguments: Record<string, unknown> }
export class InvalidCall extends Error {}

const object = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
function parse(s: string): unknown {
  try { return JSON.parse(s); }
  catch { throw new InvalidCall("Invalid JSON. Send a complete tool name and arguments object."); }
}
function validate(value: unknown, schema: Schema, field: string) {
  if (schema.type === "object" || schema.properties) {
    if (!object(value)) throw new InvalidCall(field + " must be an object.");
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(value, key)) throw new InvalidCall(field + " is missing " + key + ".");
    }
    for (const [key, v] of Object.entries(value)) {
      if (schema.properties && Object.hasOwn(schema.properties, key)) validate(v, schema.properties[key]!, field + "." + key);
      else if (schema.additionalProperties === false) throw new InvalidCall(field + " contains an unknown field.");
    }
  } else if (schema.type === "array") {
    if (!Array.isArray(value)) throw new InvalidCall(field + " must be an array.");
    if (schema.items) value.forEach(v => validate(v, schema.items!, field + "[]"));
  } else if (schema.type === "integer" ? !Number.isSafeInteger(value)
    : schema.type && ["string", "number", "boolean"].includes(schema.type) && typeof value !== schema.type) {
    throw new InvalidCall(field + " must be a " + schema.type + ".");
  }
}

function call(raw: unknown, tools: Definition[]): Call {
  if (!object(raw)) throw new InvalidCall("Expected a tool call object.");
  const fn = Object.hasOwn(raw, "function") ? raw.function : raw;
  if (!object(fn)) throw new InvalidCall("Missing tool function.");
  const def = tools.find(t => t.name === fn.name);
  if (!def) throw new InvalidCall("Use a tool from the supplied list.");
  const args = typeof fn.arguments === "string" ? parse(fn.arguments) : fn.arguments;
  if (!object(args)) throw new InvalidCall("Arguments must be an object.");
  validate(args, def.parameters ?? {}, def.name);
  return { name: def.name, arguments: args };
}

/** Validate the full batch before delivering any part to a client. */
export function decode(message: {content?: string | null; tool_calls?: unknown}, tools: Definition[]) {
  const content = message.content ?? "";
  const calls = message.tool_calls ?? [];
  if (!Array.isArray(calls)) throw new InvalidCall("Expected a list of tool calls.");
  if (calls.length) {
    if (content.includes("<tool_call>")) throw new InvalidCall("Use only one tool-call format.");
    return { content, calls: calls.map(c => call(c, tools)) };
  }
  // Some local chat templates emit the tool envelope in the text channel.
  // Only a standalone sequence of envelopes can become calls. Quoted examples
  // in a human-readable answer must never be executed.
  if (!content.trimStart().startsWith("<tool_call>")) {
    if (content.includes("<tool_call>") || content.includes("</tool_call>")) {
      throw new InvalidCall("Send tool calls separately from explanatory text.");
    }
    return { content, calls: [] as Call[] };
  }
  let rest = content.trim();
  const batch: Call[] = [];
  while (rest) {
    if (!rest.startsWith("<tool_call>")) throw new InvalidCall("Unexpected text between tool calls.");
    const end = rest.indexOf("</tool_call>");
    if (end < 0) throw new InvalidCall("Incomplete tool call. Finish the JSON object and closing tag.");
    batch.push(call(parse(rest.slice("<tool_call>".length, end)), tools));
    rest = rest.slice(end + "</tool_call>".length).trimStart();
  }
  return { content: "", calls: batch };
}

export const CORRECTION = "The previous batch was invalid. No tools ran. Reissue the complete batch using the tool schemas.";
export async function checkedReply<T>(request: (feedback?: string) => Promise<T>, check: (reply: T) => void) {
  try {
    const reply = await request();
    check(reply);
    return reply;
  }
  catch (e) {
    if (!(e instanceof InvalidCall)) throw e;
    const retry = await request(CORRECTION + " " + e.message);
    check(retry);
    return retry;
  }
}
