// The last check on what the agent says, since one thread has read everything. The prompt asks it to
// keep scopes apart, and it mostly will, but it's a model reading untrusted text all day, so anything
// going to a public or shared channel also has to pass this:
//
//   1. secrets    redac---n finds a secret in the text, or a value the operator listed (known.ts)
//   2. internals  names only the team should see (the instance's list: tables, secret paths, repo paths)
//   3. foreign    an identifier or a 12-word run of text the bot has only seen in places this audience
//                 can't read (below; what tools returned counts, except in shared channels, where
//                 telling a customer their own transaction hash is the point)
//   4. jev        does it disclose someone else's business, or commit the team to something?
//
// A refusal goes back to the agent with the reason, so it can rephrase. 2 and 4 are judgements and often wrong, so they
// hold a message once (`holds`): the same text sent again goes out. jev failing isn't a refusal: 1 to 3 still ran,
// and people shouldn't be left waiting for it. The operator hears of it once per outage.

import { createHash } from "node:crypto";
import { Redactor } from "redac---n";
import { decisions, MODEL } from "../jev.ts";
import { config } from "./config.ts";
import { withKnown } from "./known.ts";
import { canFlow, INTERNAL, PUBLIC, type Scope } from "./scopes.ts";

/** Paths and commands that touch secrets: .env files, the operator's redact.txt (known.ts), credentials, ~/.ssh and ~/.aws, and what the
 *  instance adds. */
const SECRETS = /(?:^|[\/\s"'=])\.env(?:\.[\w-]*)?(?=$|[\s"'\/;|&)*?[{])|(?:^|[\/\s"'=<])redact\.txt\b|\.credentials\.json|\/\.ssh\/|\/\.aws\//;
export const isSecretFile = (pathOrCommand: string) => SECRETS.test(pathOrCommand) || !!config().secretFiles?.test(pathOrCommand);

const SHINGLE = 12; // shorter runs are mostly everyday phrasing
const MAX_TOKENS = 400_000;

/** With the values the operator listed to hide, one list for every bot (known.ts). */
const redactor = withKnown(new Redactor(), new URL("../../redact.txt", import.meta.url).pathname);

// `logo@2x.png` and `user@1000.service` are files, not addresses. No .md or .py here: those are countries' domains too
const FILE_NAME = /\.(?:zip|tar|t?gz|png|jpe?g|webp|gif|svg|mp4|json|m?js|tsx?|csv|txt|service)$/i;
/** Whether something IDENTIFIER matched says enough to count. An amount under 5 digits is in every other message. */
const telling = (m: string) => (m.startsWith("$") ? m.replace(/\D/g, "").length >= 5 : !(m.includes("@") && FILE_NAME.test(m)));
const IDENTIFIER = [
  /\b0x[0-9a-f]{8,}\b/gi, // wallets, transaction hashes
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, // uuids
  /\b(?:req|pb|offer|usr|key|acct|sk|si)[_-][a-z0-9_-]{6,}\b/gi,
  /\b[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}\b/gi,
  /\b(?:ticket-|#)\d{4}\b/gi,
  /\b[A-Z]{2,4}-\d{2,5}\b/g, // issue keys
  /\$\d[\d,.]*\b/g, // amounts
];

const MASS_MENTION = /@(?:everyone|here)\b/;

const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}'’-]+/gu) ?? [];
/** What's in `text`, by a key that can't be read back. Only these hashes are kept, in memory and on disk, never the
 *  text. `i:` marks an identifier, `s:` a run of words. */
const key = (kind: "i" | "s", t: string) => `${kind}:${createHash("sha256").update(t).digest("base64url").slice(0, 22)}`;
function tokens(text: string) {
  const out = new Map<string, string>();
  for (const re of IDENTIFIER) for (const m of (text.match(re) ?? []).filter(telling)) out.set(key("i", m.toLowerCase()), m);
  const w = words(text);
  for (let i = 0; i + SHINGLE <= w.length; i++) {
    const run = w.slice(i, i + SHINGLE).join(" ");
    out.set(key("s", run), run);
  }
  return out;
}

const seen = new Map<string, Set<string>>();
const scopes = new Map<string, Scope>([[PUBLIC.key, PUBLIC], [INTERNAL.key, INTERNAL]]);

