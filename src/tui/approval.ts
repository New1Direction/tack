/**
 * The yes-and-Enter gate for approvals, kept apart from rendering so it can be tested.
 *
 * Only keys the person types count. A key counts only if it arrived alone in its own read from the
 * terminal: typing produces one key per read, while a paste (bracketed or not) or text injected into the
 * terminal arrives as one read holding several keys. Anything pasted is ignored and clears what was typed,
 * so pasting "yes" and Enter never approves, with or without bracketed paste.
 */
import { decodePrintableKey, isKeyRelease, matchesKey } from "@earendil-works/pi-tui";

export type GateResult = "approve" | "deny" | "typing" | "ignored";
const BRACKETED_PASTE = "\x1b[200~";
const MAX_TYPED = 16;

export class ApprovalGate {
  private typed = "";

  get text(): string { return this.typed; }

  /**
   * One key as the view received it, and the raw read it came from. Enter approves only if the
   * typed text is "yes"; Enter on anything else, or Escape, denies.
   */
  key(data: string, rawRead: string): GateResult {
    if (isKeyRelease(data)) return "ignored";
    if (data.startsWith(BRACKETED_PASTE) || data !== rawRead) {
      this.typed = "";
      return "ignored";
    }
    if (matchesKey(data, "enter")) return this.typed.trim().toLowerCase() === "yes" ? "approve" : "deny";
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) return "deny";
    if (matchesKey(data, "backspace")) {
      this.typed = this.typed.slice(0, -1);
      return "typing";
    }
    // A plain key arrives as itself; with the kitty keyboard protocol it arrives encoded.
    const ch = decodePrintableKey(data) ?? (/^[\x20-\x7e]$/.test(data) ? data : undefined);
    if (ch === undefined || ch.length !== 1 || this.typed.length >= MAX_TYPED) return "ignored";
    this.typed += ch;
    return "typing";
  }
}

/**
 * Remembers the most recent raw read from stdin. Installed ahead of the view's own reader, so when a
 * key reaches the view, `last` is the read it came from.
 */
export class RawReads {
  last = "";
  private readonly listener = (chunk: Buffer | string) => { this.last = chunk.toString(); };
  attach(stream: NodeJS.ReadStream): void { stream.prependListener("data", this.listener); }
  detach(stream: NodeJS.ReadStream): void { stream.off("data", this.listener); }
}
