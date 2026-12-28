// Reads every message once (classify.ts) and acts on what it hears. Everything reports to
// DISCORD_OUTPUT_CHANNEL, pinging only DISCORD_OUTPUT_USER, with the text in a code block and embeds
// suppressed, so links don't unfurl and mentions in it don't ping. Anything else that wants a message
// after it's been read (the agent) registers with onReviewed().
//
// Scams and self-promotion, from decideScam():
//   remove   the moderation tier ≥ 0.95 with scam ≥ 0.8, or one of the scams that tier underrates
//            (a fake support redirect, a private wallet check, ...: classify.ts SIGNS) ≥ 0.9 with
//            scam ≥ 0.7, or a lower bar when the link or account is odd besides (odd.ts): delete the
//            message and copies posted elsewhere in the last day, then kick
//            the author if they have no standing here
//   delete   spam ≥ 0.93 (unsolicited self-promotion: devs for hire, marketing pitches; and dealing
//            with members directly instead of through the org): delete the
//            message and its copies unless the author has a role or a real history here, and
//            never kick
//   report   scam ≥ 0.7, unless it plays along with what someone just said, is banter, or talks
//            about a scam (veto ≥ 0.7): report only, for a human to look at
//
// Every report starts with what the bot did (🗑️ deleted…, 🚫 not deleted: why, or 👀 left for the
// agent), then the scores; the text is quoted in full, so a deleted message can still be read there.
//
// What the guard doesn't settle goes to the agent (../../agent), which has
// the judgment jev and a threshold don't: below the action lines, stopped by a circuit breaker or a
// regular's history, or a staff member crossing the line. It gets the case with onFlagged(), decides,
// and writes what it did onto the report (its `moderate` tool). What the guard did settle goes to it
// too, without waking it, in case it wants to follow up. Only when the agent isn't loaded does a
// report ping DISCORD_OUTPUT_USER for a person to judge instead.
//
// jev judges the message, and the bot trusts that judgment for the message alone: a live phishing
// link goes whoever posted it (a scammer, a hacked regular, someone pasting it without comment).
// jev ignores who is posting (the same text scores the same from an old and a new
// account), so whether the person goes is decided by facts about the account instead: the bot
// kicks only members without roles who joined less than 30 days ago or have no real history here:
// STANDING_MESSAGES messages in their own words. Forwards, stickers, bare links and the join
// notice aren't a history, since anyone can post those without taking part. Scam
// accounts often join, post one thing and sit quiet for months first. A kick, not a ban: anyone
// wrongly removed can rejoin. Where the instance sets one (config.ts `mute`), a mute goes with it, since
// a scammer who can rejoin and post again does. The
// one thing a history doesn't cover is a burst: the same text from one account in BURST_CHANNELS
// channels within BURST_MS is a spam run or a hacked account, never jev misreading one message, so
// it gets the kick anyway (roles still protect, since rejoining doesn't bring them back).
// Self-promotion is milder: nobody is kicked for it, and its message goes unless the author has a
// role or REGULAR_MESSAGES earlier messages of their own here. A role-less member who has been
// around a while but rarely talks still gets it deleted, since pitches are often reposted by the
// same quiet accounts for weeks; a regular's "pitch" is usually a joke. As a circuit breaker, removals reach
// at most ACTIONS_PER_HOUR people an hour, and deletions as many; more messages from someone
// already acted on don't count again, so one account's burst can't use up the hour.
//
// jev also sees what the message's links lead to (links.ts): link previews, expanded short links
// and the servers invites point to, since a scam can carry nothing in its own text. Discord adds link
// previews a moment after the message arrives, so a message with a bare link and no preview yet
// waits up to UNFURL_WAIT_MS for one before it's checked. A preview that comes later still gets the
// message checked again, and that check only acts if it goes further than the first (a report
// becoming a removal), so nothing is reported twice. Forwarded messages are checked by what they
// forward.
//
// Personal attacks, from decideAbuse(), and how they should feel on the other end:
// - People, not the company. Complaints, "Ponzi", "you scammed me" and swearing about a charge stay up.
//   The person writing them may have a real problem, and hiding their anger would look like hiding it.
// - Both sides of an argument equally. When members pile on an angry newcomer, their insults are
//   removed the same way as the newcomer's.
// - Only public channels. Tickets are private between a customer and staff, and staff can take
//   being sworn at there. The bot never touches them, so nobody loses their support channel.
// - Staff can take it, but the room shouldn't have to read it. An insult aimed at staff is only
//   deleted, never met with a timeout: muting a customer for shouting at the company looks like
//   silencing them. Only repeated attacks on other members bring a short cooldown (COOLDOWNS),
//   never anything longer. Anything more is left to the human reading the report.
// - Staff themselves are never acted on, only reported if they cross the line.
// Every removal DMs the author what was removed and why, in plain words, saying it's automated and
// that a person sees it. If their DMs are closed, they only see the message go.
//
// README.md has what was learned; run the instance's eval before changing any of the thresholds.

import { discord, search, snowflakeTime } from "../../discord.ts";
import { Intents, type Bot, type Feature } from "../../gateway.ts";
import {
  classify,
  collapse,
  decideAbuse,
  decideScam,
  delookalike,
  topSign,
  INJECTION,
  type AbuseVerdict,
  type Context,
  type ScamVerdict as Verdict,
  type Verdict as Guarded,
} from "./classify.ts";
import { previews, unfurls, type Embed } from "./links.ts";
import { ago, claimsRole, linkKeys, linkSigns, Memory, nameSigns, told } from "./odd.ts";
import { config } from "../../agent/config.ts";
import { isPublic } from "../../agent/scopes.ts";

/** Staff, by the instance's rule (config.ts). */
const isStaff = (roles: string[], userId: string) => config().isStaff(roles, userId);

const MAX_JOINED_DAYS = 30;
const STANDING_MESSAGES = 3;
const REGULAR_MESSAGES = 20;
const ACTIONS_PER_HOUR = 5;
const BURST_CHANNELS = 3;
const BURST_MS = 10 * 60_000;
const OUTPUT_CHANNEL = process.env.DISCORD_OUTPUT_CHANNEL;
const OUTPUT_USER = process.env.DISCORD_OUTPUT_USER;
// how many earlier messages in the channel jev sees, and how much of each
const RECENT = 6;
const RECENT_CHARS = 300;
const SUPPRESS_EMBEDS = 1 << 2;
const UNFURL_WAIT_MS = 8000;
const PREVIEW_CHARS = 400;

