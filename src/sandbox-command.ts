/**
 * `/sandbox on`, `/sandbox off` and `/sandbox` (status), typed by the person in a chat.
 * They are read from the chat input only, never from model output, so the model
 * cannot switch the sandbox itself.
 */
export type SandboxCommand = "on" | "off" | "status";

const PATTERN = /^\/sandbox(?:\s+(on|off))?$/i;

export function parseSandboxCommand(text: string): SandboxCommand | null {
  const m = PATTERN.exec(text.trim());
  if (!m) return null;
  return m[1] ? (m[1].toLowerCase() as "on" | "off") : "status";
}

/** What the model is told after the person switches the sandbox. */
export function sandboxNote(on: boolean): string {
  return on
    ? "the person turned the OS sandbox back on. bash and the file tools are restricted again as their descriptions say."
    : "the person turned the OS sandbox off for now. bash and the file tools run with the host user's full file system and network access until it is turned back on; bash_outside_sandbox is not needed meanwhile.";
}
