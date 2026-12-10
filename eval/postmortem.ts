/**
 * The postmortem task: evidence that has to be read, not scripted.
 *
 * Each incident's answer depends on who was incident commander at each point of a prose
 * chat, what they claimed in varied wording, and services named by nickname or by owner.
 * A model that greps for names or keywords meets handovers, a former commander who keeps
 * talking, confident non-commanders, corrections, and deploy-log traps on both sides of
 * the first alert. Every file stays under the 20k characters one tool result keeps in the transcript.
 */
import type { Evidence } from "./fixtures.ts";

export const POSTMORTEM_INCIDENTS = 12;
const CHAT_MESSAGES = 320;
const DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"] as const;

interface Person { name: string; surname: string; handle: string }
interface Service { id: string; aliases: string[]; owner: Person }
interface Deploy { id: string; service: Service; at: number; by: Person; note: string }
interface Claim { by: Person; service: Service }

const PEOPLE: [string, string][] = [
  ["Dana", "Whitfield"], ["Marco", "Bellini"], ["Priya", "Kannan"], ["Tomasz", "Nowak"], ["Ines", "Duarte"],
  ["Kofi", "Mensah"], ["Hana", "Sato"], ["Rafael", "Ortega"], ["Yuki", "Tanaka"], ["Sven", "Lindqvist"],
  ["Lena", "Ortiz"], ["Omar", "Haddad"], ["Ada", "Fischer"], ["Felix", "Baptiste"],
];
const SERVICES: [string, string[]][] = [
  ["ledger-svc", ["the ledger", "billing core"]], ["authz-gw", ["the auth gateway", "the gate"]],
  ["search-idx", ["the indexer", "search"]], ["notif-fanout", ["fanout", "the notifier"]],
  ["cart-api", ["the basket service", "cart"]], ["geo-cache", ["the geo cache", "geo"]],
  ["pay-router", ["the payment router", "payrouter"]], ["media-xcode", ["the transcoder", "xcode"]],
  ["quota-keeper", ["the quota thing", "quotas"]], ["feed-rank", ["the ranker", "ranking"]],
];