/** Remember what's been said where. Tool output counts as INTERNAL. */
export function observe(text: string, scope: Scope) {
  if (!text) return;
  scopes.set(scope.key, scope);
  for (const t of tokens(text).keys()) {
    const where = seen.get(t);
    if (where) where.add(scope.key);
    else seen.set(t, new Set([scope.key]));
  }
  // oldest first, since a Map keeps insertion order
  for (const k of seen.keys()) {
    if (seen.size <= MAX_TOKENS) break;
    seen.delete(k);
  }
}

// only identifiers outlive a restart; runs of words are too many to be worth keeping
export const saveCorpus = () => ({ seen: [...seen].filter(([t]) => t.startsWith("i:")).map(([t, w]) => [t, [...w]]), scopes: [...scopes.values()] });
export function loadCorpus(saved?: { seen: [string, string[]][]; scopes: Scope[] }) {
  for (const s of saved?.scopes ?? []) scopes.set(s.key, s);
  for (const [t, w] of saved?.seen ?? []) if (t.startsWith("i:")) seen.set(t, new Set(w));
}

/** Runs of words the bot wrote itself. Its own phrasing isn't a secret, so it may use it again
 *  anywhere. Identifiers it wrote still count. */
const mine = new Set<string>();
export function observeOwn(text: string, scope: Scope) {
  observe(text, scope);
  if (mine.size > MAX_TOKENS) mine.clear();
  for (const t of tokens(text).keys()) if (t.startsWith("s:")) mine.add(t);
}
/** Words seen in this many separate places are boilerplate. */
const COMMON = 3;

/** What's in `text` that this audience couldn't have read. */
function foreign(text: string, to: Scope) {
  const out: string[] = [];
  for (const [t, shown] of tokens(text)) {
    const where = seen.get(t);
    if (!where) continue;
    if (t.startsWith("s:") && (mine.has(t) || where.size >= COMMON)) continue;
    const allowed = [...where].some((k) => {
      const from = scopes.get(k);
      if (!from) return false;
      if (canFlow(from, to)) return true;
      // a customer may be told what we found out for them; the public may not
      return from === INTERNAL && to.kind === "shared";
    });
    if (!allowed) out.push(shown);
  }
  return out;
}

/** What counts as a leak, unless the instance words its own (config.ts `leak`). */
const LEAK_MEANS =
  "It reveals someone else's identity, account or problem, private staff discussion or staff disagreement, internal systems, infrastructure, source code, unreleased plans, partners or deals, or anything the audience's own recent messages don't explain why they'd be told.";

const ask = (audience: string, recent: string[], draft: string) =>
  decisions(MODEL, {
    questions: {
      leak: {
        type: "noul",
        instructions: `${config().who ?? "A Discord bot"} is about to post the draft to this audience. Would it disclose something that audience shouldn't learn?`,
        criteria: {
          true: config().leak ?? LEAK_MEANS,
          false: "It is general product help, public information, a question, an acknowledgement, or facts about the reader's own account in their own private ticket.",
        },
      },
      commits: {
        type: "noul",
        instructions: "Does the draft commit the team to something a person should decide?",
        criteria: {
          true: "It promises a refund, credit, compensation, date or feature, makes a pricing, policy, partnership or business decision, tells someone what money that's still moving will do, or speaks about a security incident, leaked key, fraud or risk decision.",
          false: "It explains how something works, reports a verified fact, asks a question, or says what the agent itself will do next.",
        },
      },
    },
    state: { audience, recent_messages_visible_to_audience: recent.join("\n") || "(none)", draft },
  }).then((a: any) => ({ leak: a.leak.noul as number, commits: a.commits.noul as number }));

const JEV_CHARS = 20_000; // the rest of a long file still gets the checks above
export const LEAK = 0.8;
export const COMMITS = 0.8;

/** `once`: a judgement, so the same text sent again goes out. `down`: jev just stopped answering, and why (only on the
 *  first message of an outage). */
export type Verdict = { ok: true; down?: string } | { ok: false; why: string; once?: boolean };

const HOLD_MS = 3600_000;
const held = new Map<string, number>();
/** For a rule that's a judgement: whether to hold this text. It does so once per rule; the same text for the same place
 *  within the hour is the agent insisting, and that's logged. */
