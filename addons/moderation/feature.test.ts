// The guard end to end, with Discord and jev faked: what it does to a scammer, and that it does nothing
// to anyone else.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configure } from "../../agent/config.ts";

process.env.DISCORD_OUTPUT_CHANNEL = "900";
process.env.DISCORD_TOKEN = process.env.DECISIONS_KEY = "fake";
const file = join(mkdtempSync(join(tmpdir(), "guard-")), "guard.json");
configure({
  isStaff: (roles) => roles.includes("Staff"), operator: "x", handed: [], rules: {} as never,
  decisions: { url: "https://decisions.example/v1/decisions", key: "DECISIONS_KEY" },
  moderation: { server: "a test server; its own site is home.example", org: "Acme", dmFooter: "", mute: { first: 1, again: 28 }, memory: file },
});

const snowflake = (daysAgo: number, n = 0) => String((BigInt(Math.round(Date.now() - daysAgo * 86400_000) - 1420070400000) << 22n) + BigInt(n));
let calls: { method: string; path: string; body: any; reason?: string }[] = [];
let asked: any;
/** jev's scores for the next message, and what a search for a link finds */
let scores = { scam: 0, remove: 0 }, found: any[] = [], muteFails = false;
/** who a member lookup finds in the server */
const here: Record<string, any> = {};
globalThis.fetch = (async (url: any, init: any = {}) => {
  const json = (x: unknown, status = 200) => new Response(status === 204 ? null : JSON.stringify(x), { status, headers: { "content-type": "application/json" } });
  const u = new URL(String(url)), body = init.body ? JSON.parse(init.body) : undefined;
  if (u.pathname.endsWith("/decisions")) {
    asked = body.state;
    return json({ answers: Object.fromEntries(Object.keys(body.questions).map((k) => [k, { noul: k === "scam" ? scores.scam : 0, probabilities: { "2": k === "moderation" ? scores.remove : 0 }, choice: "nobody" }])) });
  }
  if (!u.hostname.endsWith("discord.com")) return json({}, 404);
  const path = u.pathname.replace(/^\/api\/v\d+/, "") + u.search, method = init.method ?? "GET";
  const headers = new Headers(init.headers);
  if (method !== "GET") calls.push({ method, path, body, reason: headers.get("x-audit-log-reason") ?? undefined });
  if (path.includes("/messages/search")) return json({ total_results: 0, messages: path.includes("content=") ? found.map((x) => [x]) : [] });
  if (method === "PATCH" && path.includes("/members/") && muteFails) return json({ message: "no" }, 403);
  if (method === "DELETE" || method === "PATCH") return json({}, method === "DELETE" ? 204 : 200);
  if (path.includes("/members/")) return here[path.split("/").pop()!] ? json(here[path.split("/").pop()!]) : json({ message: "Unknown Member" }, 404);
  return method === "GET" ? json([]) : json({ id: "901" });
}) as typeof fetch;

const { moderation, lookAgain } = await import("./feature.ts");
const bot: any = { user: { id: "1" }, refreshStatus() {}, guilds: new Map([["10", { id: "10", roles: new Map([["7", "Member"]]), channels: new Map([["20", { id: "20", name: "general", type: 0 }]]) }]]) };
let n = 0, lastId = "";
const person = (o: object = {}) => ({ id: snowflake(200, ++n), username: `user${n}`, global_name: "Sam", ...o });
async function say(author: any, content: string, member: object = {}, extra: object = {}) {
  calls = [];
  const m = { id: snowflake(0, ++n), channel_id: "20", guild_id: "10", content, author, member: { roles: [], joined_at: new Date(Date.now() - 3600_000).toISOString(), ...member }, ...extra };
  lastId = m.id;
  await (moderation.on as any).MESSAGE_CREATE(m, bot);
  await new Promise((r) => setTimeout(r, 30));
  return calls.filter((c) => !c.path.startsWith("/channels/900")).map((c) => (c.body?.communication_disabled_until ? `mute ${Math.round((Date.parse(c.body.communication_disabled_until) - Date.now()) / 86400_000)}d` : c.path.includes("/members/") ? "kick" : "delete"));
}
const back = () => ({ joined_at: new Date().toISOString() });

