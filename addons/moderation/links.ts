// What a message's links lead to, for jev (classify.ts) and the report. A scam can say nothing in
// its own text: a post that's only a link reads as harmless, however bad the place it leads to.
//
// So each message gets, as plain lines:
//   - each embed's text (Discord's link previews: site, author, title, description, fields)
//   - known shorteners (t.co, bit.ly, dsc.gg, …) expanded by reading their redirect, never
//     fetching the destination
//   - every Discord invite resolved to its server's name and size (the bot's own token, no join)
//   - every Discord app-authorize link (discord.com/oauth2/authorize?client_id=…) resolved to the
//     app's name, verification and description, from Discord's public /applications/<id>/rpc (no
//     token, no install). These apps are user-installable "Support-Ticket"/"Create-Tickets" bots
//     whose description is only an invite, so invites in the description are resolved too.
//
// An invite's server name is worth having because fake-support servers are named like ticket desks.
//
// Links are found in the text with its obfuscation undone (unobfuscate() in classify.ts) and its
// spaces kept. Scams split the host across lines ("<ht\n> tp\n> ://di\n> sco\n> rdapp。\n>
// com\invite\abc123>"), so a known host may have whitespace between any of its characters, but
// the code after it ends at the first space, as Discord itself would read it. Searching the
// collapsed text instead runs the code into whatever follows ("discord.gg/abc join now" →
// "abcjoinnow"). Listing sites that only link to a server from their own page (discord.me) aren't
// followed: that would mean fetching and reading the scammer's page.

import http2 from "node:http2";
import { discord, request } from "../../discord.ts";
import { unobfuscate } from "./classify.ts";

export type Embed = {
  title?: string;
  description?: string;
  url?: string;
  provider?: { name?: string };
  author?: { name?: string };
  footer?: { text?: string };
  fields?: { name: string; value: string }[];
};

const INVITE_HOSTS = ["discord.gg", "discord.com/invite", "discordapp.com/invite"];
const SHORTENERS = ["t.co", "bit.ly", "tinyurl.com", "dsc.gg", "is.gd", "cutt.ly", "rebrand.ly", "shorturl.at", "t.ly", "goo.su", "rb.gy", "tiny.cc", "ow.ly", "buff.ly"];
// redirects are followed while they stay on these: dsc.gg goes through r.dsc.gg to discord.gg
const HOPS = new Set([...SHORTENERS, "r.dsc.gg"]);
const MAX_LINKS = 5;
const EMBED_CHARS = 400;
const CACHE_MS = 3600_000;

/** A known host (whitespace allowed between its characters, not inside another hostname), then
 *  "/" and the code. Groups: host, code. */
