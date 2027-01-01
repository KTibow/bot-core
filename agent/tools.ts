// What the agent can do in Discord. Saying nothing is the default: its own text goes to the log, and
// only these tools reach anyone. Every definition here is plain data (a name, a description, a zod
// shape, a function), so moving off Claude Code means rewriting session.ts and nothing here.
//
// The gate: anything that speaks or changes a ticket takes `last_seen`, the newest message id the
// agent had seen in that channel. If someone has said something since, the call is refused and hands
// back what they said, so the agent decides again knowing it. Sending is checked twice, since the
// typing pause is exactly when someone tends to start talking.

import { readFile, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute } from "node:path";
import { inflateSync } from "node:zlib";
import { z } from "zod";
import { discord, editable, embedText, forwardLines, richLines, search, sentEmbeds, type Channel as RestChannel, type Message as RestMessage } from "../discord.ts";
import { config } from "./config.ts";
import { check, checkTimes, INSIST, isSecretFile, observe } from "./egress.ts";
import { describe, type Scope } from "./scopes.ts";

// an instance's own tools build their shapes with this zod, so the SDK sees one copy of it
export { z };

export type Tool = {
  name: string;
  description: string;
  shape: z.ZodRawShape;
  /** only reads: subagents get these, and other agents can borrow them */
  readOnly?: boolean;
  /** text, or text plus images */
  run(args: any): Promise<string | { text: string; images: { data: string; mimeType: string }[] }>;
};

/** The parts of the live bot the tools lean on; feature.ts provides them, and an instance can add hooks. */
export type Host = {
  guildId(): string;
  scope(channelId: string): Promise<Scope>;
  channelName(channelId: string): string;
  /** newest message from anyone but the bot in this channel, as far as the gateway has seen */
  latest(channelId: string): string | undefined;
  /** a channel the gateway hasn't told it about yet */
  learned(channel: RestChannel): void;
  /** the channel's status line (a ticket's), if the instance keeps one */
  status(channelId: string): string | undefined;
  /** the channel's messages since this id, rendered for the agent */
  since(channelId: string, id: string): Promise<string>;
  /** why it mustn't speak here now, if it mustn't; `text` is what it would say, which a rule that holds a message once needs */
  mayTalk(channelId: string, scope: Scope, text?: string): string | undefined;
  /** a note handed back with a message that did go out, for limits that warn rather than refuse */
  talkWarning?(channelId: string, scope: Scope): string | undefined;
  /** staff told it to speak here, in this channel or by pointing at it from another */
  staffAsked(channelId: string): boolean;
  isMine(channelId: string, messageId: string): boolean;
  /** the bot posted here */
  posted(channelId: string, id: string, scope: Scope, text: string): void;
  /** where it may speak: everywhere, or it tells the operator what it would have said */
  voice(scope: Scope): boolean;
  /** recent lines in the channel, as the audience sees them */
  recent(channelId: string): Promise<string[]>;
  shadow(channelId: string, text: string): Promise<void>;
  /** jev has just stopped answering, so messages go out without its check: told to the operator */
  jevDown?(why: string): void;
  remind(at: number, note: string, scope: string): void;
  /** what's kept over restarts (state/memory.json); an instance keeps its own keys here, and calls save() after changing them */
  memory: Record<string, any>;
  save(): void;
  log(line: string): void;
  // ---- the instance's hooks (AgentOptions in feature.ts)
  /** why `send` mustn't post this here, if it mustn't */
  beforeSend?(channelId: string, scope: Scope, text: { shown: string; said: string }): Promise<string | undefined>;
  /** after `send` posted */
  afterSend?(channelId: string, id: string, scope: Scope, brief: string): Promise<void>;
  /** names `@name` may stand for in this channel besides the people who spoke in it (`@customer`), to user ids */
  pingAliases?(channelId: string, scope: Scope): Promise<Record<string, string>>;
  /** `read`'s whole_ticket: every message in a ticket and its threads, or undefined if it isn't one */
  wholeTicket?(channelId: string): Promise<string | undefined>;
  /** set by createAgent: it works only in public channels, so the tools refuse the rest */
  publicOnly?: boolean;
  /** set by createAgent: whether a channel is another agent's on the same account (AgentOptions.elsewhere) */
  elsewhere?(channelId: string): boolean;
  /** checks the bot's code imports, then restarts the whole process (systemd brings it back); why not, if it won't */
  restart?(why: string): Promise<string>;
};