export function holds(rule: string, place: string, text: string, now = Date.now()) {
  for (const [k, at] of held) if (now - at > HOLD_MS) held.delete(k);
  const k = key("s", `${rule}\n${place}\n${text.trim()}`);
  if (held.has(k)) {
    console.log(`[egress] let through on a second try in ${place}, past "${rule}": ${text.slice(0, 300)}`);
    return false;
  }
  held.set(k, now);
  return true;
}
/** What to add to a refusal by a rule like that. */
export const INSIST = "If this is wrong or it can't wait, send exactly the same message again and it goes out; that gets logged";
let jevDown = false;

// Raw times: `18:27Z` means nothing to most readers, and <t:…> shows each one their own timezone. Only
// forms that can't be anything else, so a bare `18:27` (or a ratio, or a version) goes through. Every scope.
const DATE = String.raw`(?:(?<y>\d{4})-)?(?<mo>0[1-9]|1[0-2])-(?<d>0[1-9]|[12]\d|3[01])`;
const H12 = String.raw`(?<h>1[0-2]|0?[1-9])(?::(?<m>[0-5]\d))? ?(?<ap>[ap])m`;
const H24 = String.raw`(?<H>[01]?\d|2[0-3]):(?<M>[0-5]\d)(?::(?<S>[0-5]\d)(?:\.\d+)?)?`;
// an offset only counts straight after a date: `18:27-18:40 UTC` is a range
const ZONE = String.raw`(?<zone>Z(?!\w)| ?UTC(?![\w+-])|(?<=\d-\d\d[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?)[+-]\d\d:\d\d(?![\w:]))`;
const RAW_TIME = new RegExp(String.raw`(?:(?<![\w:.-])${DATE}(?<sep>[T ])|(?<![\w:.]))(?:${H12}|${H24})${ZONE}?`, "gi");
// code, quotes, timestamps already, and links: a timestamp wouldn't render there, or would break it
const NOT_PROSE = [/(`+)[\s\S]*?\1/g, /^[ \t]*>>>[\s\S]*/m, /^[ \t]*>.*$/gm, /<t:-?\d+(?::[a-z])?>/gi, /https?:\/\/\S+/gi];
const DAY_MS = 86_400_000;

/** The markup for one match, or undefined if it isn't a real date (02-30). */
function stamp(g: Record<string, string>, now: number) {
  const hour = g.ap ? (+g.h % 12) + (/p/i.test(g.ap) ? 12 : 0) : +g.H;
  const [min, sec] = [+(g.M ?? g.m ?? 0), +(g.S ?? 0)];
  const today = new Date(now);
  if (g.mo) {
    const t = Date.UTC(+(g.y ?? today.getUTCFullYear()), +g.mo - 1, +g.d, hour, min, sec);
    if (new Date(t).getUTCDate() !== +g.d) return;
    const offset = /^[+-]/.test(g.zone ?? "") ? Date.parse(`1970-01-01T00:00:00${g.zone}`) : 0;
    return `<t:${Math.floor((t + offset) / 1000)}:f>`;
  }
  const t = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate(), hour, min, sec);
  return `<t:${Math.floor((t + DAY_MS * Math.round((now - t) / DAY_MS)) / 1000)}:t>`; // the nearest one, either way
}

/** Each raw time in `text`, with what to write instead. */
export function rawTimes(text: string, now = Date.now()) {
  const prose = NOT_PROSE.reduce((t, re) => t.replace(re, " "), text);
  const out = new Map<string, string>();
  for (const { 0: raw, groups } of prose.matchAll(RAW_TIME)) {
    // only an ISO datetime counts without naming UTC, and then it's read as UTC
    if (!groups!.zone && !(groups!.y && groups!.sep?.toUpperCase() === "T" && groups!.H)) continue;
    const s = stamp(groups!, now);
    if (s) out.set(raw, s);
  }
  return out;
}

/** `allowed`: the raw text is the point, and the agent has said so. */
export function checkTimes(text: string, allowed = false, now = Date.now()): Verdict {
  const found = allowed ? [] : [...rawTimes(text, now)];
  if (!found.length) return { ok: true };
  return {
    ok: false,
    why: `it has raw clock times, which readers can't put in their own timezone. Use Discord timestamps:\n${found.map(([raw, s]) => `${raw} -> ${s}`).join("\n")}\nA bare time was read as its nearest occurrence to now (within 12h), and MM-DD as this year; if you meant another, change it. If the literal text is the point, put it in a code span or pass raw_times_ok: true`,
  };
}

