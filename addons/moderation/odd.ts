// What sets a scammer apart from an ordinary member, besides what the message says. jev judges the
// words and all but ignores who posts them (README.md), and it can't see that a link was hidden or
// that the same one was removed minutes ago, so code looks for those:
//   - a link written so that filters and readers don't recognise it (hidden())
//   - a name in lookalike letters, or one claiming to run the place (nameSigns())
//   - a link or an account already removed here as a scam (Memory)
// None of it acts alone. Each fact has points, and enough of them lower the bar for what jev already
// finds suspicious (decideScam() in classify.ts); the agent gets them in words.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { collapse, delookalike, unobfuscate } from "./classify.ts";

/** tell: jev is told too, since it changes what the link is and not just who posted it */
export type Odd = { why: string; points: number; tell?: boolean };
/** Points at which decideScam() uses the lower bar. */
export const ODD = 2;

/** How the message hides a link, in words, or undefined if it doesn't. */
export function hidden(text: string): string | undefined {
  const how: string[] = [];
  // letters and digits never need escaping; the "%3A%2F%2F" of an ordinary redirect link does
  if (/%\s*(?:3\s*\d|[46]\s*[1-9a-f]|[57]\s*[0-9a])(?:\s*%\s*(?:3\s*\d|[46]\s*[1-9a-f]|[57]\s*[0-9a])){2}/i.test(text) && /https?:|<\s*h/i.test(collapse(text)))
    how.push("written in percent codes");
  if (splitUp(text)) how.push("broken up across spaces or lines");
  if (/https?:\/\/[^\s\/<>]*@/i.test(text)) how.push("with a fake part before an @");
  if (/https?:/i.test(collapse(text)) && delookalike(text) !== text && urls(delookalike(text)).join() !== urls(text).join()) how.push("in lookalike letters");
  return how.length ? how.join(", ") : undefined;
}
const urls = (t: string) => t.match(/https?:\/\/[^\s<>()]+/gi) ?? [];
const schemes = (t: string) => t.match(/https?:[\/\\]+/gi)?.length ?? 0;
/** A link that only appears once the spaces and quote marks between its characters are gone. */
const splitUp = (text: string) => schemes(collapse(text)) > schemes(unobfuscate(text));

/** What a name does that ordinary ones don't. */
export function nameSigns(names: (string | null | undefined)[]): Odd[] {
  const out: Odd[] = [];
  const all = [...new Set(names.filter((n): n is string => !!n))];
  const fake = all.find((n) => delookalike(n) !== n);
  if (fake) out.push({ why: `name "${fake}" is spelled with lookalike letters (reads "${delookalike(fake)}")`, points: 1 });
  const boss = all.find(claimsRole);
  if (boss) out.push({ why: `name "${boss}" claims a role here, but the account has none`, points: 1 });
  return out;
}
/** Whether a name says its owner runs or works for the place. */
export const claimsRole = (name: string) =>
  /(?<![a-z])(?:owner|(?:co-?)?founder|ceo|admin(?:istrator)?|mod(?:erator)?|staff|support|official|everyone)(?![a-z])/i.test(unobfuscate(name));

const HOST = "(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\\.)+[a-z][a-z0-9-]*[a-z0-9]";
const IN_URL = new RegExp(`https?:\\/+(?:[^\\/\\s<>]*@)?(${HOST})`, "gi");
const BARE = new RegExp(`(?<![\\w@.\\/-])(${HOST})(?![\\w-])`, "gi");
const INVITE = /discord(?:\.gg|(?:app)?\.com\/invite)\/+([\w-]+)/gi;
// hosts anyone can put a page on, or that everyone links to: the host says nothing about the link
const SHARED = /(?:^|\.)(?:discord(?:app)?\.(?:com|gg)|discord\.media|x\.com|twitter\.com|t\.co|t\.me|github\.(?:com|io)|gitlab\.com|google\.com|youtube\.com|youtu\.be|reddit\.com|medium\.com|imgur\.com|tenor\.com|giphy\.com|telegra\.ph|notion\.site|vercel\.app|netlify\.app|pages\.dev|workers\.dev|web\.app|bit\.ly|tinyurl\.com|dsc\.gg|is\.gd|cutt\.ly|rebrand\.ly|shorturl\.at|t\.ly|goo\.su|rb\.gy|tiny\.cc|ow\.ly|buff\.ly)$/;

