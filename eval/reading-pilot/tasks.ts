/**
 * Reading pilot tasks: the answer is a table whose entries are stated across many long documents, with
 * distractors (old values, rejected proposals, later corrections). Nothing in the code points at the answer,
 * so the model has to read the documents themselves. The control arm gets the same fact sentences, in the
 * same order, without the surrounding prose.
 */
import { fillerDoc, int, pick, rng, type Rng } from "../context-pilot/filler.ts";

export type Files = Record<string, string>;
export type Table = Record<string, string>;

export interface ReadingTask {
  id: string;
  /** What the model is told. */
  issue: string;
  /** The Python module the model fills in, and the name of its dict. */
  module: string;
  variable: string;
  truth: Table;
  /** Full repo: long documents with the facts buried in them. */
  docs: Files;
  /** Control: the fact sentences only, in the same order, one file. */
  facts: string;
}

interface Doc { path: string; title: string; facts: string[]; paragraphs: number }

/** Writes each doc as long prose with its fact sentences spread through it; returns the docs and the facts file. */
function render(r: Rng, docs: Doc[], scale: number): { docs: Files; facts: string } {
  const files: Files = {};
  const facts: string[] = [];
  for (const d of docs) {
    const paras = fillerDoc(r, d.title, Math.round(d.paragraphs * scale)).split("\n\n");
    const slots = d.facts.map(() => int(r, 1, paras.length - 1)).sort((a, b) => a - b);
    // Insert from the end so earlier positions stay valid; facts keep their order.
    for (let i = d.facts.length - 1; i >= 0; i--) paras.splice(slots[i]!, 0, d.facts[i]!);
    files[d.path] = paras.join("\n\n");
    if (d.facts.length) facts.push(`## ${d.path}\n\n${d.facts.join("\n")}\n`);
  }
  return { docs: files, facts: `# Facts\n\nThe sentences from each document that matter, in order.\n\n${facts.join("\n")}` };
}

const rate = (r: Rng) => `0.${int(r, 15, 27)}`;

function vat(seed: number, scale: number): ReadingTask {
  const r = rng(seed);
  const countries: [string, string][] = [["at", "Austria"], ["be", "Belgium"], ["bg", "Bulgaria"], ["cz", "Czechia"], ["de", "Germany"],
    ["dk", "Denmark"], ["ee", "Estonia"], ["es", "Spain"], ["fi", "Finland"], ["fr", "France"], ["gr", "Greece"], ["hr", "Croatia"],
    ["hu", "Hungary"], ["ie", "Ireland"], ["it", "Italy"], ["lt", "Lithuania"], ["lu", "Luxembourg"], ["lv", "Latvia"], ["mt", "Malta"],
    ["nl", "Netherlands"], ["pl", "Poland"], ["pt", "Portugal"], ["ro", "Romania"], ["se", "Sweden"]];
  const truth: Table = {}, docs: Doc[] = [], updates: string[] = [];
  for (const [cc, name] of countries) {
    const now = rate(r);
    let old = rate(r); while (old === now) old = rate(r);
    let proposed = rate(r); while (proposed === now) proposed = rate(r);
    truth[cc] = now;
    docs.push({ path: `docs/memos/${cc}.md`, title: `${name}: VAT memo`, paragraphs: 52, facts: [
      `Until 2019 the standard VAT rate in ${name} was ${old}.`,
      `A proposal to set the ${name} standard rate to ${proposed} was rejected by parliament.`,
      `Since 2020 the standard VAT rate in ${name} has been ${now}.`,
    ] });
    if (r() < 0.35) {
      let next = rate(r); while (next === now) next = rate(r);
      truth[cc] = next;
      updates.push(`From 1 March 2026 the standard VAT rate in ${name} is ${next}, replacing ${now}.`);
    }
  }
  docs.push({ path: "docs/memos/updates-2026.md", title: "VAT changes in 2026", paragraphs: 40, facts: updates });
  const { docs: files, facts } = render(r, docs, scale);
  return { id: "vat", module: "billing/rates.py", variable: "RATES", truth, docs: files, facts,
    issue: "Fill in RATES in billing/rates.py: the current standard VAT rate for every country that has a memo in docs/memos/, " +
      "keyed by the memo's two-letter file name, as a string such as \"0.21\". The memos and docs/memos/updates-2026.md are the only source; " +
      "later changes replace earlier rates. Every entry is checked." };
}

