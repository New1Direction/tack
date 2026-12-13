import type { RunJournal } from "./durable.ts";
import type { ChatView, QueuedMessage } from "./chat-view.ts";

/** An instruction stays pending until a model request checkpoint contains it.
 * Never interpret queued text as a local command, even on recovery. */
export class ChatQueue {
  private items: (QueuedMessage & { id: number })[] = [];
  constructor(private journal: RunJournal, private view: Pick<ChatView, "updateQueue">) {
    const records = journal.records;
    const checkpoint = records.findLast(r => r.state === "requested" && /^t\d+\.m$/.test(r.op));
    const delivered = new Set(records.filter(r => r.state === "delivering" && checkpoint && r.n < checkpoint.n).map(r => r.id));
    for (const r of records) if (r.state === "queued" && !delivered.has(r.n)) {
      this.items.push({ id: r.n, text: String(r.text), steer: !!r.steer });
    }
    view.updateQueue?.(this.items);
  }
  add(message: QueuedMessage) {
    const r = this.journal.record("chat.input", "queued", { ...message });
    this.items.push({ ...message, id: r.n });
    this.view.updateQueue?.(this.items);
  }
  take(steeringOnly: boolean) {
    const index = this.items.findIndex(m => !steeringOnly || m.steer);
    if (index < 0) return;
    const item = this.items[index]!;
    this.journal.record("chat.input", "delivering", { id: item.id });
    this.items.splice(index, 1);
    this.view.updateQueue?.(this.items);
    return item.text;
  }
}