const NO_MENTIONS = { parse: [] as string[] };
const MAX_CHARS = 1900;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** How long a message takes to appear after typing starts, so it doesn't land in the same instant. */
const pause = (text: string) => Math.min(6000, 900 + text.length * 25);

// Discord's indicator lasts about 10 seconds. `typing` keeps it up until the message goes out, the turn
// ends (feature.ts) or TYPING_MAX_MS passes, so it means the same thing however long the work takes.
const TYPING_REFRESH_MS = 8000;
const TYPING_MAX_MS = 2 * 60_000;
const typingNow = new Map<string, { since: number; timer: NodeJS.Timeout }>();
const showTyping = (channel: string) => discord(`/channels/${channel}/typing`, { method: "POST" }).catch(() => {});
export function startTyping(channel: string) {
  if (typingNow.has(channel)) return;
  const since = Date.now();
  void showTyping(channel);
  const timer = setInterval(() => (Date.now() - since >= TYPING_MAX_MS ? stopTyping(channel) : void showTyping(channel)), TYPING_REFRESH_MS);
  timer.unref();
  typingNow.set(channel, { since, timer });
}
/** One channel, or with no argument all of them. */
export function stopTyping(channel?: string) {
  for (const [c, t] of typingNow) {
    if (channel && c !== channel) continue;
    clearInterval(t.timer);
    typingNow.delete(c);
  }
}

const emoji = (e: string) => encodeURIComponent(e.replace(/^<a?:|>$/g, ""));

/** A plain `@name` shows as text and pings nobody, so it becomes a real mention for anyone who's spoken
 *  in the channel lately (`@customer` for a ticket's opener), and doubled mentions collapse to one. */