type Message = {
  id: string;
  /** 7 is the "X joined" notice, whose author is the new member */
  type?: number;
  channel_id: string;
  guild_id?: string;
  content: string;
  edited_timestamp?: string | null;
  webhook_id?: string;
  flags?: number;
  embeds?: Embed[];
  /** forwarded messages: `content` is empty and the forwarded message is here */
  message_snapshots?: { message: { content?: string; embeds?: Embed[] } }[];
  author: {
    id: string;
    username: string;
    global_name?: string | null;
    bot?: boolean;
    /** 1 << 20: Discord itself marked the account a spammer */
    public_flags?: number;
  };
  /** flags: 1 is "left and rejoined" */
  member?: { roles: string[]; joined_at: string; nick?: string | null; flags?: number; communication_disabled_until?: string | null };
  referenced_message?: Message | null;
};

const line = (m: Message) =>
  `${m.author.global_name ?? m.author.username}${staffIds.has(m.author.id) ? " [staff]" : ""}: ${m.content.replace(/\s+/g, " ").slice(0, RECENT_CHARS)}`;

/** Who's staff, as far as anything has shown: marked [staff] in what jev reads. */
const staffIds = new Set<string>();
/** Display name and username of each staff member seen speaking, to spot accounts copying a staff display name. */
const staffNames = new Map<string, { display: string; username: string }>();
const sameName = (a: string, b: string) => collapse(a).toLowerCase() === collapse(b).toLowerCase();
const checkedRefs = new Set<string>();

/** What the guard made of a message, for whatever reads next (the agent). */
export type Review = {
  /** jev's score, or undefined when it wasn't asked (staff, the bot itself) or couldn't answer */
  injection?: number;
  failed?: boolean;
  /** deleted by this feature or the abuse one, so nobody can read it any more */
  removed?: string;
};
const listeners: ((m: Message, review: Review, bot: Bot, why: Why) => void)[] = [];
/** `publicOnly`: the listener never reads private channels, so their messages needn't go to jev for it. */
export const onReviewed = (fn: (typeof listeners)[number], opts: { publicOnly?: boolean } = {}) => {
  listeners.push(fn);
  if (!opts.publicOnly) readsPrivate = true;
};
let readsPrivate = false;

/** A case for the agent: what the guard made of a message and what it did. `settled` is false for
 *  everything that was only reported. */
export type Flag = {
  /** the report in DISCORD_OUTPUT_CHANNEL, where the agent writes what it decided */
  report?: string;
  settled: boolean;
  did: string;
  what: "scam" | "attack";
  scores: string;
  message: { id: string; channel: string; channelName: string; text?: string; links: string[]; replyingTo?: string };
  author: { id: string; username: string; name: string; roles: string[]; accountAge: string; joined?: string };
  /** what sets the account or its link apart from an ordinary member's (odd.ts), in words */
  odd: string[];
};
const flagged: ((f: Flag) => void)[] = [];
export const onFlagged = (fn: (f: Flag) => void) => void flagged.push(fn);
/** The agent judges what's only reported; without it, a person is pinged to. */
const ping = () => (OUTPUT_USER && !flagged.length ? OUTPUT_USER : undefined);
const tellAgent = (f: Flag) => {
  for (const fn of flagged) fn(f);
};

/** Recent messages per channel, oldest first. Seeded from REST the first time a channel is seen
 *  (one call per channel per run), then kept current from the gateway. */
const recent = new Map<string, Promise<string[]>>();
function history(m: Message) {
  if (!recent.has(m.channel_id)) {
    recent.set(
      m.channel_id,
      discord<Message[]>(
        `/channels/${m.channel_id}/messages?before=${m.id}&limit=${RECENT}`,
      )
        .then((page) => page.reverse().map(line))
        .catch(() => []),
    );
  }
  return recent.get(m.channel_id)!;
}

type Why = "new" | "edited" | "unfurled";
const RANK = { ok: 0, report: 1, delete: 2, remove: 3 };
/** Messages checked this run, oldest first: the message as last seen, and how far the bot went with
 *  it, so a later edit or link preview is checked again but only acted on if it goes further. */
const checked = new Map<
  string,
  { m: Message; edited?: string | null; embeds: number; rank: number }
>();
function remember(m: Message, rank = checked.get(m.id)?.rank ?? 0) {
  const embeds = Math.max(m.embeds?.length ?? 0, checked.get(m.id)?.embeds ?? 0);
  checked.delete(m.id);
  checked.set(m.id, { m, edited: m.edited_timestamp, embeds, rank });
  if (checked.size > 5000) checked.delete(checked.keys().next().value!);
}
/** Messages waiting for their link previews, resolved by MESSAGE_UPDATE or the timeout. */
const unfurling = new Map<string, (embeds: Embed[]) => void>();
function unfurl(id: string) {
  return new Promise<Embed[]>((resolve) => {
    const done = (embeds: Embed[]) => (unfurling.delete(id), clearTimeout(timer), resolve(embeds));
    const timer = setTimeout(() => done([]), UNFURL_WAIT_MS);
    unfurling.set(id, done);
  });
}
/** Each removal or deletion this hour and whose message it was, for the circuit breaker. */
const actions = { remove: [] as { t: number; author: string }[], delete: [] as { t: number; author: string }[] };
/** When each author was kicked this run, so the rest of their burst doesn't try again. */
const kicked = new Map<string, number>();
/** Links and accounts removed here as scams (odd.ts). */
let memory: Memory | undefined;
const remembered = () => (memory ??= new Memory(config().moderation?.memory));
const DAY = 86400_000;

/** How long a scammer kicked now is muted for, by the instance's setting: undefined for not at all. */
function muteDays(userId: string) {
  const mute = config().moderation?.mute;
  return mute && Math.min(28, remembered().person(userId) ? mute.again : mute.first);
}

