import assert from "node:assert/strict";
import { test } from "node:test";
import { configure } from "./config.ts";
import { check, holds, observe } from "./egress.ts";
import type { Scope } from "./scopes.ts";

configure({
  isStaff: () => false,
  operator: "the operator",
  handed: [],
  internals: [[/\bsecret_table\b/, "an internal table name"]],
  decisions: { url: "https://decisions.example/v1/decisions", key: "DECISIONS_KEY" },
  rules: { hardDeny: [], judged: [], allow: () => [], softDeny: [], strictHosts: [], denyRead: () => [], hostsIn: "nowhere" },
});

const publicly: Scope = { kind: "public", key: "public" };
const ticket = (n: number): Scope => ({ kind: "shared", key: `shared:${n}` });
let jev: { leak: number; commits: number } | undefined = { leak: 0, commits: 0 };
globalThis.fetch = (async () =>
  jev ? new Response(JSON.stringify({ answers: { leak: { noul: jev.leak }, commits: { noul: jev.commits } } })) : new Response("no balance", { status: 402 })) as typeof fetch;
const say = (text: string, place = "1") => check(text, publicly, "a channel", [], false, place);

test("copied text counts from 12 words in a row", async () => {
  observe("one two three four five six seven eight nine ten eleven twelve thirteen", ticket(1));
  assert.equal((await say("one two three four five six seven eight nine ten eleven")).ok, true);
  const long = "one two three four five six seven eight nine ten eleven twelve";
  assert.equal((await say(long)).ok, false);
  assert.equal((await say(long)).ok, false, "and a second try doesn't change that");
});

test("small amounts and file names aren't identifiers; big amounts, addresses and wallets are", async () => {
  observe("$45 $1,200 $12,345 logo@2x.png user@1000.service ann@example.com 0xabc1234567890def", ticket(2));
  for (const fine of ["$45", "$1,200", "logo@2x.png", "user@1000.service"]) assert.equal((await say(`it's ${fine}`)).ok, true, fine);
  for (const no of ["$12,345", "ann@example.com", "0xabc1234567890def"]) assert.equal((await say(`it's ${no}`)).ok, false, no);
});

test("a judgement holds a message once per rule, place and text", async () => {
  jev = { leak: 0.95, commits: 0.95 };
  const first = await say("we'll sort it");
  assert.ok(!first.ok && first.once && /disclose/.test(first.why));
  const second = await say("we'll sort it");
  assert.ok(!second.ok && second.once && /commits/.test(second.why), "the other rule still gets its say");
  assert.equal((await say("we'll sort it")).ok, true);
  assert.equal((await say("we'll sort it", "2")).ok, false, "another channel");
  assert.equal((await say("we'll sort it!")).ok, false, "other words");
  for (let i = 0; i < 3; i++) assert.equal((await check("no place", publicly, "a channel", [])).ok, false, "without a place it never goes by");
  jev = { leak: 0, commits: 0 };
  const named = await say("look in secret_table");
  assert.ok(!named.ok && named.once);
  assert.equal((await say("look in secret_table")).ok, true);
});

test("a hold is forgotten after an hour", () => {
  assert.equal(holds("r", "1", "x", 0), true);
  assert.equal(holds("r", "1", "x", 3_000_000), false);
  assert.equal(holds("r", "1", "x", 3_700_000), true);
});

test("secrets and mass mentions never go by", async () => {
  for (let i = 0; i < 3; i++) assert.equal((await say("hey @everyone")).ok, false);
  const key = "AKIA" + ["QX3F", "7MZT", "2WRB", "5KNH"].join(""); // made up, and in pieces so secret scanners don't match it here
  for (let i = 0; i < 3; i++) assert.equal((await say(`use ${key}`)).ok, false);
});

test("jev being down lets a message out, still checked for the rest, and is told once per outage", async () => {
  jev = undefined;
  const first = await say("hello there");
  assert.ok(first.ok && /402/.test(first.down ?? ""));
  assert.deepEqual(await say("hello again"), { ok: true });
  assert.equal((await say("it's ann@example.com")).ok, false);
  jev = { leak: 0, commits: 0 };
  assert.deepEqual(await say("back"), { ok: true });
  jev = undefined;
  const later = await say("down again");
  assert.ok(later.ok && later.down);
});
