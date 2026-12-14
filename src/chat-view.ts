/** What a run needs from the terminal chat. Types only: importing this never loads the terminal UI library. */
import type { AnimEvent } from "./anim/state.ts";
import type { EscapeRequest } from "./tools.ts";
import type { ToolCall, ToolResult } from "./types.ts";
import type { ChatCommand, ModelChoice } from "./chat-commands.ts";
import type { ProviderChoice } from "./chat-providers.ts";

export interface QueuedMessage { text: string; steer: boolean }
export interface ChatActions {
  runId: string;
  enqueue(message: QueuedMessage): void;
  interrupt(): void;
  changes(command: string, args: string): string;
}

export interface UsageDetail {
  input: number; window: number; output: number; cached: number; cost: string;
  breakdown: string; totals: string;
}
export interface ChatView {
  /** The next message the person sends; null when they quit. */
  read(): Promise<string | null>;
  commands?(commands: ChatCommand[]): void;
  chooseProvider?(choices: ProviderChoice[], login: boolean): Promise<string | null>;
  readPrivate?(title: string, hint: string, signal?: AbortSignal): Promise<string | null>;
  readPrompt?(title: string, hint: string, opts?: { optional?: boolean }): Promise<string | null>;
  restoreDraft?(text: string): void;
  chooseModel?(choices: ModelChoice[]): Promise<ModelChoice | null>;
  chooseEffort?(levels: string[], current: string): Promise<string | null>;
  setModel?(choice: ModelChoice, effort?: string): void;
  setWorkspace?(workspace: string): void;
  chooseWorkspace?(): Promise<string | null>;
  clear?(): void;
  /** Asks the person to approve; only typing yes and Enter approves. */
  approve(request: EscapeRequest): Promise<boolean>;
  event(event: AnimEvent): void;
  retry?(info: { attempt: number; waitMs: number; reason: string }): void;
  activity(text: string): void;
  toolCall(call: ToolCall): void;
  toolResult(result: ToolResult, ok?: boolean): void;
  /** Reply text as it streams in. */
  replyDelta(delta: string): void;
  /** The stream restarted: drop the partial reply. */
  replyReset(): void;
  /** The whole reply, once complete. Replaces a streamed partial. */
  reply(text: string): void;
  meter(tokens: string, cost: string, usage?: UsageDetail): void;
  preview?(chunk: string): void;
  change?(edit: import("./changes.ts").Change): void;
  controls?(actions: ChatActions | undefined): void;
  local?(command: string, args: string): Promise<string>;
  updateQueue?(messages: QueuedMessage[]): void;
  close(): void;
}

/** Loads the terminal UI only when a chat actually opens. */
export async function openChatView(workspace: string, model: string, effort?: string): Promise<ChatView> {
  const { TuiChat } = await import("./tui/chat.ts");
  return new TuiChat(workspace, model, effort);
}
