import { expect, test } from "bun:test";
import { checkedReply, decode, InvalidCall } from "../eval/bugs/tool-calls.ts";

const tools = [{ name: "edit", parameters: { type: "object", properties: {
  path: { type: "string" }, new_text: { type: "string" },
}, required: ["path", "new_text"], additionalProperties: false } }];
const good = { name: "edit", arguments: { path: "src.ts", new_text: "" } };
const tag = (body: string) => "<tool_call>" + body + "</tool_call>";
const broken = tag('{"name":"edit","arguments":{"path":"src.ts"}');

test("malformed text calls receive one correction and never masquerade as a final answer", async () => {
  const received: (string | undefined)[] = [];
  const value = await checkedReply(async feedback => {
    received.push(feedback);
    return { content: feedback ? tag(JSON.stringify(good)) : broken };
  }, msg => decode(msg, tools));
  expect(received).toHaveLength(2);
  expect(received[1]).toContain("No tools ran");
  expect(decode(value, tools).calls).toEqual([good]);
  expect(decode({ content: "done" }, tools)).toEqual({ content: "done", calls: [] });
});

test("a mixed batch is rejected atomically and a second error is terminal", async () => {
  let attempts = 0;
  const delivered: unknown[] = [];
  const run = async () => {
    const msg = await checkedReply(async () => {
      attempts++;
      return { content: tag(JSON.stringify(good)) + broken };
    }, value => decode(value, tools));
    delivered.push(...decode(msg, tools).calls);
  };
  await expect(run()).rejects.toThrow(InvalidCall);
  expect(attempts).toBe(2);
  expect(delivered).toHaveLength(0);
});

test("reject ambiguous, unknown and incomplete calls instead of executing a guessed edit", () => {
  for (const content of ["<tool_call>{", "Example: " + tag(JSON.stringify(good)), tag("null")]) {
    expect(() => decode({ content }, tools)).toThrow(InvalidCall);
  }
  for (const args of [null, [], "{", {}, {path:"src.ts"}, {path:3,new_text:"x"}, {...good.arguments, typo:true}]) {
    expect(() => decode({ tool_calls: [{ function: { name:"edit", arguments:args } }] }, tools)).toThrow(InvalidCall);
  }
  expect(() => decode({ tool_calls: [{ ...good, name:"other" }] }, tools)).toThrow(InvalidCall);
  expect(decode({tool_calls:[{function:{name:"edit",arguments:JSON.stringify(good.arguments)}}]},tools).calls).toEqual([good]);
});

test("transport failures never consume a formatting retry", async () => {
  let attempts = 0;
  await expect(checkedReply(async () => { attempts++; throw Error("offline"); }, () => {})).rejects.toThrow("offline");
  expect(attempts).toBe(1);
});
