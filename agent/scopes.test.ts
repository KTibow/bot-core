import assert from "node:assert/strict";
import { test } from "node:test";
import { configure, type Config } from "./config.ts";

test("a member lookup that failed isn't remembered as someone outside the team", async (t) => {
  process.env.DISCORD_TOKEN = "test-only";
  configure({ isStaff: (roles: string[]) => roles.includes("Staff"), egress: "secrets" } as Config);
  const { scopeOf } = await import("./scopes.ts");
  const VIEW = String(1 << 10);
  const channel = (id: string, member: string) => [id, { id, type: 0, permission_overwrites: [{ id: "1", type: 0, allow: "0", deny: VIEW }, { id: member, type: 1, allow: VIEW, deny: "0" }] }] as const;
  const bot = { user: { id: "90" }, guilds: new Map([["1", { channels: new Map([channel("10", "80"), channel("20", "81")]) }]]) } as any;

  let down = true, asked = 0;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.endsWith("/roles")) return Response.json([{ id: "5", name: "Staff" }]);
    asked++;
    if (url.endsWith("/members/81")) return new Response("{}", { status: 404 });
    if (down) throw new TypeError("fetch failed");
    return Response.json({ roles: ["5"], user: {} });
  });

  assert.equal((await scopeOf(bot, "1", "10")).kind, "shared"); // unsure, so narrower
  down = false;
  assert.equal((await scopeOf(bot, "1", "10")).kind, "team"); // asked again
  assert.equal((await scopeOf(bot, "1", "20")).kind, "shared"); // really gone
  const before = asked;
  assert.equal((await scopeOf(bot, "1", "20")).kind, "shared");
  assert.equal(asked, before); // and remembered
});
