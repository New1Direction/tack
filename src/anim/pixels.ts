const cyan = ["0a1a1e", "0e3640", "135a68", "1a8396", "24afc6", "3ee6ff", "9ff2ff", "effeff"];
const fail = ["1e0d0b", "40160f", "6b2116", "9a2f1f", "cc4430", "ff6b5a", "ffb0a6", "fff0ee"];
export type Color = "truecolor" | "256" | "plain";

export function colorMode(tty: boolean, env: NodeJS.ProcessEnv): Color {
  if (!tty || env.NO_COLOR !== undefined || env.TERM === "dumb") return "plain";
  return /^(truecolor|24bit)$/i.test(env.COLORTERM || "") ? "truecolor" : "256";
}

export function synchronized(env: NodeJS.ProcessEnv): boolean {
  return /^(iTerm\.app|WezTerm|ghostty|vscode|kitty|foot|Alacritty)$/i.test(env.TERM_PROGRAM || "") ||
    /kitty|foot|ghostty/.test(env.TERM || "");
}
export function packet(s: string, sync: boolean): string {
  return s && sync ? "\x1b[?2026h" + s + "\x1b[?2026l" : s;
}

export class PixelGrid {
  readonly data: Float32Array;
  readonly h: number;
  readonly scale: number;
  constructor(readonly w: number, rows: number) {
    this.h = rows * 2;
    this.scale = Math.min(w / 136, this.h / 60);
    this.data = new Float32Array(w * this.h);
  }
  dot(x: number, y: number, value: number) {
    x = Math.round(x); y = Math.round(y);
    if (x >= 0 && y >= 0 && x < this.w && y < this.h) this.data[y * this.w + x] = value;
  }
}

const levels = [0, 95, 135, 175, 215, 255];
export function ink(hex: string, color: Color, bg = false): string {
  if (color === "plain") return "";
  const rgb = [0, 2, 4].map(i => parseInt(hex.slice(i, i + 2), 16));
  const [r, g, b] = rgb as [number, number, number];
  const base = bg ? 48 : 38;
  if (color === "truecolor") return `\x1b[${base};2;${r};${g};${b}m`;
  let best = Infinity, idx = 16;
  // The first sixteen entries are user-defined. Search the fixed xterm palette.
  for (let i = 16; i < 256; i++) {
    const j = i - 16, grey = 8 + 10 * (i - 232);
    const dr = r - (i >= 232 ? grey : levels[Math.floor(j / 36)]!);
    const dg = g - (i >= 232 ? grey : levels[Math.floor(j / 6) % 6]!);
    const db = b - (i >= 232 ? grey : levels[j % 6]!);
    const d = dr * dr + dg * dg + db * db;
    if (d < best) { best = d; idx = i; }
  }
  return `\x1b[${base};5;${idx}m`;
}

export const step = (v: number) => v < 0.04 ? 0 : 1 + Math.min(7, Math.floor(v * 8));

function styles(palette: string[], color: Color): string[] {
  const fg = palette.map(hex => ink(hex,color));
  const bg = palette.map(hex => ink(hex,color,true));
  const pairs: string[] = [];
  for (let top=0;top<=8;top++) for (let bottom=0;bottom<=8;bottom++) {
    // Reverse video puts the theme's default background in the top half.
    pairs.push(top ? "\x1b[0m"+fg[top-1]+(bottom?bg[bottom-1]:"") :
      bottom ? "\x1b[0;7m"+fg[bottom-1] : "\x1b[0m");
  }
  return pairs;
}

export class CellDiff {
  private previous: Uint8Array;
  private colors: string[][];
  private addresses: string[] = [];
  private row = -1;
  constructor(readonly w: number, rows: number, color: Color) {
    this.previous = new Uint8Array(w * rows);
    this.colors = [styles(cyan, color), styles(fail, color)];
  }

  draw(grid: PixelGrid, failed: boolean, row: number): string {
    if (row !== this.row) {
      this.row = row;
      this.addresses = Array.from({length:this.previous.length},(_,i)=>
        `\x1b[${row+Math.floor(i/this.w)};${1+i%this.w}H`);
    }
    // Group changed runs by ink. Truecolor costs up to two long escapes per
    // change. Each distinct pair now needs setting at most once per frame.
    const runs: string[] = Array(81).fill("");
    const offset = failed ? 81 : 0;
    for (let y=0,j=0;y<grid.h;y+=2) {
      const start=y*this.w;
      let last=-2,begin=0,pair=-1;
      for(let x=0;x<this.w;x++,j++) {
        const next=step(grid.data[start+x]!)*9+step(grid.data[start+this.w+x]!);
        const cell=next ? next+offset : 0;
        if (this.previous[j]===cell) continue;
        this.previous[j]=cell;
        if (next!==pair || j!==last+1) {
          if(pair>=0) runs[pair] += this.addresses[begin]+(pair?"▀":" ").repeat(last-begin+1);
          begin=j; pair=next;
        }
        last=j;
      }
      if(pair>=0) runs[pair] += this.addresses[begin]+(pair?"▀":" ").repeat(last-begin+1);
    }
    let out="";
    const palette=this.colors[+failed]!;
    for(let i=0;i<runs.length;i++) if(runs[i]) out+=palette[i]!+runs[i]!;
    return out && out+"\x1b[0m";
  }
}

/** The whole grid as one string per terminal row (two pixel rows each), for line-based renderers. */
export function gridLines(grid: PixelGrid, color: Color, failed: boolean): string[] {
  const palette = styles(failed ? fail : cyan, color);
  const lines: string[] = [];
  for (let y = 0; y < grid.h; y += 2) {
    let line = "", pair = -1;
    for (let x = 0; x < grid.w; x++) {
      const next = step(grid.data[y * grid.w + x]!) * 9 + step(grid.data[(y + 1) * grid.w + x] ?? 0);
      if (next !== pair) { line += palette[next]!; pair = next; }
      line += next ? "▀" : " ";
    }
    lines.push(line + "\x1b[0m");
  }
  return lines;
}

// Status/header text contains only single-column glyphs and foreground SGR.
// Keep both value and style so a phase change can recolor an unchanged digit.
export class TextDiff {
  private previous: string[] = [];
  private text?: string;

  draw(text: string, width: number, row: number): string {
    if (this.text === text) return "";
    this.text = text;
    let out = "", column = 0, last = -2, ink = "", active = "";
    for (const token of text.matchAll(/\x1b\[[\d;]+m|[^\x1b]/gu)) {
      const ch = token[0];
      if (ch.startsWith("\x1b")) { ink = ch === "\x1b[0m" ? "" : ch; continue; }
      if (column >= width) break;
      const style = ch === " " ? "" : ink;
      const cell = style + ch;
      if (cell !== this.previous[column]) {
        this.previous[column] = cell;
        if (column !== last + 1) out += `\x1b[${row};${column + 1}H`;
        if (style !== active) { out += style || "\x1b[0m"; active = style; }
        out += ch;
        last = column;
      }
      column++;
    }
    if (column < this.previous.length) {
      out += `\x1b[${row};${column + 1}H\x1b[K`;
      this.previous.length = column;
    }
    return active ? out + "\x1b[0m" : out;
  }
}