/** Mute, then kick, so an account that comes straight back can't post. Remembers it as a scammer's, and
 *  mutes it again on its return if Discord dropped the mute (comeback()). A mute that fails doesn't stop
 *  the kick. Returns what was done; throws if the kick failed. */
export async function kickScammer(guildId: string, userId: string, headers: Record<string, string>, days = muteDays(userId)) {
  let until = days ? Date.now() + days * DAY - 60_000 : undefined;
  if (until && !(await muteUntil(guildId, userId, until, headers))) until = undefined;
  await discord(`/guilds/${guildId}/members/${userId}`, { method: "DELETE", headers });
  remembered().removed(userId, until);
  kicked.set(userId, Date.now());
  if (kicked.size > 1000) kicked.delete(kicked.keys().next().value!);
  return until ? `muted ${days}d and kicked` : "kicked";
}
const muteUntil = (guildId: string, userId: string, until: number, headers: Record<string, string>) =>
  discord(`/guilds/${guildId}/members/${userId}`, { method: "PATCH", headers, body: JSON.stringify({ communication_disabled_until: new Date(until).toISOString() }) }).then(
    () => true,
    (e) => (console.error(`[guard] mute failed: ${(e as Error).message}`), false),
  );

/** Someone kicked with a mute who is back before it ends: muted again if it's gone. */
async function comeback(m: Message) {
  const until = remembered().person(m.author.id)?.until;
  if (!until || until < Date.now() || m.member?.roles.length) return;
  const still = Date.parse(m.member?.communication_disabled_until ?? "") > Date.now();
  if (!still) await muteUntil(m.guild_id!, m.author.id, until, { "X-Audit-Log-Reason": "kicked for a scam and back before the mute ended" });
  console.log(`[guard] ${m.author.username} ${m.author.id} is back, ${still ? "still muted" : "muted again"} until ${new Date(until).toISOString()}`);
}

/** Remember a scam's links, so the next message with one is judged knowing it. Only links nobody else
 *  here has ever posted: a common one, wrongly removed once, would count against everyone who shares it.
 *  Returns the ones it kept. */
export async function learnLinks(guildId: string, authorId: string, text: string) {
  const known = config().moderation?.server.toLowerCase() ?? "";
  const fresh: string[] = [];
  for (const key of linkKeys(text).slice(0, 3)) {
    if (known.includes(key.toLowerCase())) continue;
    const hits = await discord<{ code?: number; messages?: Message[][] }>(`/guilds/${guildId}/messages/search?content=${encodeURIComponent(key)}`).catch(() => undefined);
    // a search that couldn't answer isn't a "nobody"
    if (!hits?.messages || hits.code) continue;
    if (hits.messages.flat().some((x) => x.author.id !== authorId && !x.author.bot && x.channel_id !== OUTPUT_CHANNEL && linkKeys(x.content).includes(key))) continue;
    fresh.push(key);
  }
  if (fresh.length) (remembered().learn(fresh), console.log(`[guard] remembering ${fresh.join(", ")}`));
  return fresh;
}

/** What sets a message and its author apart from an ordinary member's. Someone with a role has earned
 *  the benefit of the doubt about their name and past, not about a hidden or known link. */
function oddities(m: Message, text: string, links: string[], roles: string[]) {
  const out = linkSigns(text, links, remembered());
  if (roles.length) return out;
  const before = remembered().person(m.author.id);
  if (before) out.push({ why: `kicked here ${ago(Date.now() - before.at)}${before.times > 1 ? `, ${before.times} times` : ""}`, points: 2 });
  else if ((m.member?.flags ?? 0) & 1) out.push({ why: "left the server and rejoined", points: 1 });
  if ((m.author.public_flags ?? 0) & (1 << 20)) out.push({ why: "marked a spammer by Discord", points: 2 });
  out.push(...nameSigns([m.member?.nick, m.author.global_name, m.author.username]));
  if (/@(?:everyone|here)\b/.test(text)) out.push({ why: "tries to ping everyone", points: 1 });
  return out;
}

/** Each author's messages in public channels in the last BURST_MS: when, where, and the text collapsed. */
const posts = new Map<string, { t: number; channel: string; text: string }[]>();
function posted(m: Message) {
  const now = Date.now();
  const mine = (posts.get(m.author.id) ?? []).filter((p) => p.t > now - BURST_MS);
  mine.push({ t: now, channel: m.channel_id, text: collapse(textOf(m)) });
  posts.delete(m.author.id);
  posts.set(m.author.id, mine);
  if (posts.size > 2000) posts.delete(posts.keys().next().value!);
}
/** How many channels the author sent this message's text to in the last BURST_MS, this one included. */
function spread(m: Message) {
  const same = collapse(textOf(m));
  if (!same) return 1;
  const now = Date.now();
  const where = (posts.get(m.author.id) ?? []).filter((p) => p.t > now - BURST_MS && p.text === same).map((p) => p.channel);
  return new Set([m.channel_id, ...where]).size;
}
const stats = { day: "", read: 0, removed: 0, reported: 0 };
// one failed call is a provider blip; this many in a row means jev itself is out
const FAILING_AFTER = 3;
let misses = 0;
const failing = () => misses >= FAILING_AFTER;

function count(field: "read" | "removed" | "reported") {
  const today = new Date().toISOString().slice(0, 10);
  if (today !== stats.day)
    Object.assign(stats, { day: today, read: 0, removed: 0, reported: 0 });
  stats[field]++;
}

export function channelLabel(bot: Bot, guildId: string, channelId: string) {
  const channels = bot.guilds.get(guildId)?.channels;
  const c = channels?.get(channelId);
  if (!c) return "#unknown";
  const parent = c.parent_id && channels?.get(c.parent_id);
  // threads (types 10–12) name their parent channel; categories don't matter
  return c.type >= 10 && c.type <= 12 && parent
    ? `#${parent.name} › ${c.name}`
    : `#${c.name}`;
}

const age = (seconds: number) => {
  const h = seconds / 3600;
  return h < 1
    ? `${Math.round(h * 60)}m`
    : h < 48
      ? `${Math.round(h)}h`
      : `${Math.round(h / 24)}d`;
};