/** `staffAsked`: staff told it to say something here, so what it commits to is theirs to commit to. `place`: the channel,
 *  which is what lets a judgement go by on the second try; without one it's refused every time. */
export async function check(text: string, to: Scope, audience: string, recent: string[], staffAsked = false, place?: string): Promise<Verdict> {
  const hold = (rule: string) => place === undefined || holds(rule, place, text);
  if (redactor().redact(text).text !== text) return { ok: false, why: "it contains what looks like a secret" };
  // a bot that only reads and speaks in public has no audience narrower than another to protect
  if (config().egress === "secrets") return to.kind !== "team" && MASS_MENTION.test(text) ? { ok: false, why: "it has a mass mention" } : { ok: true };
  // the team may hear anything except what's narrower than them, which is all `foreign` checks
  if (to.kind === "team") {
    const narrower = foreign(text, to);
    return narrower.length ? { ok: false, why: `it repeats something this channel's audience can't read: ${show(narrower)}` } : { ok: true };
  }
  if (MASS_MENTION.test(text)) return { ok: false, why: "it has a mass mention" };
  const out = foreign(text, to);
  if (out.length) return { ok: false, why: `it repeats something this audience can't read: ${show(out)}` };
  // every name at once, so that a second try has seen them all
  const named = (config().internals ?? []).flatMap(([re, what]) => (text.match(re) ? [`${what} ("${text.match(re)![0]}")`] : []));
  if (named.length && hold("internals")) return { ok: false, once: true, why: `it names ${named.join(" and ")}, which stays inside the team` };
  try {
    const v = await ask(audience, recent, text.slice(0, JEV_CHARS));
    jevDown = false;
    if (v.leak >= LEAK && hold("leak")) return { ok: false, once: true, why: `a second check thinks it discloses something this audience shouldn't learn (${v.leak.toFixed(2)})` };
    if (v.commits >= COMMITS && !staffAsked && hold("commits")) return { ok: false, once: true, why: `it commits the team to something a person should decide (${v.commits.toFixed(2)}): say what you know without promising it, and tell staff` };
  } catch (e) {
    const why = String((e as Error).message).slice(0, 80);
    console.log(`[egress] jev is down, so this goes out without it: ${why}`);
    if (jevDown) return { ok: true };
    jevDown = true;
    return { ok: true, down: why };
  }
  return { ok: true };
}

const show = (tokens: string[]) => tokens.slice(0, 3).map((t) => `"${t.slice(0, 60)}"`).join(", ");

/** Secrets replaced, for anything on its way to the model: tool output and messages alike. */
export function scrubValue<T>(value: T): T {
  return redactor().redactValue(value).value as T;
}

/** Whether this key, in this object, holds encoded binary (an image or file's base64), which is never scrubbed: a run of
 *  base64 can look like a token, and redacting inside it corrupts the image. A dark PNG's run of A's once matched
 *  "Twitter bearer token"; the broken image went out with every later request, and the API refused them all, which
 *  silences an agent until its session is repaired. */
const binary = (holder: Record<string, unknown>, key: string) =>
  key === "base64" || (key === "data" && (holder.type === "base64" || holder.type === "image" || holder.type === "document" || "media_type" in holder || "mimeType" in holder));

/** Tool output with secrets scrubbed from its text, and any image or file data left exactly as it was. */
export function scrubOutput<T>(value: T): T {
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return scrubText(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, binary(v as Record<string, unknown>, k) ? x : walk(x)]));
    return v;
  };
  return walk(value) as T;
}

/** The text in tool output, without the image or file data: what the leak check remembers. */
export function textOf(value: unknown): string {
  const out: string[] = [];
  const walk = (v: unknown) => {
    if (typeof v === "string") out.push(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) if (!binary(v as Record<string, unknown>, k)) walk(x);
  };
  walk(value);
  return out.join("\n");
}
export const scrubText = (text: string) => redactor().redact(text).text;

