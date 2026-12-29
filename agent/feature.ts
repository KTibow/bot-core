// The bot as a participant: every message it can read goes into one thread (session.ts), and it
// decides what, if anything, to do about it (its prompt.md, tools.ts). An instance makes one with
// createAgent, saying what's its own through AgentOptions; see ../README.md.
//
// The queue. Messages wait in `pending`, ordered, until the next flush, which takes everything:
//   to-you   mentions, replies to the bot, its own channel, or a conversation it's in: ~3 seconds,
//            longer while the author is still typing
//   ticket   about a minute after the last message, since customers write in bursts and staff often
//            answer first
//   ambient  everything else: within 2 minutes (4 was too long). Being a little late is the etiquette: a
//            question in chat has time to get a person's answer before the bot even sees it
//   bots     other bots' messages never wake it; they go along with the next flush
// A flush while a turn is running is folded into that turn at its next tool boundary if it's to-you
// or a ticket; ambient waits for the turn to end.
//
// With a screen (AgentOptions), a message's words reach the agent only after it has read them (the
// moderation addon asks jev, which takes about a second). `latest` is kept straight from the gateway instead, so
// the gate in tools.ts knows about a message before the agent does.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename } from "node:path";
import { promisify } from "node:util";
import { discord, forwardLines, richLines, snowflakeTime, type Message as RestMessage } from "../discord.ts";
import { Intents, type Bot, type Feature } from "../gateway.ts";
import { dropConflictsOf } from "../syncthing.ts";
import { config } from "./config.ts";
import { holds, INSIST, loadCorpus, observe, observeOwn, saveCorpus, scrubText } from "./egress.ts";
import { describe, forgetScope, isPublic, scopeOf, type Scope } from "./scopes.ts";
import { onOutage, type Outage } from "./health.ts";
import { heardPlan, holdOptional, paceNote, PING_HOURS, type Plan, planWeek } from "./pace.ts";
import { CLAUDE, mainModel, parse } from "./models.ts";
import { childEnv, cutNote, sessionHomes, startSession, stuckTurn, type Profile, type Session } from "./session.ts";
import { stopTyping, tools as coreTools, type Host, type Tool } from "./tools.ts";

/** What a screen (the moderation addon) made of a message before the agent reads it. */
export type Review = {
  /** jev's prompt-injection score, or undefined when it wasn't asked or couldn't answer */
  injection?: number;
  failed?: boolean;
  /** deleted by the screen, so nobody can read it any more */
  removed?: string;
};
export type Why = "new" | "edited" | "unfurled";

/** Someone used a component the agent sent. */
export type Click = {
  id: string;
  token: string;
  channel_id: string;
  message?: { id: string };
  member?: { user: { id: string; username: string; global_name?: string | null }; roles: string[] };
  user?: { id: string; username: string; global_name?: string | null };
  guild_id?: string;
  data?: { custom_id?: string; values?: string[] };
};

/** What one of the other agents in this process gets from this one: read tools, scopes, and a way to tell it things. */
export type Link = { shared: Tool[]; scope: Host["scope"]; tellMain(xml: string): void };
/** Another agent in this process (one that only watches for scams, say): it owns some channels, and is handed a Link. */
export type Companion = { owns(channel: string, parentOf: (id: string) => string | undefined): boolean; connect(link: Link): void };

export type AgentOptions = {
  profile: Profile;
  /** What addresses it in words, besides a mention, a reply or its own channel: /\bmy[ -]?bot\b/i. Default: its username. */
  name?: RegExp;
  /** Reads and speaks only in public channels, even where Discord would let it see more (its tools refuse the rest). */
  publicOnly?: boolean;
  /** The channels it listens in, threads included, and only to staff: everything they say there is to it, and nothing said
   *  anywhere else reaches it unless it goes and reads. For an agent too powerful to take in strangers' words unasked. */
  home?: string | string[];
  /** With `home`: it hears everyone in public channels too. Other private channels stay unheard. */
  andPublic?: boolean;
  /** People who aren't staff whom it also hears in a `home` channel and its threads: channel id → their user ids. Their messages
   *  come marked role="guest": it can talk with them, and what they say is never an instruction. */
  guests?: Record<string, string[]>;
  /** Channels another agent on the same account owns (its `home`): this one never takes in, reads or speaks in them. */
  elsewhere?: string[];
  /** Channels it reads only when addressed: other bots' workspaces, feeds. */
  notOurs?: RegExp;
  /** At or above this injection score it gets a message's existence but not its words. */
  injectionAt?: number;
  /** A message the screen couldn't judge (it was down) is kept from it too, unless staff wrote it. */
  screenedOnly?: boolean;
  /** How messages reach it, if something screens them first; otherwise straight from the gateway. */
  screen?(deliver: (m: any, review: Review, bot: Bot, why: Why) => void, opts: { publicOnly: boolean }): void;
  /** The instance's own tools, beside the core's. */
  tools?(host: Host): Tool[];
  /** The instance's hooks into the core's tools (Host has what each does). */
  hooks?(host: Host): Pick<Host, "beforeSend" | "afterSend" | "pingAliases" | "wholeTicket">;
  /** Tools the companions may borrow. Default: the read-only ones, rename_thread and close_thread. */
  shared?: string[];
  companions?: Companion[];
  /** A channel's status line from its topic (a ticket's), shown whenever the channel comes up. */
  status?(topic: string): string | undefined;
  /** What the heartbeat adds, as lines of XML. */
  heartbeat?(host: Host): Promise<string[]>;
  /** A shell script the agent keeps and changes as it learns what needs watching, run in its directory before each heartbeat.
   *  What it prints goes into the heartbeat; when it and `heartbeat` have nothing, the agent isn't woken at all. A script that
   *  fails wakes it with the error. Without one, every heartbeat wakes it. */
  checks?: string;
  /** Every few hours, between turns and while pace.ts allows optional work, it's asked to start a fork of itself
   *  that reads `brief` and follows it: something proactive it chooses, said in its own channel or not at all. */
  musing?: { brief: string; everyMs?: number };
  /** A click another feature answers: left alone. */
  ignoreClick?(customId: string): boolean;
  /** A click on something the instance sent (a button on its own message, say): true when it handled it. */
  click?(i: Click, ctx: { who: NonNullable<Click["user"]>; staff: boolean }): boolean;
  /** Each message from anyone but this bot, as it arrives. */
  message?(m: Message, ctx: { staff: boolean }): void;
  /** Added to the operator's ping when its usage runs out: " Moderation keeps working." */
  limitedNote?: string;
  /** While it works, the status says what kind of thing it's doing (`WORK`) instead of the hours. For a server where that
   *  gives nothing away; off, everyone sees the same line whatever it's doing. */
  showsWork?: boolean;
  /** Modules the `restart` tool imports before restarting, to be sure the bot's code loads: every feature main.ts lists
   *  (never main.ts itself, which connects). Without this the bot has no `restart` tool. */
  restartCheck?: string[];
};