function oncall(seed: number, scale: number): ReadingTask {
  const r = rng(seed);
  const services = ["payments", "search", "auth", "ingest", "billing", "mobile-api", "exports", "notifications", "reports", "gateway"];
  const people = ["Priya", "Tom", "Ana", "Kenji", "Lucia", "Omar", "Mei", "Jonas", "Sara", "Diego", "Ines", "Felix"];
  const truth: Table = {}, docs: Doc[] = [];
  for (let w = 1; w <= 16; w++) {
    const facts: string[] = [];
    const take = w === 1 ? services : services.filter(() => r() < 0.4);
    for (const s of take) {
      const p = pick(r, people);
      facts.push(`For ${s}, ${p} takes the pager this week.`);
      truth[s] = p;
      if (r() < 0.25) {
        let q = pick(r, people); while (q === p) q = pick(r, people);
        facts.push(`Correction: ${q} covers ${s} instead of ${p} from Thursday.`);
        truth[s] = q;
      }
    }
    docs.push({ path: `docs/handoffs/week-${String(w).padStart(2, "0")}.md`, title: `On-call handoff, week ${w}`, paragraphs: 80, facts });
  }
  const { docs: files, facts } = render(r, docs, scale);
  return { id: "oncall", module: "ops/oncall.py", variable: "CURRENT", truth, docs: files, facts,
    issue: "Fill in CURRENT in ops/oncall.py: who holds the pager for each service right now, after the last handoff note, " +
      "as a dict from service name to first name. The notes are in docs/handoffs/, one per week, in order; a correction replaces " +
      "the assignment it names. Every service is checked." };
}

function limits(seed: number, scale: number): ReadingTask {
  const r = rng(seed);
  const services = ["accounts", "audit", "catalog", "checkout", "coupons", "deliveries", "documents", "events", "feeds", "files",
    "inventory", "invoices", "ledger", "messages", "orders", "pricing", "profiles", "refunds", "returns", "webhooks"];
  const gw = { s: String(int(r, 20, 60)), m: String(int(r, 600, 2400)) };
  const truth: Table = {}, docs: Doc[] = [];
  docs.push({ path: "docs/services/gateway.md", title: "Gateway", paragraphs: 50, facts: [
    `Gateway defaults: bursts up to ${gw.s} requests per second and ${gw.m} requests per minute sustained.`,
  ] });
  for (const s of services) {
    const facts: string[] = [];
    if (r() < 0.3) {
      facts.push(`Like most internal services, ${s} uses the gateway defaults for rate limits.`);
      truth[s] = `${gw.s}/${gw.m}`;
    } else {
      const ps = String(int(r, 5, 80)), pm = String(int(r, 300, 4800));
      facts.push(`${s} caps bursts at ${ps} requests per second and sustained traffic at ${pm} requests per minute.`);
      truth[s] = `${ps}/${pm}`;
    }
    facts.push(`In staging, ${s} allows twice its production limits.`);
    docs.push({ path: `docs/services/${s}.md`, title: `Service: ${s}`, paragraphs: 62, facts });
  }
  const { docs: files, facts } = render(r, docs, scale);
  return { id: "limits", module: "platform/limits.py", variable: "LIMITS", truth, docs: files, facts,
    issue: "Fill in LIMITS in platform/limits.py: each service's production rate limit from its page in docs/services/, " +
      "as \"<per second>/<per minute>\", for example \"40/1200\". Services that use the gateway defaults get those values. " +
      "Every service except the gateway itself is checked." };
}

