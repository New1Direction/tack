/** Local benchmark adapter. Model calls use one non-streaming backend so malformed
 * batches can be rejected before any client receives an executable fragment. */
import { checkedReply, decode, InvalidCall, type Definition } from "./tool-calls.ts";

type Message = Record<string, any>;
type Format = "chat" | "messages" | "responses";
type Input = { format: Format; messages: Message[]; tools: Definition[] };
const text = (v: any): string => typeof v === "string" ? v : Array.isArray(v) ? v.map(p => p.text ?? "").join("\n") : "";
const args = (v: any) => typeof v === "string" ? JSON.parse(v) : v;

export function normalize(format: Format, body: Message): Input {
  const messages: Message[] = [];
  const tools: Definition[] = [];
  for (const t of body.tools ?? []) {
    const fn = t.function ?? t;
    if (fn.name && (fn.parameters || fn.input_schema)) {
      tools.push({ name: fn.name, description: fn.description ?? "", parameters: fn.parameters ?? fn.input_schema });
    }
  }
  const system = text(body.instructions ?? body.system);
  if (system) messages.push({ role: "system", content: system });
  const history = body.messages ?? body.input;
  for (const m of typeof history === "string" ? [{role:"user",content:history}] : history) {
    if (m.type === "function_call_output" || m.role === "tool") {
      messages.push({ role: "tool", content: text(m.output ?? m.content) });
    } else if (m.type === "function_call") {
      messages.push({ role: "assistant", content: "", tool_calls: [{function:{name:m.name,arguments:args(m.arguments)}}] });
    } else if (m.role) {
      const parts: Message[] = Array.isArray(m.content) ? m.content : [];
      for (const p of parts.filter(p => p.type === "tool_result")) {
        messages.push({role: "tool", content: text(p.content)});
      }
      const calls = (m.tool_calls ?? parts.filter(p => p.type === "tool_use")).map((c: Message) => ({
        function: c.function ? {name:c.function.name,arguments:args(c.function.arguments)} : {name:c.name,arguments:c.input},
      }));
      const content = text(m.content);
      if (content.trim() || calls.length) messages.push({
        role: m.role === "developer" ? "system" : m.role, content, ...(calls.length ? {tool_calls:calls} : {}),
      });
    }
  }
  return {format, messages, tools};
}

interface Reply { content: string; calls: ReturnType<typeof decode>["calls"]; input: number; output: number }
export function stream(format: Format, model: string, id: string, r: Reply) {
  let body = "";
  const emit = (event: Message) => {
    if (format !== "chat") body += "event: " + event.type + "\n";
    body += "data: " + JSON.stringify(event) + "\n\n";
  };
  const usage = { input_tokens: r.input, output_tokens: r.output, total_tokens: r.input + r.output };
  if (format === "chat") {
    const chunk = {id, model, created: Math.floor(Date.now()/1000), object:"chat.completion.chunk"};
    const delta: Message = {role:"assistant",content:r.content || null};
    if (r.calls.length) delta.tool_calls = r.calls.map((c,index) => ({id:id+"_"+index,index,type:"function",
      function:{name:c.name,arguments:JSON.stringify(c.arguments)}}));
    emit({...chunk,choices:[{index:0,delta,finish_reason:null}]});
    emit({...chunk,choices:[{index:0,delta:{},finish_reason:r.calls.length ? "tool_calls" : "stop"}],
      usage:{prompt_tokens:r.input,completion_tokens:r.output,total_tokens:usage.total_tokens}});
    body += "data: [DONE]\n\n";
  } else if (format === "messages") {
    emit({type:"message_start",message:{id,type:"message",model,role:"assistant",content:[],
      stop_reason:null,stop_sequence:null,usage:{input_tokens:r.input,output_tokens:0}}});
    let index = 0;
    function block(content_block: Message, delta: Message) {
      emit({type:"content_block_start",index,content_block});
      emit({type:"content_block_delta",index,delta});
      emit({type:"content_block_stop",index});
      index++;
    }
    if (r.content) block({type:"text",text:""},{type:"text_delta",text:r.content});
    for (const c of r.calls) block({type:"tool_use",id:"toolu_"+id+index,name:c.name,input:{}},
      {type:"input_json_delta",partial_json:JSON.stringify(c.arguments)});
    emit({type:"message_delta",delta:{stop_reason:r.calls.length ? "tool_use" : "end_turn",stop_sequence:null},
      usage:{output_tokens:r.output}});
    emit({type:"message_stop"});
  } else {
    const response = {id:"resp_"+id,object:"response",model,created_at:Math.floor(Date.now()/1000)};
    const output: Message[] = [];
    emit({type:"response.created",response:{...response,status:"in_progress",output:[]}});
    if (r.content) output.push({id:"msg_"+id,type:"message",status:"completed",role:"assistant",
      content:[{type:"output_text",text:r.content,annotations:[]}]});
    for (const c of r.calls) output.push({id:"fc_"+id+output.length,type:"function_call",status:"completed",
      call_id:"call_"+id+output.length,name:c.name,arguments:JSON.stringify(c.arguments)});
    for (const [output_index,item] of output.entries()) {
      emit({type:"response.output_item.added",output_index,item:{...item,status:"in_progress",
        ...(item.type==="message" ? {content:[]} : {arguments:""})}});
      if (item.type==="message") emit({type:"response.output_text.delta",output_index,item_id:item.id,content_index:0,delta:r.content});
      emit({type:"response.output_item.done",output_index,item});
    }
    emit({type:"response.completed",response:{...response,status:"completed",output,usage}});
  }
  return new Response(body, {headers:{"Content-Type":"text/event-stream","Cache-Control":"no-cache"}});
}

