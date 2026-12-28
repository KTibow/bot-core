import test from "node:test";
import assert from "node:assert/strict";
import { collapse, decideScam, unobfuscate } from "./classify.ts";

test("a percent-encoded link split over quoted lines reads as the link", () => {
  assert.equal(collapse("> <ht\n> t\n> p\n> s://\n> /%6\n> 5%\n> 78%\n> 61%6D%70%6C%65%2E%63%6F%6D>"), "<https:///example.com>");
});

test("the code after a percent-encoded host still ends where its word does", () => {
  assert.equal(unobfuscate("https://%64%69%73%63%6F%72%64%2E%67%67/abc join now"), "https://discord.gg/abc join now");
});

test("ordinary percents are left alone", () => {
  for (const t of [
    "10% 25% 50% 75% 90 of the way",
    "100% 50 people",
    "https://en.wikipedia.org/wiki/Caf%C3%A9_%28caf%C3%A9%29",
    "https://example.com/a%20b%20c%20d",
  ])
    assert.equal(unobfuscate(t), t);
});

test("an odd account or link lowers the bar for a scam, never for an ordinary message", () => {
  const v = (scam: number, remove: number, veto = 0) => ({ scam, remove, veto, spam: 0, signs: { fake_support: 0 } }) as unknown as Parameters<typeof decideScam>[0];
  assert.notEqual(decideScam(v(0.7, 0.6)), "remove");
  assert.equal(decideScam(v(0.7, 0.6), 2), "remove");
  assert.notEqual(decideScam(v(0.7, 0.6), 1), "remove");
  assert.notEqual(decideScam(v(0.7, 0.6, 0.8), 2), "remove");
  assert.notEqual(decideScam(v(0.3, 0.2), 9), "remove");
});