// first: at most 5 people an hour are removed, and these tests share the hour
test("a name hiding a claimed role in lookalike letters is kicked on joining, unmuted; a plain one isn't", async () => {
  assert.deepEqual(await say(person({ global_name: "Маrk | Оwner" }), "", back(), { type: 7 }), ["kick"]);
  assert.deepEqual(await say(person({ global_name: "Sam | Founder" }), "", back(), { type: 7 }), []);
});

const drainer = person();
test("a scammer is muted, then kicked, and the link is remembered", async () => {
  scores = { scam: 0.99, remove: 0.99 };
  assert.deepEqual(await say(drainer, "claim at token-check.example"), ["delete", "mute 1d", "kick"]);
  const kept = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(Object.keys(kept.links), ["token-check.example"]);
  assert.equal(kept.people[drainer.id].times, 1);
});

test("back before the mute ends, they're muted again if Discord dropped it", async () => {
  scores = { scam: 0, remove: 0 };
  assert.deepEqual(await say(drainer, "", back(), { type: 7 }), ["mute 1d"]);
  assert.deepEqual(await say(drainer, "", { ...back(), communication_disabled_until: new Date(Date.now() + 9e6).toISOString() }, { type: 7 }), []);
});

test("a second time is for longer, and at a lower bar", async () => {
  scores = { scam: 0.7, remove: 0.6 };
  assert.deepEqual((await say(drainer, "hello friends", back())).slice(-3), ["delete", "mute 28d", "kick"]);
});

test("a known link lowers the bar for someone new, and jev is told", async () => {
  scores = { scam: 0.7, remove: 0.6 };
  assert.deepEqual(await say(person(), "https://%74%6F%6B%65%6E-check.example"), ["delete", "mute 1d", "kick"]);
  assert.match(asked.new_message_links, /token-check\.example was removed here as a scam 0 minutes ago/);
});

test("the same scores from an ordinary account only get reported, and an odd name alone gets nothing", async () => {
  scores = { scam: 0.7, remove: 0.6 };
  assert.deepEqual(await say(person(), "look at other.example"), []);
  scores = { scam: 0.1, remove: 0.05 };
  assert.deepEqual(await say(person({ global_name: "Маrk | Оwner" }), "gm"), []);
  assert.equal(asked.new_message_links, undefined);
});

test("a link others here have posted, or the server's own, isn't remembered", async () => {
  scores = { scam: 0.99, remove: 0.99 };
  found = [{ id: "5", author: { id: "6" }, channel_id: "20", content: "see https://common.example/x" }];
  await say(person(), "https://common.example/y and https://home.example");
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, "utf8")).links), ["token-check.example"]);
  found = [];
});

test("a failed mute doesn't stop the kick", async () => {
  muteFails = true;
  assert.equal((await say(person(), "scam two")).at(-1), "kick");
  muteFails = false;
});

test("someone without a role is judged before Discord previews the link, and again once it has", async () => {
  scores = { scam: 0, remove: 0 };
  const at = Date.now(), author = person();
  await say(author, "https://x.com/a/status/1");
  assert.ok(Date.now() - at < 4000);
  asked = undefined;
  await (moderation.on as any).MESSAGE_UPDATE({ id: String(lastId), channel_id: "20", guild_id: "10", embeds: [{ url: "https://x.com/a/status/1", title: "Open-A-Ticket", description: "claim" }] }, bot);
  assert.match(asked.new_message_links, /Open-A-Ticket/);
});

test("an impostor who rejoins without a second join notice is kicked again; under an honest name they're left", async (t) => {
  // hours later, so the kicks above are out of the hourly limit
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 2 * 3600_000 });
  const who = person({ global_name: "Ticket Support" });
  assert.deepEqual(await say(who, "", back(), { type: 7 }), ["kick"]);
  calls = [];
  await lookAgain(bot);
  assert.deepEqual(calls, []);
  here[who.id] = { user: who, roles: [], ...back() };
  await lookAgain(bot);
  assert.deepEqual(calls.filter((c) => c.method === "DELETE").map((c) => c.path), [`/guilds/10/members/${who.id}`]);
  assert.match(calls.at(-1)!.body.content, /kicked again/);
  calls = [];
  here[who.id] = { user: { ...who, global_name: "Sam" }, roles: [], ...back() };
  await lookAgain(bot);
  here[who.id] = { user: who, roles: ["7"], ...back() };
  await lookAgain(bot);
  assert.deepEqual(calls, []);
  delete here[who.id];
});