export const MAX_REQUESTS = 4;
export const MAX_OUTPUT = 768;
export class TrialBridge {
  attempts = 0;
  corrected = 0;
  invalid = 0;
  answers = 0;
  error = "";
  exhausted = false;
  constructor(readonly model: string, readonly infer: (body: Message) => Promise<Message>) {}

  async respond(req: Request) {
    const path = new URL(req.url).pathname;
    if (path.endsWith("/messages/count_tokens")) return Response.json({input_tokens:Math.ceil((await req.text()).length/3)});
    const format = path.endsWith("/chat/completions") ? "chat" : path.endsWith("/messages") ? "messages"
      : path.endsWith("/responses") ? "responses" : undefined;
    if (!format || req.method !== "POST") return new Response("Unsupported route",{status:404});
    if (this.exhausted || this.error) return new Response("Trial closed",{status:400});
    try {
      const {messages,tools} = normalize(format, await req.json() as Message);
      let input = 0, output = 0;
      const reply = await checkedReply(async feedback => {
        if (this.attempts >= MAX_REQUESTS) {
          this.exhausted = true;
          throw Error("request limit");
        }
        this.attempts++;
        if (feedback) this.corrected++;
        const record = await this.infer({model:this.model,stream:false,think:false,
          messages:feedback ? [...messages,{role:"user",content:feedback}] : messages,
          tools:tools.map(fn => ({type:"function",function:fn})),
          options:{num_predict:MAX_OUTPUT,temperature:0,seed:42,num_ctx:16384}});
        if (!record.message || record.error) throw Error("inference error");
        input += record.prompt_eval_count ?? 0;
        output += record.eval_count ?? 0;
        return record;
      }, record => {
        if (record.done_reason === "length") throw new InvalidCall("Output limit reached. Make a smaller edit.");
        const batch = decode(record.message,tools);
        if (!batch.calls.length && !batch.content.trim()) throw new InvalidCall("Empty response.");
      });
      this.answers++;
      return stream(format,this.model,"bench"+this.attempts,{...decode(reply.message,tools),input,output});
    } catch (e) {
      if (e instanceof InvalidCall) { this.invalid++; this.exhausted = true; }
      else if (!this.exhausted) this.error = "transport";
      return Response.json({error:{message:this.error || "Model request budget or correction limit reached."}}, {status:400});
    }
  }
}