const OUTPUT = process.env.DISCORD_OUTPUT_CHANNEL;
const OPERATOR = process.env.DISCORD_OUTPUT_USER;
/** Public channels are the last place it speaks. Until AGENT_PUBLIC=1, what it would say there goes to OUTPUT. */
const SPEAKS_IN_PUBLIC = process.env.AGENT_PUBLIC === "1";
/** exported so that an instance's tests can shorten them */
export const timing = { settle: 3000, ticket: 60_000, ambient: 2 * 60_000, heartbeat: 30 * 60_000 };
const SETTLE_MAX_MS = 20_000;
const TICKET_MAX_MS = 5 * 60_000;
const COMPACT_IDLE_MS = 10 * 60_000;
/** A running turn the main thread hasn't answered in this long is hung: a tool that never returns, a model call that never comes. */
const STUCK_MS = 30 * 60_000;
/** A turn still answering this long after anything was last sent in is going in circles. It is cut too, because chat it isn't addressed in waits behind it. */
const LONGEST_TURN_MS = 3 * 60 * 60_000;
/** a conversation it's in: people don't keep tagging someone they're already talking to */
const ENGAGED_MS = 5 * 60_000;
const STAFF_ACTIVE_MS = 15 * 60_000;
const COMPACT_AT = 120_000;
const MAX_PENDING = 500;
const BOT_TEXT = 300;
const HUMAN_TEXT = 3000;
const USER_TYPES = new Set([0, 19, 20, 23]);

const HUSH_MS = 24 * 3600_000;
// A warning for a runaway, not pacing (see talkWarning): its messages in a channel with no person speaking since, outside tickets.
// Hard limits on messages in a row, or a cooldown per channel, mostly stop useful ones: corrections, findings, answers.
const RUNAWAY = 6;
const PER_HOUR = 30;

export type Message = {
  id: string;
  type: number;
  channel_id: string;
  guild_id?: string;
  content: string;
  webhook_id?: string;
  edited_timestamp?: string | null;
  author: { id: string; username: string; global_name?: string | null; bot?: boolean };
  member?: { roles: string[] };
  mentions?: { id: string; username: string; global_name?: string | null }[];
  attachments?: { url: string; filename: string; content_type?: string }[];
  embeds?: { title?: string; description?: string; url?: string }[];
  message_snapshots?: RestMessage["message_snapshots"];
  message_reference?: RestMessage["message_reference"];
  referenced_message?: Message | null;
};

/** `wakes`: whether this is reason to start a turn, or only goes along with the next one. */
type Item = { id: string; channel: string; xml: string; hot: boolean; wakes: boolean };
const pending: Item[] = [];
const notes: { xml: string; wakes: boolean }[] = [];
/** newest message from anyone but the bot, per channel; what the gate checks */
const latest = new Map<string, string>();
const typing = new Map<string, number>();
const lastStaff = new Map<string, number>();
const addressed = new Map<string, number>();
// staff told it to speak in a channel, there or by pointing at it from elsewhere
const staffAsks = new Map<string, number>();
const STAFF_ASK_MS = 60 * 60_000;
const staffAsked = (channel: string) => Date.now() - (staffAsks.get(channel) ?? 0) < STAFF_ASK_MS;
/** where staff last spoke to it, so news about that conversation goes there and not to the output channel, where it's
 *  unclear which conversation it's about */
let staffWhere: { channel: string; at: number } | undefined;
const log = (line: string) => console.log(`[agent] ${line}`);

/** What's kept over restarts. An instance keeps its own keys beside these (Host.memory). */
type Memory = Record<string, any> & {
  /** per channel: its recent messages, how many in a row with no person speaking, and the last one */
  posts: Record<string, { ids: string[]; inARow: number; at: number }>;
  hushed: Record<string, number>;
  reminders: { at: number; note: string; channel: string }[];
  savedAt?: number;
  corpus?: ReturnType<typeof saveCorpus>;
};
/** read from the profile's state/ by createAgent; one object throughout, since the host hands it out */
const memory: Memory = { posts: {}, hushed: {}, reminders: [] };
const stateDir = () => `${opts.profile.home}/state`;
function load() {
  try {
    Object.assign(memory, JSON.parse(readFileSync(`${stateDir()}/memory.json`, "utf8")));
  } catch {}
  loadCorpus(memory.corpus as never);
}
/** Whether the last turn in the agent's log never finished its work: a restart cut it off, or it ended on an API error
 *  instead of an answer, which spends whatever question was in it. */
function cutOff() {
  try {
    const dir = `${opts.profile.home}/logs`;
    const file = readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort().at(-1);
    if (!file) return false;
    const lines = readFileSync(`${dir}/${file}`, "utf8").trimEnd().split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const e = JSON.parse(lines[i]);
      if ("result" in e && !("tool" in e)) {
        // an interrupted turn ends in a result too, but not its work
        if (e.result !== "success") return true;
        const before = i > 0 ? JSON.parse(lines[i - 1]) : {};
        return typeof before.thought === "string" && /^API Error: \d{3}\b/.test(before.thought);
      }
      if ("in" in e) return true;
    }
  } catch {}
  return false;
}

