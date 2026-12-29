import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { asked, Blocked, ending, type Ending } from "./blocked.ts";
import { configure } from "./config.ts";

const climb = (...ends: Ending[]) => {
  const b = new Blocked();
  return ends.map((e) => b.ended(e)?.step);
};

test("how a turn ended, from its result", () => {
  const ok = { subtype: "success", is_error: false, stop_reason: "end_turn" };
  assert.equal(ending(ok, true, false), "answered");
  assert.equal(ending(ok, false, false), "blank");
  assert.equal(ending(ok, false, false, false), "neither", "a turn that never asked the model");
  // part of a reply came before the safeguard stopped it, and Claude Code wrote an error after it
  assert.equal(ending({ subtype: "success", is_error: true, stop_reason: "refusal" }, true, false), "refused");
  assert.equal(ending({ subtype: "success", is_error: true, stop_reason: null }, true, false), "neither", "an outage");
  assert.equal(ending({ subtype: "success", is_error: true, stop_reason: null }, true, false, true, true), "blank", "a content filter's error");
  assert.equal(ending({ subtype: "error_during_execution", is_error: true, stop_reason: null }, false, false), "neither", "an interrupt");
  assert.equal(ending({ subtype: "success", is_error: false, stop_reason: null }, false, true), "neither", "a /compact");
});

test("a turn asked the model if a message came back, or it billed and took long enough to", () => {
  assert.equal(asked(true, false, 5), true);
  assert.equal(asked(false, true, 3000), true, "a blanked reply that comes as no message");
  assert.equal(asked(false, true, 20), false, "the bill is a background agent's");
  assert.equal(asked(false, false, 3000), false);
});

test("refusals: two nudges, then new sessions, then it waits", () => {
  const r = "refused";
  assert.deepEqual(climb(r, r, r, r, r, r), ["nudge", "nudge", "replace", "bare", "wait", "wait"]);
  assert.deepEqual(climb(r, r, "answered", r, r, r), ["nudge", "nudge", undefined, "nudge", "nudge", "replace"]);
  assert.deepEqual(climb(r, r, r, "answered", r), ["nudge", "nudge", "replace", undefined, "nudge"]);
});

test("blank turns: the second in a row replaces the session", () => {
  const b = "blank";
  assert.deepEqual(climb(b, b, b, b, b, b), [undefined, "replace", undefined, "bare", undefined, "wait"]);
  assert.deepEqual(climb(b, "answered", b), [undefined, undefined, undefined]);
});

test("an outage, an interrupt or a /compact changes nothing", () => {
  assert.deepEqual(climb("neither", "neither", "neither"), [undefined, undefined, undefined]);
  assert.deepEqual(climb("refused", "neither", "refused", "refused"), ["nudge", undefined, "nudge", "replace"]);
});

test("the operator hears of the first replacement, and once that it's stuck", () => {
  const b = new Blocked();
  assert.deepEqual(Array.from({ length: 7 }, () => b.ended("refused")!.news), [false, false, true, false, true, false, false]);
});

// The installed claude against a fake API, as in spawn.test.ts: if an update changes how a refusal is reported, this fails.
test("a real session gets past a refusal", { timeout: 90_000 }, async (t) => {
  let refuses = (_whole: string) => false;
  const asked: string[] = [];
  const api = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    if (!req.url!.startsWith("/v1/messages") || req.url!.includes("count_tokens")) return void res.writeHead(404).end("{}");
    const j = JSON.parse(raw);
    const whole = JSON.stringify(j.messages);
    // Claude Code's own small jobs (a title for the session) have no tools, and aren't the conversation
    const main = !!j.tools?.length;
    if (main) asked.push(whole);
    const no = main && refuses(whole);
    const ev = (type: string, d: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...d })}\n\n`);
    res.writeHead(200, { "content-type": "text/event-stream" });
    ev("message_start", { message: { id: `msg_${Math.random().toString(36).slice(2)}`, type: "message", role: "assistant", model: j.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } });
    if (!no) (ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } }), ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: "[OK]" } }), ev("content_block_stop", { index: 0 }));
    ev("message_delta", { delta: { stop_reason: no ? "refusal" : "end_turn", stop_sequence: null, ...(no && { stop_details: { type: "refusal", category: "cyber", explanation: "x" } }) }, usage: { output_tokens: 1 } });
    ev("message_stop", {});
    res.end();
  });
  await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
  t.after(() => (api.close(), setTimeout(() => process.exit(), 500).unref()));
  process.env.FAKE_KEY = "fake-key";
  const root = mkdtempSync(`${tmpdir()}/blocked-test-`);
  writeFileSync(`${root}/prompt.md`, "You are a test.");
  configure({
    isStaff: () => false,
    operator: "x",
    handed: [],
    routes: { fake: { url: `http://127.0.0.1:${(api.address() as AddressInfo).port}`, key: "FAKE_KEY" } },
    rules: { hardDeny: [], judged: [], allow: () => [], softDeny: [], strictHosts: [], denyRead: () => [], hostsIn: "nowhere" },
  });
  const { startSession } = await import("./session.ts");
  const { mainParts } = await import("./instructions.ts");
  const { onOutage } = await import("./health.ts");
  const outages: string[] = [];
  onOutage((route) => outages.push(route));
  const said: string[] = [];
  const news: { news: string; stuck: boolean }[] = [];
  let idles = 0;
  const session = startSession([], { idle: () => idles++, say: (l) => said.push(l), limited() {}, compacting() {}, blocked: (n, stuck) => news.push({ news: n, stuck }) }, {
    name: "test", root, dirs: [], home: root, prompt: `${root}/prompt.md`, model: "fake:main",
    parts: () => mainParts({ prompt: `${root}/prompt.md`, memory: `${root}/none`, agents: `${root}/none.md` }),
    writable: [`${root}/`], compactFocus: "", environment: [], effort: "low", agents: () => ({}),
  });
  /** Sends it and waits for everything that follows from it to be over. */
  const say = async (text: string) => {
    const was = idles;
    session.send(text);
    for (const end = Date.now() + 25_000; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) if (idles > was && !session.busy()) return;
    assert.fail(`never idle after ${text}\n${said.join("\n")}\n${asked.map((a) => a.slice(-300)).join("\n")}`);
  };

  await t.test("what's refused is left behind with the old session", async () => {
    await say("TRIGGER");
    refuses = (whole) => whole.includes("TRIGGER");
    await say("hello");
    assert.equal(said.filter((l) => l.startsWith("rotating")).length, 1, said.join("\n"));
    assert(asked.some((a) => a.includes("<refused category=")), "it was nudged first");
    assert.match(asked.at(-1)!, /Your session was replaced: a safeguard \(cyber\)/);
    assert(!asked.at(-1)!.includes("TRIGGER"));
    assert.deepEqual(news.map((n) => n.stuck), [false]);
    await say("AFTER");
    assert(asked.at(-1)!.includes("AFTER"));
  });

  await t.test("refused whatever it does, it stops by itself, and the next message finds a clean session", async () => {
    refuses = () => true;
    news.length = 0;
    await say("again");
    const spent = asked.length;
    await new Promise((r) => setTimeout(r, 3000));
    assert.equal(asked.length, spent, "nothing more was asked");
    assert.deepEqual(news.map((n) => n.stuck), [false, true]);
    refuses = () => false;
    await say("BACK");
    assert.match(asked.at(-1)!, /Your session was replaced[\s\S]*BACK/);
    assert(!asked.at(-1)!.includes("again\""), "without what came before");
  });

  assert.deepEqual(outages, [], "a refusal isn't an outage");
});