function linkRe(hosts: string[]) {
  const spaced = (h: string) => [...h].map((c) => c.replace(/[.\/]/, "\\$&")).join("\\s*");
  return new RegExp(`(?<![\\w-])(${hosts.map(spaced).join("|")})\\s*\\/\\s*([\\w-]+)`, "gi");
}
const INVITE_RE = linkRe(INVITE_HOSTS);
const SHORT_RE = linkRe(SHORTENERS);
const URL_RE = /https?:\/\/[^\s<>()"'`*|]+/gi;
// discord.com/oauth2/authorize, /api/oauth2/authorize and /api/v10/oauth2/authorize; client_id
// anywhere in the query. Group: client id.
const OAUTH_RE = new RegExp(
  `(?<![\\w-])(?:${["discord.com", "discordapp.com"].map((h) => [...h].map((c) => c.replace(".", "\\.")).join("\\s*")).join("|")})` +
    `\\s*\\/\\s*(?:api\\s*\\/\\s*(?:v\\d+\\s*\\/\\s*)?)?oauth2\\s*\\/\\s*authorize\\s*\\?\\S*?client_id=(\\d{17,20})`,
  "gi",
);

/** Whether Discord will unfurl something in the message: a bare http(s) link (not <wrapped>),
 *  other than an invite, which shows as an invite card instead of an embed. */
export function unfurls(content: string) {
  return [...content.matchAll(URL_RE)].some(
    (m) => content[m.index - 1] !== "<" && !m[0].match(INVITE_RE),
  );
}

export function embedText(e: Embed) {
  return [
    [e.provider?.name ?? e.footer?.text, e.author?.name].filter(Boolean).join(" · "),
    e.title,
    e.description,
    ...(e.fields ?? []).map((f) => `${f.name}: ${f.value}`),
  ]
    .filter(Boolean)
    .join("\n")
    .slice(0, EMBED_CHARS);
}

const cache = new Map<string, { at: number; value: Promise<string | undefined> }>();
function cached(key: string, f: () => Promise<string | undefined>) {
  const hit = cache.get(key);
  if (hit && hit.at > Date.now() - CACHE_MS) return hit.value;
  if (cache.size > 2000) cache.clear();
  const value = f().catch(() => undefined);
  cache.set(key, { at: Date.now(), value });
  return value;
}

/** A HEAD's Location header over HTTP/2. rebrand.ly's Cloudflare answers fetch()'s HTTP/1.1 HEAD,
 *  and an HTTP/2 one with no user-agent, with 403; an HTTP/2 one saying it's node gets the redirect.
 *  Rejects if the host doesn't speak HTTP/2. */
function h2Location(url: string) {
  return new Promise<string | undefined>((resolve, reject) => {
    const u = new URL(url);
    const s = http2.connect(u.origin);
    s.setTimeout(3000, () => { s.destroy(); reject(new Error("timeout")); });
    s.on("error", reject);
    const r = s.request({ ":method": "HEAD", ":path": u.pathname + u.search, "user-agent": `node/${process.versions.node}` });
    r.on("response", (h) => { resolve(h.location as string | undefined); s.close(); });
    r.on("error", (e) => { s.destroy(); reject(e); });
    r.end();
  });
}

/** Where a shortened link points, following at most 3 hops; undefined if it doesn't redirect. */
function expand(url: string) {
  return cached(`url ${url}`, async () => {
    let at = url;
    for (let hop = 0; hop < 3; hop++) {
      const host = new URL(at).hostname.replace(/^www\./, "");
      if (!HOPS.has(host)) break;
      const next =
        (await h2Location(at).catch(() => undefined)) ??
        (await fetch(at, { method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(3000) })).headers.get("location");
      if (!next) break;
      at = new URL(next, at).toString();
    }
    return at === url ? undefined : at;
  });
}

function invite(code: string, guildId: string) {
  return cached(`invite ${code}`, async () => {
    const i = await discord<{
      guild?: { id: string; name: string; description?: string | null };
      approximate_member_count?: number;
    }>(`/invites/${code}?with_counts=true`).catch((e) => {
      if (/ 404:/.test(String(e.message))) return {};
      throw e;
    });
    if (!i.guild) return `discord.gg/${code}: no such invite (expired, or never existed)`;
    if (i.guild.id === guildId) return `discord.gg/${code}: invite to this server`;
    return `discord.gg/${code}: invite to another server, "${i.guild.name}" (${i.approximate_member_count ?? "?"} members)${i.guild.description ? `: ${i.guild.description.slice(0, 200)}` : ""}`;
  });
}

/** An app-authorize link's app: the line for the report, and its description (searched for invites). */
function app(id: string) {
  return cached(`app ${id}`, async () => {
    const a: { name: string; description?: string; is_verified?: boolean; integration_types_config?: Record<string, unknown> } | undefined =
      await request(`https://discord.com/api/v10/applications/${id}/rpc`, {}, `discord app ${id}`).catch((e) => {
        if (/ 404:/.test(String(e.message))) return undefined;
        throw e;
      });
    const link = `discord.com/oauth2/authorize?client_id=${id}`;
    if (!a) return `${link}: no such Discord app`;
    const traits = [a.is_verified ? "verified" : "unverified", ...(a.integration_types_config?.["1"] ? ["installable to user accounts"] : [])];
    return `${link}: Discord app "${a.name}" (${traits.join(", ")})${a.description ? `: ${a.description.slice(0, 200)}` : ""}`;
  });
}

/** The host a link was found under, with the whitespace between its characters taken out. */
const host = (m: RegExpMatchArray) => m[1].replace(/\s+/g, "").toLowerCase();

/** One line or block per thing the links lead to, for Context.previews. Never throws. */
export async function previews(content: string, embeds: Embed[], guildId: string): Promise<string[]> {
  const texts = embeds.map(embedText).filter(Boolean);
  const text = unobfuscate([content, ...texts, ...embeds.map((e) => e.url ?? "")].join("\n"));
  const short = [...new Set([...text.matchAll(SHORT_RE)].map((m) => `https://${host(m)}/${m[2]}`))];
  const expanded = (await Promise.all(short.slice(0, MAX_LINKS).map(async (u) => [u, await expand(u)] as const))).filter(
    (x): x is [string, string] => !!x[1],
  );
  const linked = [text, ...expanded.map(([, to]) => to)].join("\n");
  const ids = [...new Set([...linked.matchAll(OAUTH_RE)].map((m) => m[1]))];
  const apps = (await Promise.all(ids.slice(0, MAX_LINKS).map(app))).filter((x): x is string => !!x);
  const all = [linked, ...apps].join("\n");
  const codes = [...new Set([...all.matchAll(INVITE_RE)].map((m) => m[2]))];
  const invites = await Promise.all(codes.slice(0, MAX_LINKS).map((c) => invite(c, guildId)));
  return [
    ...texts.map((t) => `link preview: ${t}`),
    ...expanded.map(([from, to]) => `${from} redirects to ${to}`),
    ...apps,
    ...invites.filter((x): x is string => !!x),
  ];
}