/** Spaces around the dots of a site on a shared host ("name. vercel. app"). Only there, since anywhere
 *  else a dot and a space is the end of a sentence. */
const SPACED = /(?<=[a-z0-9])\s*\.\s*(vercel|netlify|pages|workers|web|github|notion)\s*\.\s*(app|dev|io|site)(?![a-z0-9-])/gi;

/** What identifies the links in a message: each one's host, or an invite's code. On shared hosts only
 *  a site of its own counts ("name.vercel.app"). On workers.dev that's the account
 *  ("account.workers.dev"): every name under it is the same person's. */
export function linkKeys(text: string): string[] {
  const plain = unobfuscate(text).replace(SPACED, ".$1.$2");
  const from = splitUp(text) ? `${plain}\n${collapse(text)}` : plain;
  const hosts = [...from.matchAll(IN_URL), ...plain.matchAll(BARE)].map((m) => m[1].toLowerCase().replace(/^www\./, "").replace(/^.*\.(?=[\w-]+\.workers\.dev$)/, ""));
  const own = (h: string) => !SHARED.test(h) || /^[\w-]+\.(?:vercel\.app|netlify\.app|pages\.dev|workers\.dev|web\.app|github\.io|notion\.site)$/.test(h);
  const invites = [...from.matchAll(INVITE)].map((m) => `discord.gg/${m[1]}`);
  return [...new Set([...hosts.filter(own), ...invites])];
}

/** What's odd about a message's links: hidden ones, and any removed here before as a scam's. `leadsTo`
 *  is what they open, as links.ts describes it, so a short link to a known scam counts too. */
export function linkSigns(text: string, leadsTo: string[], memory: Memory, now = Date.now()): Odd[] {
  const out: Odd[] = [];
  const how = hidden(text);
  if (how) out.push({ why: `the link is hidden: ${how}${linkKeys(text).length ? `; it opens ${linkKeys(text).join(", ")}` : ""}`, points: 2, tell: true });
  const known = memory.known([text, ...leadsTo].join("\n"), now);
  if (known) out.push({ why: `${known.key} was removed here as a scam ${ago(now - known.at)}`, points: 2, tell: true });
  return out;
}
export const ago = (ms: number) => (ms < 7200_000 ? `${Math.round(ms / 60_000)} minutes ago` : ms < 172800_000 ? `${Math.round(ms / 3600_000)} hours ago` : `${Math.round(ms / 86400_000)} days ago`);
/** The lines jev gets about them, with the links' previews. */
export const told = (odd: Odd[]) => odd.filter((o) => o.tell).map((o) => `WARNING: ${o.why}`);

const LINK_DAYS = 30, PERSON_DAYS = 90, DAY = 86400_000;
type Person = { at: number; times: number; /** muted until, ms */ until?: number };

/** Links and accounts removed as scams, kept over restarts if there's a file to keep them in. */
export class Memory {
  links: Record<string, number> = {};
  people: Record<string, Person> = {};
  file?: string;
  constructor(file?: string) {
    this.file = file;
    if (file) try { Object.assign(this, JSON.parse(readFileSync(file, "utf8"))); } catch {}
  }
  /** The first link in the text that was removed here as a scam, and when. */
  known(text: string, now = Date.now()) {
    const key = linkKeys(text).find((k) => this.links[k] > now - LINK_DAYS * DAY);
    return key && { key, at: this.links[key] };
  }
  person(id: string, now = Date.now()): Person | undefined {
    const p = this.people[id];
    return p && p.at > now - PERSON_DAYS * DAY ? p : undefined;
  }
  learn(keys: string[], now = Date.now()) {
    for (const k of keys) this.links[k] = now;
    this.save(now);
  }
  removed(id: string, until?: number, now = Date.now()) {
    this.people[id] = { at: now, times: (this.person(id, now)?.times ?? 0) + 1, ...(until && { until }) };
    this.save(now);
  }
  save(now = Date.now()) {
    for (const [k, at] of Object.entries(this.links)) if (at < now - LINK_DAYS * DAY) delete this.links[k];
    for (const [k, p] of Object.entries(this.people)) if (p.at < now - PERSON_DAYS * DAY) delete this.people[k];
    if (!this.file) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      writeFileSync(this.file, JSON.stringify({ links: this.links, people: this.people }, null, 1));
    } catch (e) {
      console.error(`[guard] couldn't save ${this.file}: ${(e as Error).message}`);
    }
  }
}
