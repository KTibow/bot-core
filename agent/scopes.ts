// Who can read a channel, and so what may flow into it. One thread reads everything, so this is the
// rule that keeps tickets, private channels and public channels apart:
//
//   public   @everyone can read it. Anything said here may go anywhere.
//   shared   private, with someone from outside the team in it: a ticket (its bot adds the
//            customer), a channel shared with a partner. Each is its own island: what's said
//            there may reach that same channel and the team, nowhere else.
//   team     private, team only. May reach another team channel only if that channel's audience is no
//            wider (its roles are a subset of this one's), and never a shared or public channel.
//
// A channel counts as shared when it has a member overwrite for anyone who isn't staff or a bot, so
// a new partner channel is safe the moment it exists. A private thread in a ticket is staff-only
// (the customer isn't in it), so that's where the agent talks to the team about a ticket.

import { discord } from "../discord.ts";
import type { Bot } from "../gateway.ts";
import { config } from "./config.ts";

export type Scope =
  | { kind: "public"; key: "public" }
  | { kind: "shared"; key: string }
  | { kind: "team"; key: string; roles: string[] };

export const PUBLIC: Scope = { kind: "public", key: "public" };
/** What tools returned (a database, an issue tracker, a private repo): the whole team may hear it, nobody else by default. */
export const INTERNAL: Scope = { kind: "team", key: "team:internal", roles: ["*"] };

/** May something said in `from` be repeated in `to`? */
export function canFlow(from: Scope, to: Scope) {
  if (from.kind === "public" || from.key === to.key) return true;
  if (to.kind !== "team") return false;
  if (from.kind === "shared") return true;
  return from.kind === "team" && (from.roles.includes("*") || to.roles.every((r) => from.roles.includes(r)));
}

const VIEW_CHANNEL = 1 << 10;

/** Whether @everyone can read the channel (threads read their parent's overwrites). Only the
 *  @everyone overwrite decides it: an allow wins, then a deny; anything else inherits the server
 *  default, taken to be open. A mod-only role grant below an @everyone deny correctly stays
 *  private, since the deny returns first. Unknown channels are skipped, not scanned blind. */
export function isPublic(bot: Bot, guildId: string, channelId: string): boolean {
  const channels = bot.guilds.get(guildId)?.channels;
  const c = channels?.get(channelId);
  if (!c) return false;
  const target =
    c.type >= 10 && c.type <= 12 && c.parent_id
      ? (channels?.get(c.parent_id) ?? c)
      : c;
  const everyone = (target.permission_overwrites ?? []).find(
    (o) => o.type === 0 && o.id === guildId,
  );
  if (!everyone) return true;
  const view = BigInt(VIEW_CHANNEL);
  if (BigInt(everyone.allow) & view) return true;
  if (BigInt(everyone.deny) & view) return false;
  return true;
}

const VIEW = 1n << 10n;
const THREADS = new Set([10, 11, 12]);
const PRIVATE_THREAD = 12;
const TTL = 10 * 60_000;

type Role = { id: string; name: string; tags?: { bot_id?: string } };
let roles: { at: number; list: Promise<Role[]> } | undefined;
function guildRoles(guildId: string) {
  if (!roles || Date.now() - roles.at > TTL) roles = { at: Date.now(), list: discord<Role[]>(`/guilds/${guildId}/roles`) };
  return roles.list;
}

/** Whether a user is on the team (or a bot), so their overwrite doesn't make a channel shared. Someone
 *  who has left counts as outside: when in doubt, narrower. */
const insiders = new Map<string, { at: number; inside: Promise<boolean> }>();
function insider(guildId: string, userId: string, botUser: string) {
  if (userId === botUser) return Promise.resolve(true);
  const hit = insiders.get(userId);
  if (hit && Date.now() - hit.at < TTL * 6) return hit.inside;
  const inside = (async () => {
    let gone = true;
    const member = await discord<{ roles: string[]; user: { bot?: boolean } }>(`/guilds/${guildId}/members/${userId}`).catch((error) => {
      gone = / 404: /.test(String(error));
      return undefined;
    });
    if (!member) {
      // A lookup that failed isn't someone who left: outside for this answer, but asked again next time, or one dropped
      // connection makes every channel they're named in read as shared for an hour.
      if (!gone) {
        insiders.delete(userId);
        cache.clear();
      }
      return false;
    }
    if (member.user.bot) return true;
    const names = new Map((await guildRoles(guildId)).map((r) => [r.id, r.name]));
    return config().isStaff(member.roles.map((r) => names.get(r) ?? r), userId);
  })();
  insiders.set(userId, { at: Date.now(), inside });
  return inside;
}

const cache = new Map<string, { at: number; scope: Promise<Scope> }>();
export const forgetScope = (channelId: string) => void cache.delete(channelId);

export function scopeOf(bot: Bot, guildId: string, channelId: string): Promise<Scope> {
  const hit = cache.get(channelId);
  if (hit && Date.now() - hit.at < TTL) return hit.scope;
  const scope = compute(bot, guildId, channelId);
  cache.set(channelId, { at: Date.now(), scope });
  return scope;
}

async function compute(bot: Bot, guildId: string, channelId: string): Promise<Scope> {
  const channels = bot.guilds.get(guildId)?.channels;
  let c = channels?.get(channelId);
  // An archived thread drops out of the gateway's cache; ask Discord for it, and trust the answer only
  // when it's a thread in this guild whose parent we do know (the parent's overwrites decide the scope).
  if (!c) {
    const got = await discord<{ id: string; type: number; guild_id?: string; parent_id?: string }>(`/channels/${channelId}`).catch(() => undefined);
    if (got && got.guild_id === guildId && THREADS.has(got.type) && got.parent_id && channels?.get(got.parent_id)) c = got as typeof c;
  }
  // unknown means narrowest: its own island
  if (!c) return { kind: "shared", key: `shared:${channelId}` };
  const thread = THREADS.has(c.type);
  const home = (thread && c.parent_id ? channels?.get(c.parent_id) : undefined) ?? c;
  if (isPublic(bot, guildId, home.id) && !(thread && c.type === PRIVATE_THREAD)) return PUBLIC;
  const overwrites = home.permission_overwrites ?? [];
  const list = await guildRoles(guildId);
  const human = list.filter((r) => !r.tags?.bot_id);
  const teamRoles = overwrites
    .filter((o) => o.type === 0 && o.id !== guildId && BigInt(o.allow) & VIEW)
    .map((o) => human.find((r) => r.id === o.id)?.name)
    .filter((n): n is string => !!n)
    .sort();
  const team: Scope = { kind: "team", key: `team:${teamRoles.join(",")}`, roles: teamRoles };
  if (thread && c.type === PRIVATE_THREAD) return team;
  const people = overwrites.filter((o) => o.type === 1 && BigInt(o.allow) & VIEW);
  const inside = await Promise.all(people.map((o) => insider(guildId, o.id, bot.user.id)));
  return inside.every(Boolean) ? team : { kind: "shared", key: `shared:${home.id}` };
}

/** How a scope reads to the agent. */
export function describe(s: Scope) {
  if (s.kind === "public") return "public";
  if (s.kind === "shared") return `shared:${s.key.slice(7)}`;
  return s.roles.length ? `team (${s.roles.join(", ")})` : "team (named people only)";
}
