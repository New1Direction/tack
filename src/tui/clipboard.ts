import type { Terminal } from "@earendil-works/pi-tui";

// Never write to a remote Mac's pasteboard on behalf of an SSH client.
export const localMac = process.platform === "darwin" && !process.env.SSH_CONNECTION && !process.env.SSH_CLIENT && !process.env.SSH_TTY;

async function pbcopy(text: string): Promise<boolean> {
  const child = Bun.spawn(["/usr/bin/pbcopy"], {
    stdin: new Blob([text]), stdout: "ignore", stderr: "ignore", timeout: 3000,
    env: { LANG: "en_US.UTF-8" },
  });
  return await child.exited === 0;
}

/** Only an explicit copy command or a mouse selection should reach this function. */
export async function copyText(terminal: Pick<Terminal, "write">, text: string,
  native: false | ((text: string) => Promise<boolean>) = localMac && pbcopy): Promise<true | string> {
  if (native) {
    try { if (await native(text)) return true; } catch { /* try the terminal instead */ }
  }
  try {
    terminal.write("\x1b]52;c;" + Buffer.from(text).toString("base64") + "\x07");
    return "Copy requested · requires terminal OSC 52 support";
  } catch { return "Clipboard unavailable"; }
}
