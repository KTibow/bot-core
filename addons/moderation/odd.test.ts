import test from "node:test";
import assert from "node:assert/strict";
import { claimsRole, hidden, linkKeys, Memory, nameSigns } from "./odd.ts";

const SPLIT = "> <ht\n> t\n> p\n> s://\n> /%6\n> 5%\n> 78%\n> 61%6D%70%6C%65%2E%63%6F%6D>";

test("a hidden link is noticed however it's hidden", () => {
  assert.match(hidden(SPLIT)!, /percent codes.*broken up/);
  assert.match(hidden("https://%65%78%61%6D%70%6C%65%2E%63%6F%6D")!, /percent codes/);
  assert.match(hidden("check https://\\@example.com")!, /before an @/);
  assert.match(hidden("https://ex\u0430mple.com/a")!, /lookalike/);
});

test("ordinary links and text hide nothing", () => {
  for (const t of [
    "https://example.com/login?next=https%3A%2F%2Fexample.com%2Fdocs",
    "https://en.wikipedia.org/wiki/Caf%C3%A9_%28caf%C3%A9%29",
    "> quoted https://example.com/a\n> and https://example.org",
    "<https://example.com> (https://example.org)",
    "https://medium.com/@someone/a-post",
    "10% 25% 50% 75% of it",
    "Привет! https://example.com",
    "mail me@example.com",
  ])
    assert.equal(hidden(t), undefined, t);
});

test("a link has the same key however it's written", () => {
  for (const t of [SPLIT, "example.com", "go to https://www.example.com/x?y now", "https://\\@example.com", "**https://ex\u0430mple.com**"])
    assert.deepEqual(linkKeys(t), ["example.com"], t);
  assert.deepEqual(linkKeys("https://x.com/a/status/1 https://github.com/a/b me@example.com"), []);
  assert.deepEqual(linkKeys("discord.gg/AbC and https://foo.vercel.app/x"), ["foo.vercel.app", "discord.gg/AbC"]);
  assert.deepEqual(linkKeys("Page: some-claim.acct. workers. dev"), ["acct.workers.dev"]);
  assert.deepEqual(linkKeys("https://other-claim.acct.workers.dev/x or foo . vercel . app"), ["acct.workers.dev", "foo.vercel.app"]);
  assert.deepEqual(linkKeys("i deployed it on workers.dev. then i moved. web is fine"), []);
});

test("names in lookalike letters or claiming a role are odd, ordinary ones aren't", () => {
  assert.equal(nameSigns(["\u041c\u0430rk | \u041ewner", "x"]).length, 2);
  for (const n of ["Борис", "sam", "modern art", "oceo", "supporter", "Ownership"]) assert.deepEqual(nameSigns([n]), [], n);
  assert.ok(claimsRole("Robin (CEO)"));
});

test("memory knows a removed link in any spelling, and forgets", () => {
  const m = new Memory();
  m.learn(["example.com"], 1000);
  assert.equal(m.known(SPLIT, 2000)?.key, "example.com");
  assert.equal(m.known("example.org", 2000), undefined);
  assert.equal(m.known("example.com", 1000 + 31 * 86400_000), undefined);
  m.removed("1", undefined, 1000);
  m.removed("1", 9000, 2000);
  assert.deepEqual(m.person("1", 3000), { at: 2000, times: 2, until: 9000 });
});