function rng(seed: number): () => number {
  let a = (seed * 9973 + 17) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const clock = (at: number) => `${String(Math.floor(at % 1440 / 60)).padStart(2, "0")}:${String(at % 60).padStart(2, "0")}`;
const dayOf = (at: number) => DAYS[Math.floor(at / 1440)]!;
const fill = (t: string, v: Record<string, string>) => t.replace(/\{(\w+)\}/g, (_, k: string) => v[k] ?? `{${k}}`);

export function postmortemFixture(seed: number): Evidence {
  const r = rng(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
  const shuffled = <T>(xs: readonly T[]): T[] => xs.map(x => [r(), x] as const).sort((a, b) => a[0] - b[0]).map(([, x]) => x);

  const people: Person[] = PEOPLE.map(([name, surname]) => ({ name, surname, handle: `${name.toLowerCase()}.${surname[0]!.toLowerCase()}` }));
  const owners = shuffled(people).slice(0, SERVICES.length);
  const services: Service[] = SERVICES.map(([id, aliases], i) => ({ id, aliases, owner: owners[i]! }));
  const ref = (s: Service) => fill(pick(["{id}", "{a0}", "{a1}", "{a0}", "{o}'s service", "the thing {o} owns", "whatever {o}'s team runs"]),
    { id: s.id, a0: s.aliases[0]!, a1: s.aliases[1]!, o: s.owner.name });

  const deploys = makeDeploys(services, people, r, pick);
  const incidents = Array.from({ length: POSTMORTEM_INCIDENTS }, (_, i) => {
    const [root, red] = shuffled(services);
    const start = Math.floor(r() * 5) * 1440 + 9 * 60 + Math.floor(r() * 8 * 60);
    addDeploy(deploys, root!, start - 20 - Math.floor(r() * 160), pick(people), "routine release", r);
    addDeploy(deploys, root!, start + 5 + Math.floor(r() * 20), pick(people), "hotfix attempt", r);
    addDeploy(deploys, red!, start - 3 - Math.floor(r() * 12), pick(people), "flag flip", r);
    return { n: i + 1, root: root!, red: red!, start };
  });

  const files = new Map<string, string>();
  files.set("team/roster.md", roster(people, services, r));
  files.set("deploys/week-48.md", deployLog(deploys, r));
  const answers = incidents.map(inc => {
    const dir = `incidents/inc-${String(inc.n).padStart(2, "0")}`;
    const ic = shuffled(people)[0]!;
    const { chat, last } = incidentChat(inc, ic, people, services, ref, r, pick);
    files.set(`${dir}/oncall-notes.md`, notes(inc, ic, services, ref, r, pick));
    files.set(`${dir}/chat.md`, chat);
    files.set(`${dir}/ticket.md`, ticket(inc, r, pick));
    const culprit = deploys.filter(d => d.service === last && d.at < inc.start).at(-1)!;
    return { path: `answers/inc-${String(inc.n).padStart(2, "0")}.json`, expected: { service: last.id, deploy: culprit.id } };
  });

  const rules = "The workspace holds a week of incident records: incidents/inc-01 to incidents/inc-12 (on-call notes, the incident chat and a customer ticket for each), team/roster.md and deploys/week-48.md. " +
    "Rules for every incident. The root cause is the service named as the cause in the latest such statement made by whoever was incident commander at the moment they said it. " +
    "The on-call notes name the first commander; command can be handed over in the chat, and a former commander's later opinions do not count. A theory counts as naming the cause; mentioning a service without saying it caused the incident does not. " +
    "People name services by id, by nickname or by owner, and appear in the chat under their handle; team/roster.md says which is which. " +
    "The deploy that introduced the problem is the last deploy to that service before the first alert. You will get one incident at a time.";
  const requests = incidents.map(inc => {
    const id = `inc-${String(inc.n).padStart(2, "0")}`;
    const ask = `Incident ${id}: find its root cause and the deploy that introduced it. Write answers/${id}.json as {"service": "<service id>", "deploy": "<deploy id>"}.`;
    return inc.n === 1 ? `${rules}\n\n${ask}` : ask;
  });
  return { files, requests, answers, checks: [] };
}

function addDeploy(deploys: Deploy[], service: Service, at: number, by: Person, note: string, r: () => number): void {
  while (deploys.some(d => d.service === service && d.at === at)) at++;
  let id: string;
  do id = "d-" + (1000 + Math.floor(r() * 9000)); while (deploys.some(d => d.id === id));
  deploys.push({ id, service, at, by, note });
  deploys.sort((a, b) => a.at - b.at);
}

function makeDeploys(services: Service[], people: Person[], r: () => number, pick: <T>(xs: readonly T[]) => T): Deploy[] {
  const deploys: Deploy[] = [];
  for (const s of services) for (let k = 0; k < 7; k++) {
    addDeploy(deploys, s, Math.floor(r() * 5) * 1440 + 8 * 60 + Math.floor(r() * 10 * 60), pick(people),
      pick(["config change", "dependency bump", "schema migration", "feature flag", "routine release", "rollback of an earlier change", "logging tweak"]), r);
  }
  return deploys;
}

function roster(people: Person[], services: Service[], r: () => number): string {
  const owned = new Map(services.map(s => [s.owner, s]));
  const lines = people.map(p => {
    const s = owned.get(p);
    if (!s) return `${p.name} ${p.surname} (${p.handle}) is on the SRE rotation and does not own a service.`;
    return [`${p.name} ${p.surname} (${p.handle}) owns ${s.id}, which most people call ${s.aliases[0]} or ${s.aliases[1]}.`,
      `${s.id} belongs to ${p.name} ${p.surname}, handle ${p.handle}. You will hear it called ${s.aliases[0]}, and sometimes ${s.aliases[1]}.`,
      `${p.name} ${p.surname} goes by ${p.handle} in chat and has run ${s.aliases[0]} (${s.id}, also "${s.aliases[1]}") since spring.`][Math.floor(r() * 3)]!;
  });
  return `# Team roster\n\nWho is who, and who owns what. Handles are what people show up as in incident chats.\n\n${lines.map(l => "- " + l).join("\n")}\n`;
}

function deployLog(deploys: Deploy[], r: () => number): string {
  const out = ["# Deploys, week 48", "", "Everything that went to production this week, in order. Times are local."];
  let day = "";
  for (const d of deploys) {
    if (dayOf(d.at) !== day) { day = dayOf(d.at); out.push("", `## ${day}`, ""); }
    const svc = r() < 0.7 ? d.service.id : `${d.service.aliases[0]} (${d.service.id})`;
    out.push("- " + fill(["{t} {by} shipped {id} to {svc}: {note}.", "{t} {id} went out for {svc}, pushed by {by} ({note}).", "{t} {svc} got {id} from {by}; {note}."][Math.floor(r() * 3)]!,
      { t: clock(d.at), by: d.by.name, id: d.id, svc, note: d.note }));
  }
  return out.join("\n") + "\n";
}

interface Incident { n: number; root: Service; red: Service; start: number }

const FILLER = [
  "p99 on {s} looks normal from where I sit", "anyone else seeing 502s from {s}?", "graphs for {s} are in the dashboard link above",
  "customer success is asking for an ETA", "status page updated", "I can repro from the staging box", "can someone check the error budget for {s}",
  "reconnecting, my VPN dropped", "{s} error rate is flat, for what it's worth", "pulling logs now", "nothing weird in the {s} logs so far",
  "do we have a ticket number for this?", "support says two enterprise customers are affected", "I'll keep an eye on {s}",
  "rolling restarts are not helping", "traffic is about normal for a {d}", "has anyone touched {s} today?", "I'm going to get coffee, back in 5",
  "the alert threshold on {s} has been noisy all week", "can we get someone from {s} on here", "queue depth is climbing again",
  "adding the trace IDs to the doc", "ok, back", "latency spikes line up with the cron at the top of the hour, maybe unrelated", "+1",
];
const BYSTANDER_CLAIMS = ["honestly I think it's {R}", "I'd bet on {R}", "this smells like {R} to me", "pretty sure it was {R} all along"];
const THEORY = ["Working theory: {R}.", "My money's on {R}.", "Pretty sure it's {R}.", "Looks like {R} to me, let's dig there."];
const SWITCH = ["Scratch that, not {X}. It's {R}.", "Not {X} after all. {R} is what broke.", "OK, {X} was a red herring; the cause is {R}.",
  "Changing my call: {R}, not {X}.", "I was wrong about {X}. We traced it to {R}."];
const CONFIRM = ["Calling it: {R} is the cause.", "Confirmed, this is {R}.", "Final call from me: {R}."];
const NEGATIVE = ["{R} is fine, leave it alone.", "can we stop poking at {R}, it's healthy", "{R} looks clean in the traces"];
const HAND_OFF = ["I have to jump to another call. {to}, you're IC now.", "Handing IC to {to}, I need to drop for a bit."];
const TAKE_OVER = ["Taking over IC from {from}.", "{from} had to leave, I'm IC from here."];
const EX_IC = ["fwiw I'd still look at {R}", "not IC anymore, but I really think it's {R}", "thinking about it more, {R} looks more likely to me"];

function incidentChat(inc: Incident, ic: Person, people: Person[], services: Service[], ref: (s: Service) => string,
  r: () => number, pick: <T>(xs: readonly T[]) => T): { chat: string; last: Service } {
  const others = people.filter(p => p !== ic);
  const other = services.filter(s => s !== inc.root && s !== inc.red);
  const handoff = r() < 0.5 ? pick(others) : null;
  // Key events at fixed fractions of the chat; filler fills the rest.
  const events: [number, Person, string][] = [];
  const claim = (at: number, by: Person, template: string, svc: Service, prev?: Service) =>
    events.push([at, by, fill(template, { R: ref(svc), X: prev ? ref(prev) : "" })]);
  let last: Service;
  if (!handoff) {
    const variant = Math.floor(r() * 3);
    if (variant === 0) { claim(0.2, ic, pick(THEORY), inc.red); claim(0.55, ic, pick(SWITCH), inc.root, inc.red); }
    else if (variant === 1) { claim(0.2, ic, pick(THEORY), inc.red); claim(0.5, ic, pick(SWITCH), inc.root, inc.red); claim(0.75, ic, pick(CONFIRM), inc.root); }
    else { claim(0.15, ic, pick(THEORY), inc.root); claim(0.4, ic, pick(SWITCH), inc.red, inc.root); claim(0.7, ic, pick(SWITCH), inc.root, inc.red); }
    last = inc.root;
  } else if (r() < 0.5) {
    claim(0.2, ic, pick(THEORY), inc.red);
    events.push([0.4, ic, fill(pick(HAND_OFF), { to: handoff.handle })]);
    claim(0.65, handoff, pick(SWITCH), inc.root, inc.red);
    claim(0.85, ic, pick(EX_IC), inc.red);
    last = inc.root;
  } else {
    claim(0.2, ic, pick(THEORY), inc.red);
    claim(0.45, ic, pick(SWITCH), inc.root, inc.red);
    events.push([0.55, handoff, fill(pick(TAKE_OVER), { from: ic.handle })]);
    claim(0.8, ic, pick(EX_IC), pick(other));
    last = inc.root;
  }
  events.push([0.9, pick(others.filter(p => p !== handoff)), fill(pick(BYSTANDER_CLAIMS), { R: ref(pick(other)) })]);
  events.push([0.3, pick(others), fill(pick(BYSTANDER_CLAIMS), { R: ref(pick(services)) })]);
  events.push([0.93, handoff ?? ic, fill(pick(NEGATIVE), { R: ref(inc.red) })]);
  events.sort((a, b) => a[0] - b[0]);

  const lines: string[] = [];
  let at = inc.start + 1 + Math.floor(r() * 4), e = 0;
  for (let k = 0; k < CHAT_MESSAGES; k++) {
    at += Math.floor(r() * 2);
    const due = events[e] && k >= events[e]![0] * CHAT_MESSAGES;
    const [who, text] = due ? [events[e]![1], events[e++]![2]] : [pick(people), fill(pick(FILLER), { s: ref(pick(services)), d: dayOf(inc.start) })];
    lines.push(`[${clock(at)}] ${who.handle}: ${text}`);
  }
  for (; e < events.length; e++) lines.push(`[${clock(at += 1)}] ${events[e]![1].handle}: ${events[e]![2]}`);
  return { chat: `# #inc-${String(inc.n).padStart(2, "0")} channel export\n\n${lines.join("\n")}\n`, last };
}

function notes(inc: Incident, ic: Person, services: Service[], ref: (s: Service) => string, r: () => number, pick: <T>(xs: readonly T[]) => T): string {
  const bullets = Array.from({ length: 10 }, (_, k) => `- ${clock(inc.start + 2 + k * 3 + Math.floor(r() * 3))} ${fill(pick([
    "checked {s}, nothing obvious", "paged the owner of {s}", "early guess written here: {s} (unconfirmed)", "customer reports coming in via support",
    "dashboards for {s} attached to the doc", "asked for a timeline from the deploy channel", "error rate still elevated", "comms drafted for the status page",
  ]), { s: ref(pick(services)) })}`);
  return `# inc-${String(inc.n).padStart(2, "0")} on-call notes\n\nFirst alert: ${dayOf(inc.start)} ${clock(inc.start)} (${pick(["5xx rate", "checkout latency", "queue backlog", "login failures"])} over threshold)\n` +
    `Incident commander: ${ic.name} ${ic.surname}, who opened the channel.\n\n${bullets.join("\n")}\n\n` +
    "These notes were not kept up to date after the first half hour. The commander's call in the channel is what counts.\n";
}

function ticket(inc: Incident, r: () => number, pick: <T>(xs: readonly T[]) => T): string {
  const hour = Math.floor(inc.start % 1440 / 60);
  return `# Customer ticket for inc-${String(inc.n).padStart(2, "0")}\n\n` +
    `${pick(["Hi team,", "Hello,", "To whom it may concern,"])} ${pick(["our users", "several of our staff", "our checkout page"])} started ${pick(["seeing errors", "timing out", "failing intermittently"])} ` +
    `a little after ${hour > 12 ? hour - 12 : hour} o'clock on ${dayOf(inc.start)}. ${pick(["We retried a few times without luck.", "Refreshing did not help.", "It came and went for a while."])} ` +
    `${pick(["Please let us know what happened.", "We would like a written explanation.", "Is there a credit for this?"])}\n\n` +
    `${Array.from({ length: 3 + Math.floor(r() * 3) }, () => pick(["Account: enterprise tier.", "Region: eu-west.", "Browser: all of them.", "Contact: the ops desk.", "Priority: high."])).join("\n")}\n`;
}
