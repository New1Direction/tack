/**
 * Text from the model or from tools is shown in the person's terminal, so it must not be able to drive
 * the terminal: no escape sequences (cursor moves that paint a fake prompt, OSC 52 clipboard writes,
 * hyperlinks, title changes) and no control characters (carriage return or backspace overwriting a line).
 * Everything goes except printable text, newline and tab. Bidirectional-override characters are removed too,
 * since they can make shown text read differently from what it is.
 */
const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;
const BIDI = /[‪-‮⁦-⁩]/g;

export function sanitize(text: string): string {
  return Bun.stripANSI(text).replace(/\r\n/g, "\n").replace(CONTROLS, "").replace(BIDI, "");
}