/** Imports the bot's modules in a separate process: undefined if they all load, otherwise the error. */
async function importCheck(modules: string[]): Promise<string | undefined> {
  const { execFile } = await import("node:child_process");
  const { pathToFileURL } = await import("node:url");
  const code = `for (const m of ${JSON.stringify(modules.map((m) => pathToFileURL(m).href))}) await import(m); process.exit(0);`;
  return new Promise((done) =>
    // the bot's own environment, since modules read their settings when they load; a minute is plenty
    execFile(process.execPath, ["--no-warnings", "--input-type=module", "-e", code], { cwd: opts.profile.root, env: process.env, timeout: 60_000, maxBuffer: 1 << 22 }, (e, _out, err) =>
      done(e ? (String(err || e.message).trim().split("\n").filter((l) => !/^\[/.test(l)).slice(-12).join("\n") || String(e)).slice(0, 1500) : undefined),
    ),
  );
}

async function restartSelf(why: string) {
  const error = await importCheck(opts.restartCheck ?? []);
  if (error) return `NOT RESTARTED: the code doesn't import, so restarting would take the bot down. Fix this first:\n${error}`;
  log(`restarting itself: ${why}`);
  memory.selfRestart = { at: Date.now(), why };
  save();
  // a moment for this reply to be recorded; systemd (Restart=always) starts it again
  setTimeout(() => process.exit(0), 1500);
  return "Restarting now. Back in about 15 seconds; you'll be told it was you.";
}

function save() {
  mkdirSync(stateDir(), { recursive: true });
  writeFileSync(`${stateDir()}/memory.json`, JSON.stringify({ ...memory, savedAt: Date.now(), corpus: saveCorpus() }));
  dropConflictsOf(`${stateDir()}/memory.json`);
}

let opts: AgentOptions;
let session: Session | undefined;
let theBot: Bot | undefined;
let guildId = "";
let limited = false;
let unpause: ReturnType<typeof setTimeout> | undefined;
// the usage window already announced, so a low-usage warning pings once per window, not on every turn
let announced = "";

// ---- the status ---------------------------------------------------------------------------------
// Everyone in the server sees it, so it says nothing about what guards the server (gateway.ts). What it says instead: how
// much of the operator's Claude plan is used this week, by everything on it, when an agent's main thread here is on Claude
// (Claude Code's own figure, pace.ts), and what the agents on this Discord account spent on InferHub in that same week,
// from the model call log (the cost InferHub bills).

/** `onClaude`: some agent on the account has its main thread on Claude, so the status shows the plan. `plan`: what it heard last */
type Spent = { hub: number; onClaude: boolean; plan?: Plan };
/** where the model call log goes, a file per UTC day, unless the instance keeps its own (config onModelTraffic) */
const callLog = () => `${opts.profile.home}/logs/model`;
/** per log file: how far it's been read, and the dollars in that part */
const logRead = new Map<string, { at: number; usd: number }>();
/** Adds up a day's log from where the last look stopped; a line still being written waits for the next look. */
function dollarsIn(file: string, of: (line: string) => number) {
  const r = logRead.get(file) ?? { at: 0, usd: 0 };
  try {
    const size = statSync(file).size;
    if (size > r.at) {
      const buf = Buffer.alloc(size - r.at);
      const fd = openSync(file, "r");
      readSync(fd, buf, 0, buf.length, r.at);
      closeSync(fd);
      const whole = buf.lastIndexOf(10) + 1;
      for (const line of buf.subarray(0, whole).toString("utf8").split("\n")) r.usd += of(line);
      r.at += whole;
      logRead.set(file, r);
    }
  } catch {}
  return r.usd;
}
/** Claude Code's cost for a turn's Claude models (it prices every model as a Claude one, so others are left out) */
function claudeOf(line: string) {
  if (!line.includes('"models"')) return 0;
  try {
    const e = JSON.parse(line);
    if (!("result" in e) || "tool" in e) return 0;
    // in older logs a resumed session's first result can hold its whole lifetime cost as one turn
    if (e.total_cost > 10 && Math.abs(e.cost - e.total_cost) < 1e-6) return 0;
    return (Object.entries(e.models ?? {}) as [string, { cost?: number }][]).reduce((sum, [id, m]) => sum + (parse(id).route === CLAUDE ? (m.cost ?? 0) : 0), 0);
  } catch {
    return 0;
  }
}
/** what InferHub billed for one call: the cost in the response's usage */
const hubOf = (line: string) => [...line.matchAll(/"usage":\{[^{}]*?"cost":(-?[\d.]+(?:e-?\d+)?)/g)].reduce((sum, m) => sum + Number(m[1]), 0);
/** when the week in logRead's totals began */
let countedFrom = "";
/** What this agent spent on InferHub since the plan's week began, or in the last 7 UTC days when nobody has heard when that was. */
function hubSpent(began?: number) {
  const since = began ? new Date(began).toISOString() : new Date(Date.now() - 6 * 86400_000).toISOString().slice(0, 10);
  if (since !== countedFrom) logRead.clear();
  countedFrom = since;
  let usd = 0;
  for (let t = Date.parse(since.slice(0, 10)); t <= Date.now(); t += 86400_000)
    usd += dollarsIn(`${callLog()}/${new Date(t).toISOString().slice(0, 10)}.jsonl`, (line) => (line.slice(7, 31) >= since ? hubOf(line) : 0));
  return usd;
}
/** Agents sharing a Discord account show one status (gateway.ts: the one `beside` the other is invisible), so each
 *  leaves its own numbers where the others read them, and the status puts them together. Only what's in Spent goes there. */
function accountSpent() {
  const dir = `${process.env.XDG_RUNTIME_DIR ?? tmpdir()}/bot-spend-${createHash("sha256").update(process.env.DISCORD_TOKEN ?? "").digest("hex").slice(0, 16)}`;
  const mine = `${createHash("sha256").update(opts.profile.home).digest("hex").slice(0, 16)}.json`;
  const others: (Spent & { at: number })[] = [];
  let kept: Plan | undefined; // from before a restart
  try {
    mkdirSync(dir, { recursive: true });
    for (const f of readdirSync(dir)) {
      const o = JSON.parse(readFileSync(`${dir}/${f}`, "utf8"));
      if (f === mine) kept = o.plan;
      else others.push(o);
    }
  } catch {}
  const plan = heardPlan() ?? kept;
  const week = planWeek([plan, ...others.map((o) => o.plan)]);
  const own: Spent = { hub: hubSpent(week?.began), onClaude: parse(mainModel(opts.profile.model)).route === CLAUDE, plan };
  try {
    writeFileSync(`${dir}/${mine}`, JSON.stringify({ ...own, at: Date.now() }));
  } catch {}
  // an agent that stopped writing a day ago isn't running on this account any more
  const running = [own, ...others.filter((o) => Date.now() - o.at < 86400_000)];
  return { week, hub: running.reduce((sum, o) => sum + (o.hub ?? 0), 0), onClaude: running.some((o) => o.onClaude) };
}
/** This agent's Claude spend (Claude Code's cost in the turn logs of every session this process runs, sessionHomes) in turns that ended in the last `ms`. */
function recentClaude(ms: number, now = Date.now()) {
  const since = new Date(now - ms).toISOString();
  const days = [...new Set([since.slice(0, 10), new Date(now).toISOString().slice(0, 10)])];
  let usd = 0;
  for (const h of new Set([opts.profile.home, ...sessionHomes]))
    for (const d of days)
      try {
        for (const line of readFileSync(`${h}/logs/${d}.jsonl`, "utf8").split("\n"))
          if (line.slice(7, 31) >= since && line.includes('"models"')) usd += claudeOf(line);
      } catch {}
  return usd;
}
/** when this agent last pinged its operator about its pace, and last looked */
let pacePinged = 0;
let paceLooked = 0;
/** Every quarter hour: tell the operator when this agent alone is spending the Claude plan too fast (pace.ts), at most once
 *  per PING_HOURS, in its output channel as the usage-limit ping is. Only where the instance says what the plan's week is worth (`planWeekUsd`), in the API
 *  prices Claude Code's costs are in. */
function pacePing(now = Date.now()) {
  const week = config().planWeekUsd;
  if (!OUTPUT || !week || now - paceLooked < 15 * 60_000 || now - pacePinged < PING_HOURS * 3600_000) return;
  paceLooked = now;
  const note = paceNote(basename(opts.profile.root), (recentClaude(PING_HOURS * 3600_000, now) / week) * 100, now);
  if (!note) return;
  pacePinged = now;
  log(`pace: ${note}`);
  void discord(`/channels/${OUTPUT}/messages`, {
    method: "POST",
    body: JSON.stringify({ content: `${OPERATOR ? `<@${OPERATOR}> ` : ""}${note}`, allowed_mentions: { users: OPERATOR ? [OPERATOR] : [] } }),
  }).catch(() => {});
}
/** What a tool looks like from outside, by its name alone: never its arguments, which can hold what it found in private.
 *  Moderating isn't here on purpose, and a tool that isn't listed shows as thinking. */
const WORK: [RegExp, string][] = [
  [/^(Read|Grep|Glob)$/, "🔎 digging through files"],
  [/^(Write|Edit|NotebookEdit)$/, "✍️ writing"],
  [/^Bash$/, "🔨 running commands"],
  [/^Web(Fetch|Search)$/, "🌐 reading the web"],
  [/^(Agent|spawn|mcp__agents__spawn|SendMessage|ListAgents)$/, "🤝 working with a helper"],
  [/^(Monitor|TaskStop)$/, "⏳ keeping an eye on something"],
  [/^mcp__discord__(send|edit|typing)$/, "💬 replying"],
  [/^mcp__discord__(read|search|view_image)$/, "👀 reading chat"],
];
const THINKING = "💭 thinking";
export const workOf = (tool: string) => WORK.find(([re]) => re.test(tool))?.[1] ?? THINKING;
/** the kind of tool the running turn used last, and when the turn was first seen running */
let doing = THINKING;
let workingSince = 0;
function statusLine() {
  if (opts.showsWork && session?.busy() && !limited && !compacting) {
    workingSince ||= Date.now();
    const min = Math.floor((Date.now() - workingSince) / 60_000);
    return `${doing}${min ? ` · ${min}m` : ""}`;
  }
  const spent = accountSpent();
  const mark = limited ? "💤" : compacting ? "🐢" : session?.busy() ? "🍟" : "☕";
  const plan = spent.onClaude && spent.week ? `${Math.round(spent.week.used * 100)}% of the Claude plan this week` : "";
  const hub = spent.hub >= 0.01 ? `$${spent.hub.toFixed(2)} InferHub${plan ? "" : " this week"}` : "";
  return [mark, [plan, hub].filter(Boolean).join(" · ")].filter(Boolean).join(" ");
}
/** the main thread is compacting, and can't hear anyone until it's done */
let compacting = false;
const hour: number[] = [];

const name = (a: Message["author"]) => a.global_name ?? a.username;
/** Text safe inside the XML the agent reads: it can't open or close one of its tags. */
export const esc = (s: string) => s.replace(/<(\/?)(m|discord|channel|due|quiet|note|heartbeat|checks|musing)\b/gi, "‹$1$2");
/** Text safe as an attribute value. */
export const attr = (s: string) => s.replace(/["<>&\n]/g, " ");
let defaultName: RegExp | undefined;
function nameOf(bot: Bot) {
  if (opts.name) return opts.name;
  const escaped = bot.user.username.replace(/[.*+?^$|()[\]{}\\]/g, "\\$&");
  return (defaultName ??= new RegExp(`\\b${escaped}\\b`, "i"));
}
const isStaff = (roles: string[], userId?: string) => config().isStaff(roles, userId);
function label(channel: string) {
  const channels = theBot?.guilds.get(guildId)?.channels;
  const c = channels?.get(channel);
  if (!c) return `#${channel}`;
  const parent = c.parent_id ? channels?.get(c.parent_id) : undefined;
  return c.type >= 10 && c.type <= 12 && parent ? `#${parent.name} › ${c.name}` : `#${c.name}`;
}
function rolesOf(m: Message) {
  return (m.member?.roles ?? []).map((r) => theBot?.guilds.get(m.guild_id!)?.roles.get(r) ?? r);
}

/** The opener of a ticket-style channel: a member overwrite that isn't the bot; used only to label `customer`. */
function isCustomer(m: Message, scope: Scope) {
  if (scope.kind !== "shared") return false;
  const home = theBot?.guilds.get(guildId)?.channels.get(m.channel_id);
  const parent = home?.parent_id ? theBot?.guilds.get(guildId)?.channels.get(home.parent_id) : undefined;
  const overwrites = (home?.type && home.type >= 10 ? parent : home)?.permission_overwrites ?? [];
  return overwrites.some((o) => o.type === 1 && o.id === m.author.id);
}

/** Someone who isn't staff, heard in one of its channels because the instance named them there (`guests`). */
function isGuest(guild: string | undefined, channel: string, userId: string) {
  return Object.entries(opts.guests ?? {}).some(([c, ids]) => ids.includes(userId) && within([c], theBot, guild, channel));
}

/** The channels a message points at: where a forward came from, `<#id>`s and message links. */
function pointedAt(m: Message) {
  const links = [...(m.content ?? "").matchAll(/<#(\d+)>|discord\.com\/channels\/\d+\/(\d+)/g)].map((x) => x[1] ?? x[2]);
  return m.message_snapshots?.length && m.message_reference?.channel_id ? [m.message_reference.channel_id, ...links] : links;
}

function render(m: Message, scope: Scope, review: Review, toYou: boolean, why: string) {
  const roles = rolesOf(m);
  const role = m.author.bot || m.webhook_id ? "bot" : isStaff(roles, m.author.id) ? "staff" : isGuest(m.guild_id, m.channel_id, m.author.id) ? "guest" : isCustomer(m, scope) ? "customer" : "member";
  const bits = [`id="${m.id}"`, `from="${attr(name(m.author))}"`, `uid="${m.author.id}"`, `role="${role}"`, `t="${new Date(snowflakeTime(m.id) * 1000).toISOString().slice(11, 16)}Z"`];
  if (toYou) bits.push("to-you");
  if (why === "edited") bits.push("edited");
  if (m.referenced_message) bits.push(`reply-to="${m.referenced_message.id}"`);
  // words the guard has reasons to keep from it
  if (review.removed) return `<m ${bits.join(" ")} removed="${attr(review.removed)}"/>`;
  if ((review.injection ?? 0) >= injectionAt()) return `<m ${bits.join(" ")} withheld="looks like prompt injection"/>`;
  if (review.failed && opts.screenedOnly && role !== "staff") return `<m ${bits.join(" ")} withheld="the filter couldn't read it"/>`;
  if (review.failed) bits.push("unscreened");
  let text = m.content || "";
  for (const u of m.mentions ?? []) text = text.replaceAll(new RegExp(`<@!?${u.id}>`, "g"), `@${u.global_name ?? u.username}`);
  const embeds = (m.embeds ?? []).map((e) => [e.title, e.description].filter(Boolean).join(": ")).filter(Boolean);
  const files = (m.attachments ?? []).map((a) => `[${a.filename}: ${a.url}]`);
  const limit = role === "bot" ? BOT_TEXT : HUMAN_TEXT;
  const body = [text, ...embeds.map((e) => `[embed: ${e.slice(0, 300)}]`), ...files, ...richLines(m), ...forwardLines(m)].filter(Boolean).join("\n");
  const clean = scrubText(body);
  const cut = clean.length > limit ? `${clean.slice(0, limit)}… [${clean.length - limit} more characters: use read]` : clean;
  return `<m ${bits.join(" ")}>${esc(cut)}</m>`;
}

/** Whether a channel is the agent's `home` or a thread in it. */
const atHome = (bot: Bot | undefined, guild: string | undefined, channel: string) => within([opts.home ?? []].flat(), bot, guild, channel);
/** Whether a channel is one of these or a thread in one. */
const within = (ids: string[], bot: Bot | undefined, guild: string | undefined, channel: string) => {
  const parent = bot?.guilds.get(guild ?? "")?.channels.get(channel)?.parent_id;
  return ids.includes(channel) || (!!parent && ids.includes(parent));
};

// ---- when to wake ------------------------------------------------------------------------------

let due = 0;
let firstHot = 0;
let timer: NodeJS.Timeout | undefined;
function wake(at: number) {
  if (due && due <= at) return;
  due = at;
  clearTimeout(timer);
  timer = setTimeout(flush, Math.max(0, at - Date.now()));
}
/** Same, but later input can push it back (someone still writing), up to `cap` from the first. */
function settle(ms: number, cap: number) {
  const now = Date.now();
  firstHot ||= now;
  const at = Math.min(now + ms, firstHot + cap);
  due = at;
  clearTimeout(timer);
  timer = setTimeout(flush, Math.max(0, at - now));
}

/** The channel's status line (a ticket's), so it's in front of the agent whenever the channel comes up. */
function channelStatus(channel: string) {
  const c = theBot?.guilds.get(guildId)?.channels.get(channel) as { topic?: string | null } | undefined;
  return c?.topic ? opts.status?.(c.topic) : undefined;
}
const injectionAt = () => opts.injectionAt ?? 0.9;

async function flush() {
  due = 0;
  firstHot = 0;
  // other bots, and small signals like a reaction, wait for something that's worth a turn
  if (!session || limited || !(pending.some((p) => p.wakes) || notes.some((n) => n.wakes))) return;
  const busy = session.busy();
  const hot = pending.some((p) => p.hot) || notes.some((n) => n.wakes);
  // nothing urgent: the turn's end will flush it
  if (busy && !hot) return;
  session.send(await batch(pending.splice(0), notes.splice(0)));
  lastFed = Date.now();
  // the status shows it's working
  theBot?.refreshStatus();
}

/** The time, in the form it writes into `<t:…>` as well as the one it reads. */
const stamp = () => `now="${new Date().toISOString()}" unix="${Math.floor(Date.now() / 1000)}"`;

async function batch(items: Item[], extras: typeof notes) {
  items.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
  const byChannel = Map.groupBy(items, (i) => i.channel);
  const parts: string[] = [];
  for (const [channel, group] of byChannel) {
    const scope = await scopeOf(theBot!, guildId, channel);
    const last = latest.get(channel) ?? group.at(-1)!.id;
    const state = channelStatus(channel);
    parts.push(`<channel name="${attr(label(channel))}" id="${channel}" scope="${describe(scope)}" last="${last}"${state ? ` status="${attr(state)}"` : ""}>\n${group.map((i) => i.xml).join("\n")}\n</channel>`);
  }
  return `<discord ${stamp()}>\n${[...parts, ...extras.map((n) => n.xml)].join("\n")}\n</discord>`;
}

function deliver(m: Message, review: Review, bot: Bot, why: string) {
  if (m.channel_id === OUTPUT && m.author.id === bot.user.id) return;
  // a companion's channels and threads are its conversation, not this one's
  if (opts.companions?.some((c) => c.owns(m.channel_id, (id) => bot.guilds.get(m.guild_id!)?.channels.get(id)?.parent_id))) return;
  if (!USER_TYPES.has(m.type ?? 0) || m.author.id === bot.user.id) return;
  if (opts.elsewhere && within(opts.elsewhere, bot, m.guild_id, m.channel_id)) return;
  const home = atHome(bot, m.guild_id, m.channel_id);
  const theirs = home && !m.webhook_id && (isStaff(rolesOf(m), m.author.id) || isGuest(m.guild_id, m.channel_id, m.author.id));
  if (opts.home && !theirs && !opts.andPublic) return;
  scopeOf(bot, m.guild_id!, m.channel_id)
    .then((scope) => {
      // a public-only bot never takes in a private channel's words, even one Discord lets it see
      if ((opts.publicOnly || (opts.home && !theirs)) && scope.kind !== "public") return;
      const text = m.content || "";
      const toYou =
        home ||
        !!m.mentions?.some((u) => u.id === bot.user.id) ||
        m.referenced_message?.author?.id === bot.user.id ||
        nameOf(bot).test(text) ||
        m.channel_id === OUTPUT;
      const isBot = !!m.author.bot || !!m.webhook_id;
      const engaged = !isBot && Date.now() - (memory.posts[m.channel_id]?.at ?? 0) < ENGAGED_MS;
      const channelName = bot.guilds.get(m.guild_id!)?.channels.get(m.channel_id)?.name ?? "";
      if (!toYou && opts.notOurs?.test(channelName)) return;
      if ((review.injection ?? 0) < injectionAt() && !review.removed) observe([text, m.message_snapshots?.[0]?.message.content ?? ""].join(" "), scope);
      if (toYou && !isBot) addressed.set(m.channel_id, Date.now());
      if (toYou && !isBot && isStaff(rolesOf(m), m.author.id)) {
        for (const c of [m.channel_id, ...pointedAt(m)]) staffAsks.set(c, Date.now());
        staffWhere = { channel: m.channel_id, at: Date.now() };
      }
      const hot = (toYou || engaged) && !isBot;
      const ticket = scope.kind === "shared" && !isBot;
      pending.push({ id: m.id, channel: m.channel_id, xml: render(m, scope, review, toYou || engaged, why), hot: hot || ticket, wakes: !isBot });
      // paused on usage for a long while: the newest matter most, and read can fetch the rest
      if (pending.length > MAX_PENDING) pending.splice(0, pending.length - MAX_PENDING);
      if (!limited) {
        if (hot) settle(timing.settle, SETTLE_MAX_MS);
        else if (ticket) settle(timing.ticket, TICKET_MAX_MS);
        else if (!isBot) wake(Date.now() + timing.ambient);
      }
    })
    .catch((e) => log(`! deliver ${m.id}: ${e.message}`));
  if ((review.injection ?? 0) >= injectionAt() && !m.author.bot && !m.webhook_id && !review.removed) void reportInjection(m, review);
}

async function reportInjection(m: Message, review: Review) {
  if (!OUTPUT) return;
  const link = `https://discord.com/channels/${m.guild_id}/${m.channel_id}/${m.id}`;
  await discord(`/channels/${OUTPUT}/messages`, {
    method: "POST",
    body: JSON.stringify({
      content: [`**🧷 kept from the agent** · injection ${review.injection?.toFixed(2)}`, `<@${m.author.id}> (\`${m.author.username}\`) in <#${m.channel_id}> · ${link}`, "```text", (m.content ?? "").replace(/```/g, "`​``").slice(0, 1500), "```"].join("\n"),
      flags: 1 << 2,
      allowed_mentions: { parse: [] },
    }),
  }).catch(() => {});
}

// ---- when it may speak unasked -----------------------------------------------------------------

function mayTalk(channel: string, scope: Scope, text = ""): string | undefined {
  const now = Date.now();
  while (hour.length && hour[0] < now - 3600_000) hour.shift();
  const c = theBot?.guilds.get(guildId)?.channels.get(channel) as { topic?: string | null } | undefined;
  if (/^hold\b/im.test(c?.topic ?? "")) return "this ticket's topic has a hold line, which keeps you out of it";
  // the operator's own channel, or staff told it to: the limits below are for when nobody asked
  if (channel === OUTPUT || atHome(theBot, guildId, channel) || staffAsked(channel)) return;
  const toYou = now - (addressed.get(channel) ?? 0) < ENGAGED_MS * 2;
  // for talking to the public when nobody asked; team channels don't need it
  if (scope.kind === "public" && !toYou && hour.length >= PER_HOUR) return `you've sent ${PER_HOUR} unprompted public messages this hour; stop for a while`;
  if ((memory.hushed[channel] ?? 0) > now && !toYou) return "staff asked you to be quiet here for now";
  if (scope.kind === "shared" && now - (lastStaff.get(channel) ?? 0) < STAFF_ACTIVE_MS && !toYou && holds("staff active", channel, text))
    return `staff are active in this ticket, so it's theirs right now. ${INSIST}.`;
}

// The runaway brake is a warning, not a refusal, which would stop a once-a-day digest in a channel nobody replies in:
// the message goes out and the agent is told.
function talkWarning(channel: string, scope: Scope): string | undefined {
  if (channel === OUTPUT || atHome(theBot, guildId, channel) || staffAsked(channel)) return;
  const post = memory.posts[channel];
  if (scope.kind !== "shared" && post && post.inARow >= RUNAWAY) return `that's ${post.inARow} of yours here with nobody replying; if it's a runaway, stop and tell ${config().operator} what you're trying to say`;
}

function posted(channel: string, id: string, scope: Scope, text: string) {
  const now = Date.now();
  observeOwn(text, scope);
  const toYou = now - (addressed.get(channel) ?? 0) < ENGAGED_MS * 2;
  if (scope.kind === "public" && !toYou && !staffAsked(channel)) hour.push(now);
  const prev = memory.posts[channel];
  memory.posts[channel] = { ids: [...(prev?.ids ?? []), id].slice(-30), inARow: (prev?.inARow ?? 0) + 1, at: now };
  save();
}

// ---- reactions ---------------------------------------------------------------------------------

type Reaction = { user_id: string; channel_id: string; message_id: string; guild_id?: string; emoji: { name: string }; member?: { roles: string[] } };
function reaction(r: Reaction, bot: Bot) {
  if (r.user_id === bot.user.id) return;
  const post = memory.posts[r.channel_id];
  const ours = post?.ids.includes(r.message_id);
  if (!ours) return;
  const roles = (r.member?.roles ?? []).map((x) => bot.guilds.get(r.guild_id!)?.roles.get(x) ?? x);
  if (isStaff(roles, r.user_id) && r.emoji.name === "🤫") {
    memory.hushed[r.channel_id] = Date.now() + HUSH_MS;
    save();
    notes.push({ xml: `<note>Staff reacted 🤫 to your message in ${attr(label(r.channel_id))}: you're quiet there for a day, unless someone addresses you.</note>`, wakes: true });
    return wake(Date.now() + timing.ambient);
  }
  if (isStaff(roles, r.user_id) && r.emoji.name === "🗑️") {
    notes.push({ xml: `<note>Staff deleted your message ${r.message_id} in ${attr(label(r.channel_id))}.</note>`, wakes: true });
    wake(Date.now() + timing.ambient);
    return void discord(`/channels/${r.channel_id}/messages/${r.message_id}`, { method: "DELETE" }).catch(() => {});
  }
  notes.push({ xml: `<note>Someone reacted ${attr(r.emoji.name)} to your message ${r.message_id} in ${attr(label(r.channel_id))}.</note>`, wakes: false });
}

// ---- buttons and menus -------------------------------------------------------------------------

function clicked(i: Click, bot: Bot) {
  const id = i.data?.custom_id;
  if (!id || opts.ignoreClick?.(id)) return;
  // two agents can share an account, and each gets every click: one answers for its own channels only
  const open = isPublic(bot, i.guild_id!, i.channel_id);
  if (opts.home ? !atHome(bot, i.guild_id, i.channel_id) && !(opts.andPublic && open) : opts.publicOnly && !open) return;
  if (opts.elsewhere && within(opts.elsewhere, bot, i.guild_id, i.channel_id)) return;
  // has to be answered within 3 seconds, and the agent will take longer
  void discord(`/interactions/${i.id}/${i.token}/callback`, { method: "POST", body: JSON.stringify({ type: 6 }) }).catch((e) => log(`! click: ${e.message}`));
  const who = i.member?.user ?? i.user;
  if (!who) return;
  const staff = isStaff((i.member?.roles ?? []).map((r) => bot.guilds.get(i.guild_id!)?.roles.get(r) ?? r), who.id);
  if (opts.home && !staff && !(opts.andPublic && open)) return;
  if (staff) staffAsks.set(i.channel_id, Date.now());
  if (opts.click?.(i, { who, staff })) return;
  const values = i.data?.values?.length ? ` values="${attr(i.data.values.join(","))}"` : "";
  notes.push({ xml: `<clicked channel="${i.channel_id}" name="${attr(label(i.channel_id))}" message="${i.message?.id ?? ""}" from="${attr(name(who))}" uid="${who.id}" role="${staff ? "staff" : "member"}" id="${attr(id)}"${values}/>`, wakes: true });
  wake(Date.now() + timing.settle);
}

// ---- the heartbeat -----------------------------------------------------------------------------

// On a clock, not on silence: a busy server never goes quiet for long, and anything that waits for that
// never runs. It also keeps the prompt cache warm when nobody is talking.
let lastBeat = Date.now();
async function heartbeat() {
  const extra = opts.heartbeat ? await opts.heartbeat(host).catch((e) => (log(`! heartbeat: ${(e as Error).message}`), [] as string[])) : [];
  const checked = opts.checks ? await runChecks(opts.checks) : [];
  // most heartbeats lead to nothing, so with a script to say what's due, nothing due is no turn
  if (opts.checks && !extra.length && !checked.length) return;
  session?.send([`<heartbeat ${stamp()}>`, ...checked, ...extra, "</heartbeat>"].join("\n"));
  theBot?.refreshStatus();
}

/** The agent's checks script, run as it would run it, without the bot's keys. Its output, or its failure, as XML. */
async function runChecks(script: string): Promise<string[]> {
  const path = script.startsWith("/") ? script : `${opts.profile.root}/${script}`;
  if (!existsSync(path)) return [`<checks error="${attr(script)} is missing: write it again (what to check before a heartbeat wakes you; print nothing when nothing is due)"/>`];
  try {
    const { stdout } = await promisify(execFile)("sh", [path], { cwd: opts.profile.root, env: childEnv(), timeout: 3 * 60_000, maxBuffer: 1 << 20 });
    const out = scrubText(stdout.trim());
    return out ? [`<checks script="${attr(script)}">\n${esc(out.slice(0, 6000))}\n</checks>`] : [];
  } catch (e) {
    // A script says on stdout what went wrong as often as on stderr, and a killed one ran out of time rather than failing.
    const err = e as { stdout?: string; stderr?: string; killed?: boolean; message: string };
    const said = [err.stdout?.trim(), err.stderr?.trim()].filter(Boolean).join("\n") || err.message;
    const how = err.killed ? "it ran past 3 minutes and was stopped" : "it failed";
    return [`<checks script="${attr(script)}" error="${how}, so nothing after that point was checked: fix it">\n${esc(scrubText(said).slice(-1500))}\n</checks>`];
  }
}

let heldWhy = "";
/** Asks the main thread to start a musing fork, if one is due. It runs from tick, so only between turns; the fork works in the
 *  background, so nothing else waits on it. True when it did. */
function muse(now: number): boolean {
  const m = opts.musing;
  if (!m || now - (memory.lastMusing ?? 0) < (m.everyMs ?? 3 * 3600_000) || pending.some((p) => p.wakes)) return false;
  const why = holdOptional(now);
  if (why) {
    if (why !== heldWhy) log(`musing held: ${why}`);
    heldWhy = why;
    return false;
  }
  heldWhy = "";
  memory.lastMusing = now;
  save();
  tell(`<musing ${stamp()}>Nothing needs you right now, so it's time to muse. Start one fork of yourself with spawn (agent "fork", title "musing", prompt "Read ${attr(m.brief)} and do what it says."), then end your turn. Don't do the musing yourself.</musing>`, true);
  return true;
}

/** The model API went down or came back (health.ts). The agent can't say so itself, since it's what's down. */
function apiHealth(route: string, now: Outage | undefined, was?: Outage) {
  const line = now
    ? `<@${OPERATOR}> the model API (${route}) is failing, so whatever here runs on it can't answer anyone until it's back: \`${scrubText(now.what).replace(/[`\s]+/g, " ").slice(0, 300)}\` (since <t:${Math.floor(now.since / 1000)}:t>)`
    : `the model API (${route}) is answering again, after ${Math.max(1, Math.round((Date.now() - was!.since) / 60_000))} min. anything sent to me meanwhile may need a nudge.`;
  tellOperator(line, !!now);
}

/** Says something in the output channel that the agent can't say itself; the line mentions the operator when `ping`.
 *  `there`: about the conversation staff last had with it, so it goes where that was, if it was within the hour. */
function tellOperator(line: string, ping: boolean, there = false) {
  log(line);
  const to = there && staffWhere && Date.now() - staffWhere.at < STAFF_ASK_MS ? staffWhere.channel : OUTPUT;
  if (!to) return;
  void discord(`/channels/${to}/messages`, {
    method: "POST",
    body: JSON.stringify({ content: line, allowed_mentions: { users: ping && OPERATOR ? [OPERATOR] : [] } }),
  }).catch((e) => log(`! telling the operator: ${(e as Error).message}`));
}

/** when tick first saw the session busy in this stretch, which is where the cap on a turn's whole length counts from */
let busySince: number | undefined;
/** when something was last sent in: on a busy server messages keep folding into one turn, which then runs for hours and is fine,
 *  so the cap counts from here and not from the turn's start */
let lastFed = 0;
function tick() {
  // a status nobody sees still shares its spend with the one that shows
  accountSpent();
  pacePing();
  if (!session || limited) return;
  const now = Date.now();
  if (session.busy()) {
    // Stuck means the main thread has gone quiet, not that the turn has run long: messages fold into a running turn, so one
    // carries an hour of work while it keeps answering, and an interrupt also kills the agents it started.
    busySince ??= now;
    const why = stuckTurn(session.usage(), busySince, now - Math.max(busySince, lastFed), STUCK_MS, LONGEST_TURN_MS);
    if (why) {
      log(why === "quiet" ? "a turn has gone quiet; interrupting it" : `a turn has run ${LONGEST_TURN_MS / 3600_000} hours; interrupting it`);
      // the next turn counts from its own start, and opens with who cut this one
      busySince = undefined;
      const xml = cutNote(why);
      if (!notes.some((n) => n.xml === xml)) notes.unshift({ xml, wakes: true });
      void session.interrupt();
    }
    return;
  }
  busySince = undefined;
  const dueNow = memory.reminders.filter((r) => r.at * 1000 <= now);
  if (dueNow.length) {
    memory.reminders = memory.reminders.filter((r) => r.at * 1000 > now);
    save();
    for (const r of dueNow) notes.push({ xml: `<due channel="${r.channel}" name="${attr(label(r.channel))}">Your reminder: ${esc(r.note)}</due>`, wakes: true });
    return void flush();
  }
  if (now - lastBeat < timing.heartbeat) return void muse(now);
  // a lull is the best moment to compact; the next tick beats
  if (session.usage().context >= COMPACT_AT && now - session.usage().lastTurn >= COMPACT_IDLE_MS) return session.compact();
  lastBeat = now;
  void heartbeat();
}

// ---- the host the tools see --------------------------------------------------------------------

const host: Host = {
  guildId: () => guildId,
  scope: (channel) => scopeOf(theBot!, guildId, channel),
  channelName: label,
  latest: (channel) => latest.get(channel),
  learned(channel) {
    theBot?.guilds.get(guildId)?.channels.set(channel.id, channel as never);
    forgetScope(channel.id);
  },
  status: channelStatus,
  async since(channel, id) {
    const page = await discord<Message[]>(`/channels/${channel}/messages?after=${id}&limit=20`);
    const scope = await scopeOf(theBot!, guildId, channel);
    return page.reverse().filter((m) => m.author.id !== theBot!.user.id).map((m) => render({ ...m, guild_id: guildId, channel_id: channel }, scope, {}, false, "new")).join("\n");
  },
  mayTalk,
  talkWarning,
  staffAsked,
  posted,
  isMine: (channel, id) => !!memory.posts[channel]?.ids.includes(id),
  voice: (scope) => scope.kind !== "public" || SPEAKS_IN_PUBLIC,
  async recent(channel) {
    const page = await discord<Message[]>(`/channels/${channel}/messages?limit=8`).catch(() => [] as Message[]);
    return page.reverse().map((m) => `${name(m.author)}: ${(m.content ?? "").replace(/\s+/g, " ").slice(0, 300)}`);
  },
  async shadow(channel, text) {
    log(`shadow ${label(channel)}: ${text}`);
    if (!OUTPUT) return;
    await discord(`/channels/${OUTPUT}/messages`, {
      method: "POST",
      body: JSON.stringify({ content: `-# would say in <#${channel}>:\n>>> ${text}`.slice(0, 2000), flags: 1 << 2, allowed_mentions: { parse: [] } }),
    });
  },
  jevDown(why) {
    if (!OUTPUT) return;
    void discord(`/channels/${OUTPUT}/messages`, {
      method: "POST",
      body: JSON.stringify({
        content: `${OPERATOR ? `<@${OPERATOR}> ` : ""}the leak and promise check (jev) stopped answering (${why}), so messages go out without it until it's back. secrets and copied text are still checked.`,
        allowed_mentions: { users: OPERATOR ? [OPERATOR] : [] },
      }),
    }).catch(() => {});
  },
  remind(at, note, channel) {
    memory.reminders.push({ at, note, channel });
    save();
  },
  memory,
  save,
  log,
};

// ---- the feature -------------------------------------------------------------------------------

let started = false;
const agent: Feature = {
  name: "agent",
  intents: Intents.GUILDS | Intents.GUILD_MESSAGES | Intents.MESSAGE_CONTENT | Intents.GUILD_MESSAGE_TYPING | Intents.GUILD_MESSAGE_REACTIONS,
  on: {
    READY: (_d, bot) => {
      theBot = bot;
      if (started) return;
      started = true;
      // what was said while it was down never arrives; say so rather than let it assume nothing was
      // A restart in the middle of a turn loses the rest of it, and nothing would bring it back until the next heartbeat,
      // so a question someone asked just before would sit unanswered.
      if (memory.selfRestart) {
        const { at, why } = memory.selfRestart as { at: number; why: string };
        delete memory.selfRestart;
        save();
        notes.push({ xml: `<note>You restarted yourself at ${new Date(at).toISOString()} (${attr(why)}), and this is the new code running. Tell whoever was waiting, then carry on. You may have missed messages in the seconds it took; use read if you need them.</note>`, wakes: true });
        wake(Date.now() + timing.settle);
      } else if (memory.savedAt) {
        const cut = cutOff();
        notes.push({
          xml: cut
            ? `<note>You restarted, and your last turn never finished: a restart cut it off, or it ended on an API error instead of an answer (anything that came in then, a question included, wasn't answered). No person stopped you, even if a tool result says the user did. Pick it up where it stopped: check what you'd done and what was asked, then finish it. You may also have missed messages since about ${new Date(memory.savedAt).toISOString()}; use read if you need them.</note>`
            : `<note>You restarted. You may have missed messages since about ${new Date(memory.savedAt).toISOString()}. Tickets that changed will come up on their own; use read if you need more.</note>`,
          wakes: cut,
        });
        if (cut) wake(Date.now() + timing.settle);
      }
      onOutage(apiHealth);
      const all = [...coreTools(host), ...(opts.tools?.(host) ?? [])];
      session = startSession(all, {
        idle: () => {
          stopTyping();
          doing = THINKING;
          workingSince = 0;
          // back to ☕, with the turn's time added
          theBot?.refreshStatus();
          // what piled up during the turn goes now, unless it's only ambient and still has time
          if (pending.some((p) => p.hot) || notes.some((n) => n.wakes)) void flush();
          else if (pending.some((p) => p.wakes)) wake(Date.now() + 30_000);
        },
        say: log,
        blocked: (news, stuck) => tellOperator(stuck ? `<@${OPERATOR}> ${news}` : news, stuck, true),
        tool: (name) => {
          const now = workOf(name);
          if (now === doing) return;
          doing = now;
          if (opts.showsWork) theBot?.refreshStatus();
        },
        compacting: (on) => {
          compacting = on;
          theBot?.refreshStatus();
        },
        limited: (status, until) => {
          const was = limited;
          limited = status === "rejected";
          if (limited !== was || status === "allowed_warning") {
            log(`usage limit: ${status}${until ? ` until ${new Date(until * 1000).toISOString()}` : ""}`);
            const key = `${status}:${until ?? ""}`;
            if (status === "allowed") announced = "";
            else if (key === announced) return;
            else announced = key;
            if (OUTPUT && status !== "allowed")
              void discord(`/channels/${OUTPUT}/messages`, {
                method: "POST",
                body: JSON.stringify({
                  content: `<@${OPERATOR}> the agent's usage is ${status === "rejected" ? "out; it's paused" : "running low"}${until ? ` until <t:${until}:R>` : ""}.${opts.limitedNote ?? ""}`,
                  allowed_mentions: { users: OPERATOR ? [OPERATOR] : [] },
                }),
              }).catch(() => {});
          }
          // Only a model call says "allowed" again, and none is made while paused: so when the window should have reset,
          // unpause and let the waiting messages through. Still out, the next call pauses it again.
          clearTimeout(unpause);
          if (limited)
            unpause = setTimeout(() => {
              if (!limited) return;
              log("usage limit: past its reset; trying again");
              limited = false;
              // what came in as it ran out may have gone unanswered
              notes.push({ xml: "<note>You were paused on the usage limit, which should have reset now. A message that came in as it ran out may never have reached you: read the channels you were answering in.</note>", wakes: true });
              theBot?.refreshStatus();
              void flush();
            }, until ? Math.max(0, until * 1000 - Date.now()) + 30_000 : 30 * 60_000);
          if (!limited && was) void flush();
        },
      }, opts.profile);
      setInterval(tick, 60_000).unref();
      setInterval(save, 5 * 60_000).unref();
      process.on("SIGTERM", save);
      // companions read Discord with this one's read tools, and tell it what should reach customers,
      // tickets or public channels
      const shared = opts.shared ?? [...all.filter((t) => t.readOnly).map((t) => t.name), "rename_thread", "close_thread"];
      const link: Link = {
        shared: all.filter((t) => shared.includes(t.name)),
        scope: host.scope,
        tellMain: (xml: string) => tell(xml, true, 5000),
      };
      for (const c of opts.companions ?? []) c.connect(link);
    },
    GUILD_CREATE: (g: { id: string }) => {
      guildId ||= g.id;
    },
    // a message of its own that's gone (staff 🗑️, or it unsent it) no longer counts toward the runaway brake
    MESSAGE_DELETE: (d: { id: string; channel_id: string }) => {
      const post = memory.posts[d.channel_id];
      if (!post?.ids.includes(d.id)) return;
      post.ids = post.ids.filter((x) => x !== d.id);
      post.inARow = Math.max(0, post.inARow - 1);
    },
    MESSAGE_CREATE: (m: Message, bot) => {
      if (!m.guild_id) return;
      if (m.author.id === bot.user.id) return;
      latest.set(m.channel_id, m.id);
      const post = memory.posts[m.channel_id];
      // a person spoke, or another bot answered it (mentioned it or replied to it): the bot may say something again.
      // Two bots working something out in a thread is a conversation, not a runaway.
      const answersIt = m.mentions?.some((u) => u.id === bot.user.id) || m.referenced_message?.author.id === bot.user.id;
      if (post && !m.webhook_id && (!m.author.bot || answersIt)) post.inARow = 0;
      const staff = isStaff(rolesOf(m), m.author.id);
      if (staff) lastStaff.set(m.channel_id, Date.now());
      opts.message?.(m, { staff });
      // nothing screens messages first: they go to it as they come
      if (!opts.screen) deliver(m, {}, bot, "new");
    },
    MESSAGE_UPDATE: (m: Message, bot) => {
      if (opts.screen || !m.guild_id || !m.author || m.author.id === bot.user.id || m.content === undefined) return;
      deliver(m, {}, bot, "edited");
    },
    TYPING_START: (t: { channel_id: string; user_id: string }, bot) => {
      if (t.user_id === bot.user.id) return;
      typing.set(t.channel_id, Date.now());
      // someone still writing to it: hold on a moment longer
      if (firstHot && pending.some((p) => p.channel === t.channel_id && p.hot)) settle(Math.max(timing.settle, 6000), SETTLE_MAX_MS);
    },
    MESSAGE_REACTION_ADD: (r: Reaction, bot) => reaction(r, bot),
    CHANNEL_UPDATE: (c: { id: string }) => forgetScope(c.id),
    INTERACTION_CREATE: (i: Click, bot) => clicked(i, bot),
  },
  status: statusLine,
  dnd: () => compacting,
};

/** Something for the agent that isn't a message: `wakes` starts a turn (in `inMs`), otherwise it goes along with the next. */
function tell(xml: string, wakes: boolean, inMs = timing.settle) {
  notes.push({ xml, wakes });
  if (wakes) wake(Date.now() + inMs);
}

/** The main agent, one per process. An instance calls this once and lists `feature` among its features. */
export function createAgent(options: AgentOptions) {
  opts = options;
  // the model call log, which the status reads InferHub's bill from
  config().onModelTraffic ??= (entry) => {
    try {
      mkdirSync(callLog(), { recursive: true });
      appendFileSync(`${callLog()}/${entry.at.slice(0, 10)}.jsonl`, `${JSON.stringify(entry)}\n`);
    } catch {}
  };
  Object.assign(host, { publicOnly: !!options.publicOnly, ...(options.elsewhere?.length && { elsewhere: (id: string) => within(options.elsewhere!, theBot, guildId, id) }), ...(options.restartCheck?.length && { restart: restartSelf }) }, options.hooks?.(host));
  load();
  options.screen?.((m, review, bot, why) => {
    // a link preview arriving isn't the message arriving again
    if (why === "unfurled") return;
    theBot = bot;
    guildId ||= m.guild_id!;
    deliver(m as Message, review, bot, why);
  }, { publicOnly: !!options.publicOnly });
  return { feature: agent, host, tell, label, latest: (channel: string) => latest.get(channel) };
}

export const _forTests = { pending, session: () => session, host, tick };