function deprecations(seed: number, scale: number): ReadingTask {
  const r = rng(seed);
  const endpoints = Array.from({ length: 25 }, (_, i) => `/v1/${pick(r, ["invoices", "orders", "users", "reports", "files"])}/${["export", "bulk", "search", "archive", "sync"][i % 5]}-${i + 1}`);
  const status: Table = Object.fromEntries(endpoints.map((e) => [e, "active"]));
  const releases: string[][] = Array.from({ length: 60 }, () => []);
  for (const e of endpoints) {
    if (r() < 0.25) continue;
    let at = int(r, 0, 40);
    releases[at]!.push(`${e} is deprecated.`); status[e] = "deprecated";
    const next = r();
    if (next < 0.3) { at = int(r, at + 1, 55); releases[at]!.push(`${e} is no longer deprecated; it stays supported.`); status[e] = "active"; }
    else if (next < 0.65) { at = int(r, at + 1, 58); releases[at]!.push(`${e} is removed.`); status[e] = "removed"; }
  }
  const docs: Doc[] = [];
  for (let f = 0; f < 6; f++) {
    const facts: string[] = [];
    for (let i = f * 10; i < f * 10 + 10; i++) for (const line of releases[i]!) facts.push(`Release 4.${i}: ${line}`);
    docs.push({ path: `docs/changelog/4.${f * 10}-4.${f * 10 + 9}.md`, title: `Changelog 4.${f * 10} to 4.${f * 10 + 9}`, paragraphs: 215, facts });
  }
  const { docs: files, facts } = render(r, docs, scale);
  return { id: "deprecations", module: "api/status.py", variable: "STATUS", truth: status, docs: files, facts,
    issue: "Fill in STATUS in api/status.py: the current status of each of these endpoints after release 4.59, as \"active\", " +
      "\"deprecated\" or \"removed\": " + endpoints.join(", ") + ". The changelog in docs/changelog/ is the only source, in release order; " +
      "an endpoint never mentioned is active. Every endpoint is checked." };
}

function owners(seed: number, scale: number): ReadingTask {
  const r = rng(seed);
  const teams = ["atlas", "beacon", "cobalt", "delta", "ember", "fjord", "garnet", "harbor", "indigo", "juniper"];
  const tables = Array.from({ length: 30 }, (_, i) => `${pick(r, ["fact", "dim", "raw", "agg"])}_${pick(r, ["orders", "users", "events", "payments", "sessions", "refunds"])}_${i + 1}`);
  const truth: Table = {};
  const owned = new Map<string, string[]>(teams.map((t) => [t, []]));
  for (const t of tables) { const team = pick(r, teams); owned.get(team)!.push(t); truth[t] = team; }
  const docs: Doc[] = teams.map((team) => ({ path: `docs/teams/${team}.md`, title: `Team ${team}`, paragraphs: 112,
    facts: owned.get(team)!.length ? [`Team ${team} owns these tables: ${owned.get(team)!.join(", ")}.`] : [`Team ${team} owns no tables yet.`] }));
  const reorg: string[] = [];
  for (const t of tables) {
    if (r() > 0.35) continue;
    const from = truth[t]!;
    let to = pick(r, teams); while (to === from) to = pick(r, teams);
    reorg.push(`${t} moves from ${from} to ${to}.`);
    truth[t] = to;
    if (r() < 0.3) { reorg.push(`Reverted: ${t} stays with ${from} after all.`); truth[t] = from; }
  }
  docs.push({ path: "docs/teams/reorg-2026.md", title: "Reorganisation, 2026", paragraphs: 110, facts: reorg });
  const { docs: files, facts } = render(r, docs, scale);
  return { id: "owners", module: "data/owners.py", variable: "OWNER", truth, docs: files, facts,
    issue: "Fill in OWNER in data/owners.py: the team that owns each table today, as a dict from table name to team name. " +
      "Team pages in docs/teams/ list what each team owned; docs/teams/reorg-2026.md moves tables between teams, in order. " +
      "Every table is checked." };
}

export const SEED = 20261211;
/** The tasks with their documents' prose scaled by `scale` (1: about 100k tokens each). Truth and facts don't change. */
export function buildTasks(scale = 1): ReadingTask[] {
  return [vat(SEED, scale), oncall(SEED + 1, scale), limits(SEED + 2, scale), deprecations(SEED + 3, scale), owners(SEED + 4, scale)];
}
export const TASKS: readonly ReadingTask[] = buildTasks();