async function withPings(host: Host, channel: string, text: string, scope: Scope) {
  const plain = /(^|\s)@([\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*)/gu;
  if (!text.match(plain)) return text;
  const ids = new Map<string, string>();
  for (const m of await discord<RestMessage[]>(`/channels/${channel}/messages?limit=100`).catch(() => [] as RestMessage[]))
    if (!m.author.bot) for (const n of [m.author.username, m.author.global_name]) if (n) ids.set(n.toLowerCase(), m.author.id);
  for (const [alias, id] of Object.entries((await host.pingAliases?.(channel, scope).catch(() => undefined)) ?? {})) ids.set(alias.toLowerCase(), id);
  return text.replace(plain, (all, pre: string, n: string) => (ids.has(n.toLowerCase()) ? `${pre}<@${ids.get(n.toLowerCase())}>` : all)).replace(/(<@!?(\d+)>)\s+<@!?\2>/g, "$1");
}

// ---- what a message can be, beyond text --------------------------------------------------------

const MAX_FILE_BYTES = 20 * 1024 * 1024; // Discord's default per-file limit
const MAX_FILES = 10;
const MAX_CHECKED_BYTES = 2_000_000; // past this a text file counts as one the checks can't read

const message = z.record(z.string(), z.any()).optional().describe("Raw Discord message JSON, anything the API takes: flags, components (Components V2 with flags 32768), embeds, poll. `text` becomes its content, or on a V2 message a Text Display before its components.");

const messageFile = z
  .string()
  .optional()
  .describe("Absolute path to a JSON file with the message JSON, sent exactly as the file has it: for a message kept in a file (a status board), so that none of it is retyped. The message is read back afterwards and Discord's copy compared with the file.");

type Loaded = { name: string; data: Buffer; text?: string };

/** The files to attach, or why not. `text` is set when the checks can read it. */
async function load(paths: string[]): Promise<Loaded[] | string> {
  if (paths.length > MAX_FILES) return `at most ${MAX_FILES} files`;
  const out: Loaded[] = [];
  for (const path of paths) {
    if (!isAbsolute(path)) return `${path} isn't an absolute path`;
    const real = await realpath(path).catch(() => undefined);
    if (!real) return `${path} doesn't exist`;
    if (isSecretFile(real)) return `${path} is a secrets file`;
    const info = await stat(real);
    if (!info.isFile()) return `${path} isn't a file`;
    if (info.size > MAX_FILE_BYTES) return `${path} is over Discord's 20 MiB limit`;
    const data = await readFile(real);
    const isText = info.size <= MAX_CHECKED_BYTES && !data.subarray(0, 8192).includes(0);
    out.push({ name: basename(path).replace(/[^\w.-]/g, "_"), data, text: isText ? data.toString("utf8") : pictureWords(data) });
  }
  return out;
}

/** The words a diagram from core/addons/viz draws, which it keeps in the PNG (a zTXt chunk named viz-text), so the checks
 *  can read a picture they can't see. Undefined for any other binary file. */
function pictureWords(data: Buffer): string | undefined {
  if (!data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return;
  for (let at = 8; at + 12 <= data.length; ) {
    const len = data.readUInt32BE(at);
    const type = data.toString("latin1", at + 4, at + 8);
    if (type === "zTXt") {
      const body = data.subarray(at + 8, at + 8 + len);
      const nul = body.indexOf(0);
      if (body.toString("latin1", 0, nul) === "viz-text") {
        try {
          return inflateSync(body.subarray(nul + 2)).toString("utf8");
        } catch {
          return;
        }
      }
    }
    if (type === "IEND") return;
    at += 12 + len;
  }
}

/** Every string in some JSON: all of it may be shown to someone, so all of it gets checked. */
const strings = (v: unknown): string[] => (typeof v === "string" ? [v] : Array.isArray(v) ? v.flatMap(strings) : v && typeof v === "object" ? Object.values(v).flatMap(strings) : []);

/** For tools whose text is checked by `checkTimes`. */
export const RAW_TIMES_OK = z.boolean().optional().describe("Leave this out. Only for when the raw text is itself the point (someone has to match that exact string, say); otherwise raw times like 18:27Z are refused, with the <t:…> to use instead.");

/** The strings in some message JSON where Discord renders <t:…>. Not an embed's `timestamp`, or a button. */
export const rendered = (v: unknown): string[] => (v && typeof v === "object" ? Object.entries(v).flatMap(([k, x]) => (typeof x === "string" ? (["content", "description", "value"].includes(k) ? [x] : []) : rendered(x))) : []);

/** A copy with each string under `key` passed through `fn`. */
async function mapKey(v: unknown, key: string, fn: (s: string) => string | Promise<string>): Promise<any> {
  if (Array.isArray(v)) return Promise.all(v.map((x) => mapKey(x, key, fn)));
  if (!v || typeof v !== "object") return v;
  const pairs = await Promise.all(Object.entries(v).map(async ([k, x]) => [k, k === key && typeof x === "string" ? await fn(x) : await mapKey(x, key, fn)]));
  return Object.fromEntries(pairs);
}

/** Components V2 (message flag 1 << 15): no `content` or `embeds`; text goes in Text Display components. */
const V2 = 1 << 15;
/** The body to send: `text` as `content`, or on a V2 message as a Text Display ahead of its components. */
function withText(raw: Record<string, any> | undefined, text: string | undefined) {
  if (!text) return { ...raw };
  if (raw && Number(raw.flags ?? 0) & V2) return { ...raw, components: [{ type: 10, content: text }, ...(raw.components ?? [])] };
  return { ...raw, content: text };
}

// ---- a message kept in a file ---------------------------------------------------------------

const MAX_MESSAGE_FILE_BYTES = 256 * 1024;

/** The message JSON a file holds, or why not. The guards an attachment gets: a real file, not a secrets file, small. */
export async function readMessageFile(path: string): Promise<Record<string, any> | string> {
  if (!isAbsolute(path)) return `${path} isn't an absolute path`;
  const real = await realpath(path).catch(() => undefined);
  if (!real) return `${path} doesn't exist`;
  if (isSecretFile(real)) return `${path} is a secrets file`;
  const info = await stat(real).catch(() => undefined);
  if (!info?.isFile()) return `${path} isn't a file`;
  if (info.size > MAX_MESSAGE_FILE_BYTES) return `${path} is over ${MAX_MESSAGE_FILE_BYTES / 1024} KiB`;
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(real, "utf8"));
  } catch (e) {
    return `${path} isn't JSON: ${(e as Error).message}`;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return `${path} isn't a JSON object`;
  return parsed as Record<string, any>;
}

/** A stretch of text that doesn't cut a character in two at either end. */
const stretch = (s: string, from: number, to: number) => {
  for (; 0 < from && from < s.length && /[\uDC00-\uDFFF]/.test(s[from]); from--);
  for (; 0 < to && to < s.length && /[\uDC00-\uDFFF]/.test(s[to]); to--);
  return `${from ? "…" : ""}${s.slice(from, to)}${to < s.length ? "…" : ""}`;
};

const field = (at: string, sent: unknown, asked: unknown) => {
  const show = (v: unknown) => {
    const s = v === undefined ? "(nothing)" : typeof v === "string" ? v : JSON.stringify(v);
    return s.length > 300 ? `${s.slice(0, 300)}…` : s;
  };
  if (typeof sent === "string" && typeof asked === "string" && (sent.length > 300 || asked.length > 300)) {
    let p = 0;
    while (p < sent.length && p < asked.length && sent[p] === asked[p]) p++;
    const from = Math.max(0, p - 100);
    return `${at}:\n    as Discord has it: ${stretch(sent, from, p + 160)}\n    as asked: ${stretch(asked, from, p + 160)}`;
  }
  return `${at}:\n    as Discord has it: ${show(sent)}\n    as asked: ${show(asked)}`;
};

/** Where the message Discord has differs from the one asked for, field by field. Only what was asked for is compared,
 *  since Discord adds fields of its own; and an `attachment://…` in what was asked for stands for the link Discord gives it. */
export function differences(sent: unknown, asked: unknown, at = "message"): string[] {
  if (Array.isArray(asked)) return Array.isArray(sent) ? asked.flatMap((x, i) => differences(sent[i], x, `${at}[${i}]`)) : [field(at, sent, asked)];
  if (asked && typeof asked === "object")
    return sent && typeof sent === "object"
      ? Object.keys(asked)
          .filter((k) => k !== "id")
          .flatMap((k) => differences((sent as any)[k], (asked as any)[k], `${at}.${k}`))
      : [field(at, sent, asked)];
  if (typeof asked === "string" && asked.startsWith("attachment://") && typeof sent === "string") return [];
  return sent === asked ? [] : [field(at, sent, asked)];
}

/** The message as Discord has it, against the JSON asked for. Never throws: the message is already out. */
async function readBack(channel: string, id: string, asked: Record<string, any>): Promise<string> {
  try {
    const m = await discord<RestMessage>(`/channels/${channel}/messages/${id}`);
    const diff = differences(editable(m), asked);
    return diff.length ? ` Discord's copy differs from what was asked for:\n${diff.slice(0, 6).join("\n")}` : " Discord's copy matches.";
  } catch (e) {
    return ` It couldn't be read back afterwards (${(e as Error).message}), so compare it with \`read\`, \`json: true\`.`;
  }
}

/** JSON, or multipart when there are files. */
function request(method: string, body: object, files: Loaded[]): RequestInit {
  if (!files.length) return { method, body: JSON.stringify(body) };
  const form = new FormData();
  form.set("payload_json", JSON.stringify({ ...body, attachments: files.map((f, id) => ({ id, filename: f.name })) }));
  files.forEach((f, i) => form.set(`files[${i}]`, new Blob([new Uint8Array(f.data)]), f.name));
  return { method, body: form };
}

/** undefined if nobody has spoken in the channel since the agent last looked; otherwise why not, with what they said. */
export async function stale(host: Host, channel: string, lastSeen?: string) {
  const latest = host.latest(channel);
  if (!latest || latest === lastSeen || (lastSeen && BigInt(latest) < BigInt(lastSeen))) return;
  const said = lastSeen ? await host.since(channel, lastSeen).catch(() => "(couldn't read them)") : "(you didn't pass last_seen)";
  return `NOT DONE: there are newer messages in ${host.channelName(channel)} (latest ${latest}). Decide again knowing them; to go ahead anyway, call this again with last_seen=${latest}.\n${said}`;
}

/** The arguments most tools share. */
export const lastSeenArg = z.string().describe("Newest message id you've seen in this channel. Refused if there's anything newer.");
export const channelArg = z.string().describe("Channel or thread id");

export function tools(host: Host): Tool[] {
  const lastSeen = lastSeenArg;
  const channel = channelArg;
  const rawTimesOk = RAW_TIMES_OK;
  /** The checks on something about to be said in a channel (egress.ts). */
  const judge = async (channel: string, scope: Scope, text: string) => {
    const v = await check(text, scope, audience(channel, scope, host), await host.recent(channel), host.staffAsked(channel), channel);
    if (v.ok && v.down) host.jevDown?.(v.down);
    return v;
  };
  const or = (v: { once?: boolean }, otherwise: string) => (v.once ? `${INSIST}. Otherwise ${otherwise}` : `${otherwise[0].toUpperCase()}${otherwise.slice(1)}`);
  /** Why not, for a public-only bot in a channel that isn't public, even one Discord lets it see. */
  const offLimits = async (id: string) =>
    host.elsewhere?.(id) ? `NOT DONE: ${host.channelName(id)} belongs to another agent on this account; stay out of it.` :
    host.publicOnly && (await host.scope(id)).kind !== "public" ? `NOT DONE: ${host.channelName(id)} isn't a public channel, and you only read and speak in public ones.` : undefined;

  return [
    {
      name: "send",
      description:
        "Say something in a channel or thread: text, files, or any message JSON Discord takes. This is the only way anyone hears from you. Shows typing for a moment first, then posts, unless someone spoke in the meantime or a check refuses it (it says why).",
      shape: {
        channel,
        text: z.string().max(MAX_CHARS).optional(),
        files: z.array(z.string()).optional().describe("Absolute paths on this machine to attach, as attachment://<file name>"),
        message,
        message_file: messageFile,
        last_seen: lastSeen,
        raw_times_ok: rawTimesOk,
        reply_to: z.string().optional().describe("Message id to reply to. Use only when it isn't obvious from the flow."),
      },
      async run({ channel, text: written, files: paths, message: rawIn, message_file, last_seen, raw_times_ok, reply_to }) {
        const off = await offLimits(channel);
        if (off) return off;
        if (message_file && rawIn) return "NOT SENT: give `message` or `message_file`, not both.";
        const raw = message_file ? await readMessageFile(message_file) : rawIn;
        if (typeof raw === "string") return `NOT SENT: ${raw}.`;
        if (!written && !paths?.length && !raw) return "NOT SENT: there's nothing in it.";
        const scope = await host.scope(channel);
        const text = written && (await withPings(host, channel, written, scope));
        const rest = raw && (await mapKey(raw, "content", (s) => withPings(host, channel, s, scope)));
        const files = await load(paths ?? []);
        if (typeof files === "string") return `NOT SENT: ${files}.`;
        const shown = [text, ...strings(rest)].filter(Boolean).join("\n");
        const said = [shown, ...files.flatMap((f) => f.text ?? [])].filter(Boolean).join("\n");
        // what goes in the log and the leak check's memory of its own words: a whole file is neither
        const brief = [shown, ...files.map((f) => `[file: ${f.name}]`)].filter(Boolean).join("\n");
        const unread = files.filter((f) => f.text === undefined).map((f) => f.name);
        // a file the checks can't read (a photo, a PDF; diagrams from core/addons/viz carry their words and are read) needs a
        // person to vouch for it, where there's an audience to protect; a bot that only checks for secrets has none
        if (unread.length && scope.kind !== "team" && config().egress !== "secrets" && !host.staffAsked(channel)) return `NOT SENT: the checks can't read ${unread.join(", ")}, so staff have to ask for it here. A diagram drawn with core/addons/viz carries its words and goes through.`;
        const before = await stale(host, channel, last_seen);
        if (before) return before;
        const blocked = host.mayTalk(channel, scope, said);
        if (blocked) return `NOT SENT: ${blocked}`;
        const instanceRule = await host.beforeSend?.(channel, scope, { shown, said });
        if (instanceRule) return `NOT SENT: ${instanceRule}`;
        const times = checkTimes([text, ...rendered(rest)].filter(Boolean).join("\n"), raw_times_ok);
        const verdict = times.ok ? await judge(channel, scope, said) : times;
        if (!verdict.ok) {
          host.log(`refused in ${host.channelName(channel)}: ${verdict.why}: ${brief}`);
          return `NOT SENT: ${verdict.why}. ${or(verdict, "rephrase, or say nothing.")}`;
        }
        if (!host.voice(scope)) {
          await host.shadow(channel, brief);
          return `Not posted: you aren't speaking in ${describe(scope)} channels yet. The operator saw what you'd have said.`;
        }
        // if it's already been typing, that time counts
        const since = typingNow.get(channel)?.since;
        if (!since) void showTyping(channel);
        await sleep(Math.max(0, pause(shown) - (since ? Date.now() - since : 0)));
        const during = await stale(host, channel, last_seen);
        if (during) return during;
        // only people named with <@id> get pinged, never a role or everyone, and never by a reply
        const ids = [...new Set([...shown.matchAll(/<@!?(\d+)>/g)].map((m) => m[1]))];
        const m = await discord<RestMessage>(
          `/channels/${channel}/messages`,
          request(
            "POST",
            {
              ...withText(rest, text),
              allowed_mentions: { ...NO_MENTIONS, users: ids.slice(0, 5), replied_user: false },
              ...(reply_to && { message_reference: { message_id: reply_to, fail_if_not_exists: false } }),
            },
            files,
          ),
        );
        stopTyping(channel);
        host.posted(channel, m.id, scope, brief);
        await host.afterSend?.(channel, m.id, scope, brief);
        const state = host.status(channel);
        const back = message_file ? await readBack(channel, m.id, withText(rest, text)) : "";
        const warning = host.talkWarning?.(channel, scope);
        return `Sent (${m.id}).${back}${state ? ` Its status line says: ${state}` : ""}${warning ? ` Note: ${warning}.` : ""}`;
      },
    },
    {
      name: "react",
      description: "React to a message. At most one per message.",
      shape: { channel, message_id: z.string(), emoji: z.string().describe("A unicode emoji, or name:id for a custom one") },
      async run({ channel, message_id, emoji: e }) {
        const off = await offLimits(channel);
        if (off) return off;
        const scope = await host.scope(channel);
        if (!host.voice(scope)) return "Not reacted: you aren't speaking there yet.";
        await discord(`/channels/${channel}/messages/${message_id}/reactions/${emoji(e)}/@me`, { method: "PUT" });
        return "Reacted.";
      },
    },
    {
      name: "unreact",
      description: "Take your own reaction back.",
      shape: { channel, message_id: z.string(), emoji: z.string() },
      async run({ channel, message_id, emoji: e }) {
        const off = await offLimits(channel);
        if (off) return off;
        await discord(`/channels/${channel}/messages/${message_id}/reactions/${emoji(e)}/@me`, { method: "DELETE" });
        return "Removed.";
      },
    },
    {
      name: "typing",
      description: "Show that you're typing, until you send in this channel, your turn ends or two minutes pass. People read it as a message coming soon.",
      shape: { channel },
      async run({ channel }) {
        const off = await offLimits(channel);
        if (off) return off;
        if (!host.voice(await host.scope(channel))) return "Skipped.";
        startTyping(channel);
        return "Typing.";
      },
    },
    {
      name: "edit",
      description: "Correct something you said. Better than a second message when it's a small fix. With `message_file`, a message kept in a file (a status board) is replaced with the file's JSON exactly, and read back.",
      shape: { channel, message_id: z.string(), text: z.string().max(MAX_CHARS).optional(), message, message_file: messageFile, raw_times_ok: rawTimesOk },
      async run({ channel, message_id, text, message: rawIn, message_file, raw_times_ok }) {
        const off = await offLimits(channel);
        if (off) return off;
        if (message_file && rawIn) return "NOT EDITED: give `message` or `message_file`, not both.";
        const raw = message_file ? await readMessageFile(message_file) : rawIn;
        if (typeof raw === "string") return `NOT EDITED: ${raw}.`;
        if (!text && !raw) return "NOT EDITED: there's nothing in it.";
        const scope = await host.scope(channel);
        const said = [text, ...strings(raw)].filter(Boolean).join("\n");
        const times = checkTimes([text, ...rendered(raw)].filter(Boolean).join("\n"), raw_times_ok);
        const verdict = times.ok ? await judge(channel, scope, said) : times;
        if (!verdict.ok) return `NOT EDITED: ${verdict.why}. ${or(verdict, "rephrase, or leave it.")}`;
        await discord(`/channels/${channel}/messages/${message_id}`, { method: "PATCH", body: JSON.stringify({ ...withText(raw, text), allowed_mentions: NO_MENTIONS }) });
        const back = message_file ? await readBack(channel, message_id, withText(raw, text)) : "";
        return `Edited.${back}`;
      },
    },
    {
      name: "unsend",
      description: "Delete one of your own messages.",
      shape: { channel, message_id: z.string() },
      async run({ channel, message_id }) {
        // the bot's role can delete anyone's messages; this tool only ever deletes its own
        if (!host.isMine(channel, message_id)) return "That isn't one of your recent messages.";
        await discord(`/channels/${channel}/messages/${message_id}`, { method: "DELETE" });
        return "Deleted.";
      },
    },
    {
      name: "read",
      readOnly: true,
      description: `A channel's recent messages${host.wholeTicket ? " (or a whole ticket with its threads)" : ""}. What it returns stays in that channel's scope.`,
      shape: {
        channel,
        limit: z.number().max(100).optional(),
        before: z.string().optional(),
        ...(host.wholeTicket && { whole_ticket: z.boolean().optional().describe("Every message in this ticket and its threads, with speakers labelled") }),
        json: z.boolean().optional().describe("Each message as the JSON that would send it (content, embeds, components, flags): what to start from when you edit one"),
      },
      async run({ channel, limit, before, whole_ticket, json }) {
        const off = await offLimits(channel);
        if (off) return off;
        const scope = await host.scope(channel);
        if (whole_ticket && host.wholeTicket) {
          const text = await host.wholeTicket(channel);
          if (text === undefined) return "That isn't an open ticket.";
          observe(text, scope);
          return `scope ${describe(scope)}\n${text}`;
        }
        const q = new URLSearchParams({ limit: String(limit ?? 30), ...(before && { before }) });
        const page = await discord<RestMessage[]>(`/channels/${channel}/messages?${q}`);
        const text = page
          .reverse()
          .map((m) => (json ? `${head(m)} ${JSON.stringify(editable(m))}` : line(m)))
          .join("\n");
        observe(text, scope);
        return `scope ${describe(scope)} · ${host.channelName(channel)}\n${text || "(nothing)"}`;
      },
    },
    {
      name: "search",
      readOnly: true,
      description: "Search the server's messages. Each result is tagged with its channel; it stays in that channel's scope.",
      shape: { content: z.string().optional(), author_id: z.string().optional(), channel_id: z.string().optional() },
      async run({ content, author_id, channel_id }) {
        const params: Record<string, string> = {};
        if (content) params.content = content;
        if (author_id) params.author_id = author_id;
        if (channel_id) params.channel_id = channel_id;
        const hits = await search<RestMessage & { channel_id: string }>(host.guildId(), params);
        const rows = await Promise.all(
          hits.slice(0, 25).map(async (m) => {
            const scope = await host.scope(m.channel_id);
            // a public-only bot doesn't see what's in private channels, even in search results
            if (host.publicOnly && scope.kind !== "public") return "";
            observe(m.content ?? "", scope);
            return `[${host.channelName(m.channel_id)} · ${describe(scope)}] ${line(m)}`;
          }),
        );
        return rows.filter(Boolean).join("\n") || "(nothing)";
      },
    },
    {
      name: "create_thread",
      description: "Start a thread in a channel. Private by default, which in a ticket means the customer can't see it. With `message` it hangs off that message instead, anyone's, and everyone who can see the channel can see it. People in `members` are added without a ping; `send` to it to talk to them.",
      shape: {
        channel,
        name: z.string().min(1).max(100),
        message: z.string().optional().describe("Id or link of the message in that channel to start it from; never private"),
        private: z.boolean().optional().describe("Default true, or false with `message`"),
        members: z.array(z.string()).optional().describe("User ids to add"),
      },
      async run({ channel, name, message, private: isPrivate = !message, members = [] }) {
        const off = await offLimits(channel);
        if (off) return off;
        if (message && isPrivate) return "NOT DONE: a thread on a message can't be private. Leave out `message`, or `private`.";
        if (!isPrivate) {
          const scope = await host.scope(channel);
          const verdict = await judge(channel, scope, name);
          if (!verdict.ok) return `NOT DONE: ${verdict.why}. ${or(verdict, "pick another name.")}`;
        }
        const thread = message
          ? await discord<RestChannel>(`/channels/${channel}/messages/${message.match(/\d+(?=\D*$)/)?.[0] ?? message}/threads`, { method: "POST", body: JSON.stringify({ name, auto_archive_duration: 10080 }) })
          : await discord<RestChannel>(`/channels/${channel}/threads`, { method: "POST", body: JSON.stringify({ name, type: isPrivate ? 12 : 11, invitable: true, auto_archive_duration: 10080 }) });
        host.learned(thread);
        const missed: string[] = [];
        for (const id of members) await discord(`/channels/${thread.id}/thread-members/${id}`, { method: "PUT" }).catch(() => missed.push(id));
        return `Created ${thread.id}.${missed.length ? ` Couldn't add ${missed.join(", ")}.` : ""}`;
      },
    },
    {
      name: "rename_thread",
      description:
        "Rename a thread, when what it's about or its status changes. A `<#id>` mention anywhere shows a thread's current name, so the name is also its label wherever it's linked. Each rename leaves a \"changed the thread name\" line in the thread that can't be deleted, and Discord allows about 2 renames per thread per 10 minutes, so rename when the gist changes, not for each better wording.",
      shape: { thread: z.string(), name: z.string().min(1).max(100) },
      async run({ thread, name }) {
        const off = await offLimits(thread);
        if (off) return off;
        const t = await discord<RestChannel>(`/channels/${thread}`).catch(() => undefined);
        if (!t || t.type < 10 || t.type > 12) return "NOT RENAMED: that isn't a thread.";
        if (t.type !== 12) {
          // a public thread's name is seen by whoever can see its channel, so it gets create_thread's check
          const scope = await host.scope(thread);
          const verdict = await judge(thread, scope, name);
          if (!verdict.ok) return `NOT RENAMED: ${verdict.why}. ${or(verdict, "pick another name.")}`;
        }
        await discord(`/channels/${thread}`, { method: "PATCH", body: JSON.stringify({ name }) });
        return `Renamed to ${name}.`;
      },
    },
    {
      name: "close_thread",
      description:
        "Archive a thread once nothing is left in it for anyone: it drops out of the channel's active threads, and a post in it (yours included) brings it back, so people can still reply. `reopen` un-archives it. `lock` (default false) also stops anyone but moderators from reopening it; use it only when staff ask.",
      shape: { thread: z.string(), reopen: z.boolean().optional(), lock: z.boolean().optional() },
      async run({ thread, reopen = false, lock = false }) {
        const off = await offLimits(thread);
        if (off) return off;
        const t = await discord<RestChannel>(`/channels/${thread}`).catch(() => undefined);
        if (!t || t.type < 10 || t.type > 12) return "NOT DONE: that isn't a thread.";
        // archived and locked go in one PATCH; unarchiving also unlocks, so a reopened thread is open to everyone
        await discord(`/channels/${thread}`, { method: "PATCH", body: JSON.stringify(reopen ? { archived: false, locked: false } : { archived: true, locked: lock }) });
        return reopen ? "Reopened." : lock ? "Archived and locked." : "Archived.";
      },
    },
    {
      name: "view_image",
      readOnly: true,
      description: "Look at an image someone attached (a Discord CDN URL from a message).",
      shape: { url: z.string() },
      async run({ url }) {
        const host_ = new URL(url).hostname;
        if (host_ !== "cdn.discordapp.com" && host_ !== "media.discordapp.net") return "Only Discord attachment URLs.";
        const res = await fetch(url);
        const mimeType = res.headers.get("content-type")?.split(";")[0] ?? "";
        if (!res.ok || !/^image\/(png|jpeg|gif|webp)$/.test(mimeType)) return `Can't view that (${res.status} ${mimeType}).`;
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length > 5_000_000) return "Too large to view.";
        return { text: "The image:", images: [{ data: buf.toString("base64"), mimeType }] };
      },
    },
    ...(host.restart
      ? [
          {
            name: "restart",
            description:
              "Restart this bot, so code changes (yours, or ones you were told about) take effect. It first imports everything the bot loads in a separate process and refuses, with the error, if anything doesn't import, so a broken edit can't take the bot down. Every agent in this bot restarts with it, and it's back in about 15 seconds; your session resumes, and you're told it was you. If someone is waiting on you, say you're restarting first.",
            shape: { why: z.string().min(5).max(200).describe("What changed and needs the restart, in a line") },
            async run({ why }: { why: string }) {
              return host.restart!(why);
            },
          } satisfies Tool,
        ]
      : []),
    {
      name: "remind",
      description: "Wake yourself at a time with a note, in case nothing else does. The note goes into the scope you name.",
      shape: { at: z.number().describe("Unix seconds"), note: z.string(), channel: channel.describe("The channel this is about; the note keeps that channel's scope") },
      async run({ at, note, channel }) {
        host.remind(at, note, channel);
        return `Will wake you <t:${at}>.`;
      },
    },
  ];
}

