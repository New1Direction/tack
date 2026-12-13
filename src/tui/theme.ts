import { terminalColor } from "../anim/display.ts";
import { sanitize } from "../sanitize.ts";

export let color = terminalColor();
let hue = "36";
export function setTheme(theme?: string) {
  color = theme === "plain" ? "plain" : terminalColor();
  hue = theme === "violet" ? "35" : theme === "amber" ? "33" : "36";
}
export const style = (code: string) => (s: string) => color === "plain" ? s : `\x1b[${code.replace(/^36/, hue)}m${s}\x1b[0m`;
export const accent = style("36"), muted = style("2"), bold = style("1"), warn = style("33;1");
export const accentBold = style("36;1"), success = style("32"), failure = style("31;1");
export const singleLine = (s: string) => sanitize(s).replace(/[\n\t]/g, " ");