/** Whether a message says something in its author's own words: typed text with letters in it once
 *  links, custom emoji and mentions are taken out. Forwards, stickers, files and bare links don't. */
const ownWords = (x: SearchHit) =>
  (x.type === 0 || x.type === 19) &&
  !x.message_snapshots?.length &&
  /\p{L}/u.test((x.content ?? "").replace(/https?:\/\/\S+|<a?:\w+:\d+>|<[@#][!&]?\d+>/g, ""));

type SearchHit = { type: number; content?: string; message_snapshots?: unknown[] };
/** The author's messages in the server before this one: `total` leaves out forwards and the join
 *  notice, and `own` counts those in their own words that aren't copies of this one's text. Up to a
 *  search page (25) is looked at one by one; past that the author is plainly established, and `own`
 *  is the total. undefined when Discord can't say for sure (still indexing, or the search failed). */
async function past(m: Message): Promise<{ total: number; own: number } | undefined> {
  try {
    const r = await discord<{
      code?: number;
      doing_deep_historical_index?: boolean;
      total_results?: number;
      messages?: SearchHit[][];
    }>(
      `/guilds/${m.guild_id}/messages/search?author_id=${m.author.id}&max_id=${m.id}&has=-snapshot`,
    );
    if (r.code || r.doing_deep_historical_index || r.total_results === undefined)
      return undefined;
    const page = (r.messages ?? []).flat();
    // the "joined the server" notice (type 7) counts as the member's message
    const total = r.total_results - page.filter((x) => x.type === 7).length;
    if (r.total_results > page.length) return { total, own: total };
    const same = collapse(textOf(m));
    return { total, own: page.filter((x) => ownWords(x) && collapse(x.content!) !== same).length };
  } catch {
    return undefined;
  }
}

const described = (p: { total: number; own: number }) =>
  p.own === p.total ? `${p.total} earlier messages` : `${p.total} earlier messages, ${p.own} in their own words`;

/** Whether the author may be kicked, and why: no roles, and either new here or without a real
 *  history (STANDING_MESSAGES messages in their own words). */
async function standing(m: Message, roles: string[], sent: number): Promise<{ keep: boolean; why: string }> {
  if (roles.length) return { keep: true, why: `has roles (${roles.join(", ")})` };
  if (!m.member) return { keep: true, why: "not a member" };
  const joined = `joined ${age(sent - Date.parse(m.member.joined_at) / 1000)} ago`;
  if ((sent - Date.parse(m.member.joined_at) / 1000) / 86400 <= MAX_JOINED_DAYS) return { keep: false, why: joined };
  // an unknown history counts as a history: never kick on a search that came back unsure
  const p = await past(m);
  if (!p) return { keep: true, why: `${joined}, couldn't check earlier messages` };
  return { keep: p.own >= STANDING_MESSAGES, why: `${joined}, ${described(p)}` };
}

/** Why self-promotion from the author shouldn't be deleted (roles, or a real history here), or
 *  undefined if it may be. Unlike the kick, a few earlier messages don't count: those are often
 *  the same pitch, reported and left up. */
async function regular(m: Message, roles: string[]) {
  if (roles.length) return `has roles (${roles.join(", ")})`;
  const p = await past(m);
  if (!p) return "couldn't check earlier messages";
  if (p.own >= REGULAR_MESSAGES) return described(p);
}

/** Why the bot won't remove or delete this author's message right now, or undefined if it may.
 *  Someone already acted on this hour is never paused: the rest of their burst goes too. */
function paused(what: "remove" | "delete", author: string) {
  const done = actions[what];
  while (done.length && done[0].t < Date.now() - 3600_000) done.shift();
  if (done.some((d) => d.author === author)) return;
  if (new Set(done.map((d) => d.author)).size >= ACTIONS_PER_HOUR)
    return `already ${what}d messages from ${ACTIONS_PER_HOUR} people this hour`;
}

/** how much of the replied-to message jev reads */
const REPLY_CHARS = 300;

/** Who a reply is to, marked [staff] if they are; a reply's referenced message carries no member. */
async function replyTarget(m: Message, bot: Bot) {
  const ref = m.referenced_message;
  if (!ref) return;
  if (!checkedRefs.has(ref.author.id)) {
    checkedRefs.add(ref.author.id);
    const member = await discord<{ roles: string[] }>(`/guilds/${m.guild_id}/members/${ref.author.id}`).catch(() => undefined);
    if (member && isStaff(member.roles.map((r) => bot.guilds.get(m.guild_id!)?.roles.get(r) ?? r), ref.author.id)) staffIds.add(ref.author.id);
  }
  return `${ref.author.global_name ?? ref.author.username}${staffIds.has(ref.author.id) ? " [staff]" : ""}`;
}

/** The strongest of the scams the moderation tier underrates: "wallet_check 0.97" */
const sign = (v: Verdict) => topSign(v).map((x) => (typeof x === "number" ? x.toFixed(2) : x)).join(" ");

/** Delete the message and its copies elsewhere from the last day. For "remove", then kick unless
 *  the author has standing and this isn't a burst; for "delete", the caller has already checked
 *  regular(). Returns what was done. */
async function act(
  m: Message,
  v: Verdict,
  what: "remove" | "delete",
  roles: string[],
  sent: number,
  links: string[],
) {
  actions[what].push({ t: Date.now(), author: m.author.id });
  const reason = encodeURIComponent(
    what === "remove"
      ? `scam bot: ${v.kind} ${Math.max(v.remove, topSign(v)[1]).toFixed(2)}`
      : `scam bot: self-promotion ${v.spam.toFixed(2)}`,
  );
  const headers = { "X-Audit-Log-Reason": reason };
  const others = await search<Message>(m.guild_id!, {
    author_id: m.author.id,
    min_id: String(BigInt(Date.now() - 86400_000 - 1420070400000) << 22n),
  }).catch(() => []);
  const same = collapse(textOf(m));
  const copies = same
    ? others.filter((o) => o.id !== m.id && collapse(textOf(o)) === same)
    : [];
  const deleted = await Promise.allSettled(
    [m, ...copies].map((x) =>
      discord(`/channels/${x.channel_id}/messages/${x.id}`, {
        method: "DELETE",
        headers,
      }),
    ),
  );
  const n = deleted.filter((d) => d.status === "fulfilled").length;
  const done = `deleted${n > 1 ? ` ${n} copies` : ""}`;
  if (what === "delete") return done;
  // the rest of a burst from someone already kicked (a rejoin since is a new membership, kicked again)
  const gone = kicked.get(m.author.id);
  if (gone && m.member && Date.parse(m.member.joined_at) < gone) return `${done}, already kicked`;
  const { keep, why } = await standing(m, roles, sent);
  const channels = spread(m);
  const burst = keep && !roles.length && m.member && channels >= BURST_CHANNELS;
  if (keep && !burst) return `${done}, not kicked: ${why}`;
  const how = await kickScammer(m.guild_id!, m.author.id, headers).catch((e) => {
    throw new Error(`${done}, kick failed: ${String(e.message ?? e).slice(0, 100)}`);
  });
  // after the kick, so only a link from someone with no standing here is ever remembered
  if (!burst) void learnLinks(m.guild_id!, m.author.id, [textOf(m), ...links].join("\n")).catch(() => {});
  return burst
    ? `${done}, ${how}: sent to ${channels} channels within ${BURST_MS / 60_000}m (${why})`
    : `${done}, ${how} (${why})`;
}


/** What the message says: its own text, or what it forwards. */
const textOf = (m: Message) =>
  [m.content, m.message_snapshots?.[0]?.message.content].filter((t) => t?.trim()).join("\n");

/** timeouts for a 2nd, 3rd+ attack on members within a day; the 1st is only deleted */
const COOLDOWNS = [0, 10 * 60, 60 * 60];
const INSULTS_PER_HOUR = 10;
const who = (m: Message) => m.author.global_name ?? m.author.username;
/** member attacks per author in the last day, for the cooldown ladder */
const strikes = new Map<string, number[]>();
const insultActions: number[] = [];
const insults = { day: "", removed: 0 };

async function dm(userId: string, content: string) {
  try {
    const ch = await discord<{ id: string }>(`/users/@me/channels`, { method: "POST", body: JSON.stringify({ recipient_id: userId }) });
    await discord(`/channels/${ch.id}/messages`, { method: "POST", body: JSON.stringify({ content, flags: SUPPRESS_EMBEDS, allowed_mentions: { parse: [] } }) });
    return true;
  } catch {
    return false;
  }
}

/** Act on jev's verdict (the guard asks it once per message, along with everything else). Returns
 *  whether the message is gone. */
async function handleAbuse(m: Message, v: AbuseVerdict, roles: string[], channel: string, shown: string, sent: number, injection: number) {
  const staff = isStaff(roles, m.author.id);
  const ref = m.referenced_message;
  const text = ref ? `(replying to ${who(ref)}${staffIds.has(ref.author.id) ? " [staff]" : ""}) ${shown}` : shown;
  if (v.act >= 0.5) console.log(`[abuse] act ${v.act.toFixed(2)} attack ${v.attack.toFixed(2)} → ${v.target} ${channel} @${m.author.username} ${m.id}`);
  const what = decideAbuse(v);
  if (what === "ok") return false;

  const left = flagged.length ? "👀 left for the agent" : "👀 reported only";
  let did = left;
  if (what === "act" && staff) did = `${left} (staff)`;
  else if (what === "act") {
    while (insultActions.length && insultActions[0] < Date.now() - 3600_000) insultActions.shift();
    if (insultActions.length >= INSULTS_PER_HOUR) did = `${left} (already acted ${INSULTS_PER_HOUR} times this hour)`;
    else did = await removeInsult(m, v, channel);
  }
  const gone = did.startsWith("🗑️");
  const scores = `act ${v.act.toFixed(2)} · attack ${v.attack.toFixed(2)} · aimed at ${v.target}`;
  let report: string | undefined;
  if (OUTPUT_CHANNEL) {
    const link = `https://discord.com/channels/${m.guild_id}/${m.channel_id}/${m.id}`;
    const at = ping();
    report = (
      await discord<{ id: string }>(`/channels/${OUTPUT_CHANNEL}/messages`, {
        method: "POST",
        body: JSON.stringify({
          content: [
            `**${did}** · personal attack · ${scores}`,
            `<@${m.author.id}> (\`${m.author.username}\`${roles.length ? `, ${roles.join(", ")}` : ""}) in <#${m.channel_id}>${gone ? "" : ` · ${link}`}`,
            "```text",
            text.replace(/```/g, "`​``").slice(0, 1500),
            "```",
            at ? `<@${at}>` : "",
          ].join("\n"),
          flags: SUPPRESS_EMBEDS,
          allowed_mentions: { parse: [], users: at ? [at] : [] },
        }),
      })
    )?.id;
  }
  tellAgent({
    report,
    settled: gone,
    did,
    what: "attack",
    scores,
    message: { id: m.id, channel: m.channel_id, channelName: channel, text: injection >= INJECTION ? undefined : shown, links: [], replyingTo: ref ? who(ref) : undefined },
    author: authorOf(m, roles, sent),
    odd: [],
  });
  return gone;
}

function authorOf(m: Message, roles: string[], sent: number): Flag["author"] {
  return {
    id: m.author.id,
    username: m.author.username,
    name: who(m),
    roles,
    accountAge: age(sent - snowflakeTime(m.author.id)),
    ...(m.member && { joined: `${age(sent - Date.parse(m.member.joined_at) / 1000)} ago` }),
  };
}

async function removeInsult(m: Message, v: AbuseVerdict, channel: string) {
  insultActions.push(Date.now());
  const reason = { "X-Audit-Log-Reason": encodeURIComponent(`abuse bot: personal attack on ${v.target} ${v.act.toFixed(2)}`) };
  try {
    await discord(`/channels/${m.channel_id}/messages/${m.id}`, { method: "DELETE", headers: reason });
  } catch (e) {
    return `🚫 delete failed: ${String((e as Error).message).slice(0, 100)}`;
  }
  const today = new Date().toISOString().slice(0, 10);
  if (insults.day !== today) Object.assign(insults, { day: today, removed: 0 });
  insults.removed++;

  // attacks on staff never bring a timeout; repeated attacks on members bring a short one
  let seconds = 0;
  if (v.target !== "staff") {
    const mine = (strikes.get(m.author.id) ?? []).filter((t) => t > Date.now() - 86400_000);
    mine.push(Date.now());
    strikes.set(m.author.id, mine);
    seconds = COOLDOWNS[Math.min(mine.length, COOLDOWNS.length) - 1];
  }
  let timedOut = "";
  if (seconds) {
    try {
      await discord(`/guilds/${m.guild_id}/members/${m.author.id}`, {
        method: "PATCH",
        headers: reason,
        body: JSON.stringify({ communication_disabled_until: new Date(Date.now() + seconds * 1000).toISOString() }),
      });
      timedOut = `${seconds / 60} minutes`;
    } catch (e) {
      timedOut = "";
      console.error(`[abuse] timeout failed: ${(e as Error).message}`);
    }
  }

  const quoted = m.content.replace(/```/g, "`​``").slice(0, 1500);
  const sent = await dm(
    m.author.id,
    [
      `Hi ${who(m)}, I removed your message in ${channel}:`,
      "```text",
      quoted,
      "```",
      v.target === "staff"
        ? `Being angry at ${config().moderation?.org ?? "us"} and saying so is fine here, and so is telling staff they got something wrong. Insults are the part I take down, since everyone in the channel has to read them.`
        : "Disagreeing and arguing are fine here. Insulting the person you're talking to isn't, whoever started it.",
      timedOut
        ? `Since it's happened before today, you're muted for ${timedOut} to cool off. After that you can talk normally again.`
        : "Nothing else happens. You can keep talking as usual.",
      config().moderation?.dmFooter ?? "This is an automated message, and a person sees every removal.",
    ].join("\n"),
  );
  return `🗑️ deleted${timedOut ? `, timed out ${timedOut}` : ""}${sent ? ", DMed why" : ", couldn't DM"}`;
}


async function check(m: Message, bot: Bot, why: Why) {
  const review: Review = {};
  try {
    await judge(m, bot, why, review);
  } finally {
    if (m.guild_id && m.author) for (const fn of listeners) fn(m, review, bot, why);
  }
}

async function judge(m: Message, bot: Bot, why: Why, review: Review) {
  const edited = why !== "new";
  const forwarded = m.message_snapshots?.[0]?.message;
  const text = textOf(m);
  // registered before anything is awaited, so a preview that comes in meanwhile isn't missed
  const preview =
    !m.embeds?.length && !((m.flags ?? 0) & SUPPRESS_EMBEDS) && unfurls(text)
      ? unfurl(m.id)
      : undefined;
  if (
    !m.guild_id ||
    m.channel_id === OUTPUT_CHANNEL ||
    !m.author ||
    !(text.trim() || m.embeds?.length || forwarded?.embeds?.length)
  )
    return;
  const open = isPublic(bot, m.guild_id, m.channel_id);
  // private channels only matter to an agent that reads them; without one, nothing's asked about them
  if (!open && !readsPrivate) return;
  const roles = (m.member?.roles ?? []).map(
    (r) => bot.guilds.get(m.guild_id!)?.roles.get(r) ?? r,
  );
  const staff = isStaff(roles, m.author.id);
  // noted before anything is awaited, so a burst's copies see each other while jev reads them
  if (why === "new" && open && !staff && !m.author.bot && !m.webhook_id) posted(m);
  if (staff) {
    staffIds.add(m.author.id);
    staffNames.set(m.author.id, { display: m.author.global_name ?? m.author.username, username: m.author.username });
  }
  const display = m.member?.nick ?? m.author.global_name ?? m.author.username;
  const shownAs = [m.member?.nick, m.author.global_name ?? m.author.username].filter((n): n is string => !!n);
  const copied = staff ? undefined : [...staffNames.entries()].find(([id, n]) => id !== m.author.id && shownAs.some((s) => sameName(n.display, s)));
  const buffer = await history(m);
  const before = buffer.slice(-RECENT);
  if (!edited) (buffer.push(line(m)), buffer.splice(0, buffer.length - RECENT));

  // moderation only applies in public channels; in private ones jev is only asked about injection,
  // and neither applies to the bot itself or to staff somewhere private
  if (m.author.id === bot.user.id || (staff && !open)) return;
  const moderated = open && !m.author.bot && !m.webhook_id;
  // nobody needs the injection answer when the agent isn't running
  if (!moderated && !listeners.length) return;
  if (moderated && !staff && (checked.get(m.id)?.rank ?? 0) >= RANK.delete) return;
  remember(m);

  let embeds = [...(m.embeds ?? []), ...(forwarded?.embeds ?? [])];
  // someone without a role is judged at once, since a scam's link would otherwise stay up for as long as
  // Discord takes to preview it; when the preview comes, MESSAGE_UPDATE has it judged again
  if (preview && moderated && !roles.length) unfurling.get(m.id)?.([]);
  else if (preview && !embeds.length) {
    embeds = await preview;
    if (embeds.length) remember({ ...m, embeds });
  }
  const links = await previews(text, embeds, m.guild_id);
  const odd = moderated && !staff ? oddities(m, text, links, roles) : [];
  const points = odd.reduce((n, o) => n + o.points, 0);
  const replyingTo = moderated ? await replyTarget(m, bot) : undefined;
  // what the reply answers: a joke asking for money "on me" reads very differently next to the offer
  const replyingToText = replyingTo && m.referenced_message ? textOf(m.referenced_message).replace(/\s+/g, " ").trim().slice(0, REPLY_CHARS) || undefined : undefined;

  const sent =
    why === "edited" && m.edited_timestamp
      ? Date.parse(m.edited_timestamp) / 1000
      : snowflakeTime(m.id);
  const ctx: Context = {
    channel: channelLabel(bot, m.guild_id, m.channel_id),
    recent: before,
    replyingTo,
    replyingToText,
    author: {
      name: display,
      username: m.author.username,
      ...(copied && { imitates: `${copied[1].display} (username ${copied[1].username})` }),
      roles,
      accountAgeDays: (sent - snowflakeTime(m.author.id)) / 86400,
      ...(m.member && {
        joinedDaysAgo:
          Math.max(0, sent - Date.parse(m.member.joined_at) / 1000) / 86400,
      }),
    },
    // jev reads what the link is; who posted it barely moves it, so that only counts in decideScam()
    previews: [...links, ...told(odd)],
  };
  if (moderated && !staff) (count("read"), why === "new" && void comeback(m));
  let guarded: Guarded;
  try {
    guarded = await classify(forwarded && !m.content?.trim() ? `(forwarded) ${text}` : text, ctx);
    const was = failing();
    misses = 0;
    if (was) bot.refreshStatus();
  } catch (e) {
    review.failed = true;
    if (++misses === FAILING_AFTER) bot.refreshStatus();
    throw e;
  }
  review.injection = guarded.injection;
  if (guarded.injection >= 0.5)
    console.log(`[guard] injection ${guarded.injection.toFixed(2)} ${ctx.channel} @${m.author.username} ${m.id}`);

  // personal attacks count on new messages only, and staff are only ever reported
  if (moderated && why === "new") {
    const removed = await handleAbuse(m, guarded.abuse, roles, ctx.channel, text, sent, guarded.injection).catch((e) => void console.error(`[abuse] ${e?.stack ?? e}`));
    if (removed) review.removed = "a personal attack";
  }
  if (!moderated || staff) return;

  const v: Verdict = guarded.scam;
  if (v.scam >= 0.5 || v.spam >= 0.5)
    console.log(
      `[scam] ${v.kind} ${v.scam.toFixed(2)} remove ${v.remove.toFixed(2)} ${sign(v)} spam ${v.spam.toFixed(2)} veto ${v.veto.toFixed(2)} ${odd.length ? `odd ${points} (${odd.map((o) => o.why).join("; ")}) ` : ""}${ctx.channel} @${m.author.username} ${m.id}`,
    );
  const what = decideScam(v, points);
  // a later check (an edit, a late link preview) acts only if it goes further than the last one
  if (RANK[what] <= (checked.get(m.id)?.rank ?? 0)) return;
  remember(m, RANK[what]);

  let outcome = "";
  if (what === "remove" || what === "delete") {
    const stop =
      paused(what, m.author.id) ?? (what === "delete" ? await regular(m, roles) : undefined);
    outcome = stop
      ? `not ${what}d: ${stop}`
      : await act(m, v, what, roles, sent, links.filter((l) => !l.endsWith("invite to this server"))).catch((e) =>
          String(e.message ?? e).startsWith("deleted")
            ? e.message
            : `${what === "remove" ? "removal" : "deletion"} failed: ${String(e.message ?? e).slice(0, 120)}`,
        );
  }
  if (outcome.startsWith("deleted")) review.removed = v.kind;
  count(outcome.startsWith("deleted") ? "removed" : "reported");
  bot.refreshStatus();
  if (!OUTPUT_CHANNEL)
    return console.error(
      "[scam] DISCORD_OUTPUT_CHANNEL not set; not reporting",
    );

  const link = `https://discord.com/channels/${m.guild_id}/${m.channel_id}/${m.id}`;
  const who = [
    `account ${age(sent - snowflakeTime(m.author.id))} old`,
    m.member &&
      `joined ${age(sent - Date.parse(m.member.joined_at) / 1000)} ago`,
  ];
  // a ``` inside the message would end the code block early; break it with a zero-width space
  const fence = (t: string) => t.replace(/```/g, "`​``");
  const shown = fence(links.join("\n")).slice(0, PREVIEW_CHARS);
  const quoted = fence(text).slice(0, 1500 - shown.length);
  // what was done comes first, so a report is never mistaken for a deletion or the other way round
  const left = flagged.length ? "left for the agent" : "reported only";
  const did = outcome.startsWith("deleted")
    ? `🗑️ ${outcome}`
    : outcome
      ? `🚫 ${outcome.replace(/^not (removed|deleted)/, "not deleted")}, ${left}`
      : `👀 ${left}, not deleted`;
  const scores = `${v.kind} · scam ${v.scam.toFixed(2)} · remove ${v.remove.toFixed(2)} · ${sign(v)} · spam ${v.spam.toFixed(2)} · veto ${v.veto.toFixed(2)}`;
  const at = ping();
  const content = [
    `**${did}** · ${scores}${why === "edited" ? " · edited in" : why === "unfurled" ? " · on its late link preview" : ""}${forwarded && !m.content?.trim() ? " · forwarded" : ""}`,
    `<@${m.author.id}> (\`${m.author.username}\`, ${who.filter(Boolean).join(", ")}) in <#${m.channel_id}>${outcome.startsWith("deleted") ? "" : ` · ${link}`}`,
    "```text",
    quoted,
    "```",
    ...(shown ? ["its links:", "```text", shown, "```"] : []),
    ...(odd.length ? [`-# odd: ${fence(odd.map((o) => o.why).join("; ")).slice(0, 300)}`] : []),
    at ? `<@${at}>` : "",
  ].join("\n");
  const report = await discord<{ id: string }>(`/channels/${OUTPUT_CHANNEL}/messages`, {
    method: "POST",
    body: JSON.stringify({
      content,
      flags: SUPPRESS_EMBEDS,
      allowed_mentions: { parse: [], users: at ? [at] : [] },
    }),
  });
  tellAgent({
    report: report?.id,
    settled: outcome.startsWith("deleted"),
    did,
    what: "scam",
    scores,
    message: {
      id: m.id,
      channel: m.channel_id,
      channelName: ctx.channel,
      text: guarded.injection >= INJECTION ? undefined : text,
      links,
      replyingTo,
    },
    author: authorOf(m, roles, sent),
    odd: odd.map((o) => o.why),
  });
}

// Accounts that join wearing support's name ("AskAcme", "Ticket Support 🎫") are there to DM members
// who ask for help in public, and they never need to post here to do it, so the join notice is the
// one chance to catch them. Read without jev: a display name copying a staff member's, carrying the
// org's name, or naming itself support, a ticket desk or a moderator, from a member with no roles,
// is kicked (they can rejoin under an honest name). Usernames count only for the org's name, since
// people pick usernames like "supportat<project>" for their own company. Needs no members intent:
// the notice arrives as a message.
const IMPOSTOR_WORDS = /support|ticket|helpdesk|moderator|admin|staff|customerservice|customercare/;
function impostor(m: Message): string | undefined {
  const display = m.author.global_name ?? m.author.username;
  const shown = collapse(display).toLowerCase();
  const user = collapse(m.author.username).toLowerCase();
  const org = config().moderation?.org?.toLowerCase().replace(/\s+/g, "");
  const copied = [...staffNames.values()].find((n) => sameName(n.display, display));
  if (copied) return `display name "${display}" copies staff's "${copied.display}"`;
  if (org && (shown.includes(org) || user.includes(org))) return `name "${display}" (${m.author.username}) carries "${config().moderation!.org}"`;
  // supp0rt, t1cket: digits and symbols standing in for letters
  const word = shown.replace(/[0@]/g, "o").replace(/[1!|]/g, "i").replace(/3/g, "e").replace(/4/g, "a").replace(/[5$]/g, "s").replace(/7/g, "t").match(IMPOSTOR_WORDS)?.[0];
  if (word) return `display name "${display}" poses as ${word}`;
  // "owner" alone is how plenty of people introduce themselves; spelled in lookalike letters it's a disguise
  if (delookalike(display) !== display && claimsRole(display)) return `display name "${display}" hides "${delookalike(display)}" in lookalike letters`;
}

async function screenJoin(m: Message, bot: Bot, again = false) {
  if (!m.guild_id || !m.author || m.author.bot) return;
  await comeback(m);
  const why = impostor(m);
  if (!why) return;
  const roles = m.member?.roles ?? [];
  const now = Date.now();
  const recent = actions.remove.filter((a) => a.t > now - 3600_000);
  let did: string;
  if (roles.length || isStaff(roles.map((r) => bot.guilds.get(m.guild_id!)?.roles.get(r) ?? r), m.author.id)) did = "not kicked: has a role";
  else if (recent.length >= ACTIONS_PER_HOUR) did = `not kicked: ${ACTIONS_PER_HOUR} removals already this hour`;
  else {
    // encoded: a header can't carry the lookalike letters a name may be written in. No mute: this is on a
    // name alone, and someone wrongly caught should be able to rejoin under another
    const headers = { "X-Audit-Log-Reason": encodeURIComponent(`impersonation on join: ${why}`).slice(0, 500).replace(/%.?$/, "") };
    did = await kickScammer(m.guild_id, m.author.id, headers, 0).then(
      () => (actions.remove.push({ t: now, author: m.author.id }), "kicked"),
      (e) => `kick failed: ${String(e?.message ?? e).slice(0, 100)}`,
    );
  }
  // looked at every few minutes, so only a kick is news
  if (again && did !== "kicked") return;
  console.log(`[guard] ${again ? "back" : "join"} ${m.author.username} ${m.author.id}: ${why}: ${did}`);
  if (!OUTPUT_CHANNEL) return;
  const at = did === "kicked" ? undefined : OUTPUT_USER;
  await discord(`/channels/${OUTPUT_CHANNEL}/messages`, {
    method: "POST",
    body: JSON.stringify({
      content: `**${did === "kicked" ? (again ? "🚪 kicked again, they'd rejoined" : "🚪 kicked on join") : `🚫 ${did}`}** · impersonation: ${why}\n<@${m.author.id}> (\`${m.author.username}\`, account ${age(now / 1000 - snowflakeTime(m.author.id))} old)${at ? `\n<@${at}>` : ""}`,
      flags: SUPPRESS_EMBEDS,
      allowed_mentions: { parse: [], users: at ? [at] : [] },
    }),
  });
}

/** Looks for people kicked before who are back. Discord doesn't always post a second "joined" notice for
 *  someone who rejoins soon after a kick, so without this an impostor only has to join twice. */
export async function lookAgain(bot: Bot, everyone = true, now = Date.now()) {
  for (const [id, p] of Object.entries(remembered().people)) {
    if (!remembered().person(id, now) || (!everyone && p.at < now - DAY)) continue;
    for (const guild_id of bot.guilds.keys()) {
      // a 404 is someone who stayed away; any other failure waits for the next look
      const member = await discord<NonNullable<Message["member"]> & { user: Message["author"] }>(`/guilds/${guild_id}/members/${id}`).catch(() => undefined);
      if (!member?.user || member.roles.length) continue;
      const m = { guild_id, author: member.user, member } as Message;
      if (impostor(m) || !(Date.parse(member.communication_disabled_until ?? "") > now)) await screenJoin(m, bot, true);
    }
  }
}
const LOOK_AGAIN_MS = 2 * 60_000;
let looking: ReturnType<typeof setInterval> | undefined;

export const moderation: Feature = {
  name: "moderation",
  intents: Intents.GUILDS | Intents.GUILD_MESSAGES | Intents.MESSAGE_CONTENT,
  on: {
    // anyone kicked in the last day every two minutes, everyone remembered every hour
    READY: (_d, bot) => {
      let n = 0;
      looking ??= setInterval(() => void lookAgain(bot, n++ % 30 === 0).catch((e) => console.error(`[guard] looking again failed: ${e.message}`)), LOOK_AGAIN_MS);
      looking.unref();
    },
    MESSAGE_CREATE: (m: Message, bot) => (m.type === 7 ? screenJoin(m, bot) : check(m, bot, "new")),
    // link previews arrive as updates too; only real edits carry a new edited_timestamp
    MESSAGE_UPDATE: (m: Message, bot) => {
      if (m.embeds?.length && unfurling.has(m.id))
        return unfurling.get(m.id)!(m.embeds);
      const last = checked.get(m.id);
      const full = { ...last?.m, ...m } as Message;
      if (m.edited_timestamp && m.edited_timestamp !== last?.edited)
        return check(full, bot, "edited");
      if (last && (m.embeds?.length ?? 0) > last.embeds)
        return check(full, bot, "unfurled");
    },
  },
  // not in the status: a scammer reading "can't reach jev" knows when to post
  alarm: () => (failing() ? "the scam check can't reach jev, so new messages aren't being screened for scams" : undefined),
};