/** Who'll read it, for the leak check. */
export function audience(channel: string, scope: Scope, host: Host) {
  const name = host.channelName(channel);
  if (scope.kind === "public") return `${name}, a public channel anyone in the server can read`;
  if (scope.kind === "shared") return `${name}, a private support ticket or partner channel: only that customer or partner, plus staff`;
  return `${name}, a private staff channel`;
}

export const line = (m: RestMessage) => {
  // everything it says, embeds in full: a message is often only an embed or components, and its edits start from here
  const text = [m.content, ...forwardLines(m), ...richLines(m), ...sentEmbeds(m).map((e) => `[embed: ${embedText(e)}]`)].filter(Boolean).join("\n");
  const files = m.attachments?.map((a) => a.url).join(" ");
  // an answer is often in the thread on a message, which nothing else here shows; `<#id>` is what `read` takes
  const thread = m.thread ? `\n[thread on this message: <#${m.thread.id}> "${m.thread.name}", ${m.thread.total_message_sent ?? m.thread.message_count ?? "?"} messages: read it for the replies]` : "";
  return `${head(m)} ${text}${files ? ` ${files}` : ""}${thread}`;
};
const head = (m: RestMessage) => `[${m.timestamp.slice(0, 16)}Z ${m.id}] ${m.author.global_name ?? m.author.username}${m.author.bot ? " (bot)" : ""} <${m.author.id}>:`;
