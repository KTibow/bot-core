// A real session (the installed claude, the spawn mod, the router) against a fake API, so nothing is spent and no login is
// needed. If a Claude Code update breaks how agents are started or routed, this is what fails. node --test (from core/)
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { configure } from "./config.ts";

type Seen = { model: string; key?: string; tools: string[]; spawn?: string; system: string; agent: boolean; text: string };
const seen: Seen[] = [];
type Call = { tool: string; input: object };
type Reply = string | Call | Call[];
/** ms a model takes to answer */
let slow: Record<string, number> = {};
/** tokens of context a model says it was sent */
let size: Record<string, number> = {};
/** What the fake model says, from the model asked for and the conversation so far. */
let script: (model: string, last: string, whole: string) => Reply = () => "[OK]";

const api = createServer(async (req, res) => {
  let raw = "";
  for await (const c of req) raw += c;
  const j = JSON.parse(raw || "{}");
  if (!req.url!.startsWith("/v1/messages") || req.url!.includes("count_tokens")) return void res.writeHead(404).end("{}");
  const whole = JSON.stringify(j.messages);
  // all that came since its last reply: a message sent mid-turn follows the tool's result, with the role "system"
  const last = JSON.stringify(j.messages.slice(j.messages.findLastIndex((m: { role: string }) => m.role === "assistant") + 1));
  const tools = (j.tools ?? []).map((t: { name: string }) => t.name) as string[];
  seen.push({ model: j.model, key: req.headers.authorization, tools, spawn: j.tools?.find((t: { name: string }) => /spawn/.test(t.name))?.description, system: JSON.stringify(j.system), agent: !!req.headers["x-claude-code-agent-id"], text: whole });
  // auto mode's judge lets everything through
  const judge = /security monitor|<block>/.test(JSON.stringify(j.system));
  if (judge && !j.stream)
    return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "msg_judge", type: "message", role: "assistant", model: j.model, content: [{ type: "text", text: "<severity>0</severity><block>no</block>" }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }));
  const say = judge ? "<severity>0</severity><block>no</block>" : tools.length ? script(j.model, last, whole) : "ok";
  // a helper's last words, under auto mode, go through the handback tool
  const calls = typeof say !== "string" ? [say].flat() : !judge && tools.includes("SubagentHandback") ? [{ tool: "SubagentHandback", input: { message: say } }] : [];
  if (slow[j.model]) await new Promise((r) => setTimeout(r, slow[j.model]));
  const ev = (type: string, d: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...d })}\n\n`);
  res.writeHead(200, { "content-type": "text/event-stream" });
  const id = Math.random().toString(36).slice(2);
  ev("message_start", { message: { id: `msg_${id}`, type: "message", role: "assistant", model: j.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: size[j.model] ?? 1, output_tokens: 1 } } });
  const block = (index: number, content_block: object, delta: object) => (ev("content_block_start", { index, content_block }), ev("content_block_delta", { index, delta }), ev("content_block_stop", { index }));
  if (typeof say === "string") block(0, { type: "text", text: "" }, { type: "text_delta", text: say });
  calls.forEach((c, i) => block(i, { type: "tool_use", id: `toolu_${id}${i}`, name: tools.find((t) => t === c.tool || t.endsWith(`__${c.tool}`)) ?? c.tool, input: {} }, { type: "input_json_delta", partial_json: JSON.stringify(c.input) }));
  ev("message_delta", { delta: { stop_reason: calls.length ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } });
  ev("message_stop", {});
  res.end();
});

const until = async (what: string, ok: () => unknown, ms = 25_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) if (ok()) return;
  assert.fail(`never happened: ${what}\n${seen.map((s) => `${s.model} ${s.agent ? "(agent) " : ""}${s.text.slice(-300)}`).join("\n")}\n${said.join("\n")}`);
};
const said: string[] = [];

test("spawn", { timeout: 240_000 }, async (t) => {
  await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
  process.env.FAKE_KEY = "fake-key";
  const root = mkdtempSync(`${tmpdir()}/spawn-test-`);
  writeFileSync(`${root}/prompt.md`, "You are a test.");
  // strict mode won't start without the sandbox's programs. Nothing here runs a shell command, so a machine (or a bot's own
  // sandbox) without them can still run this
  mkdirSync(`${root}/bin`);
  for (const bin of ["bwrap", "socat"]) writeFileSync(`${root}/bin/${bin}`, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  process.env.PATH = `${root}/bin:${process.env.PATH}`;
  configure({
    isStaff: () => false,
    operator: "x",
    handed: [],
    routes: { fake: { url: `http://127.0.0.1:${(api.address() as AddressInfo).port}`, key: "FAKE_KEY" } },
    models: { "fake:cheap": "quick jobs" },
    rules: { hardDeny: [], judged: [], allow: () => [], softDeny: [], strictHosts: [], denyRead: () => [], hostsIn: "nowhere" },
  });
  const { startSession } = await import("./session.ts");
  const { mainParts } = await import("./instructions.ts");
  const start = (other: { home?: string; mods?: string[] } = {}) => startSession([], { idle() {}, say: (l) => said.push(l), limited() {}, compacting() {} }, {
    name: "test", root, dirs: [], home: other.home ?? root, prompt: `${root}/prompt.md`, model: "fake:main",
    parts: () => mainParts({ prompt: `${root}/prompt.md`, memory: `${root}/none`, agents: `${root}/none.md` }),
    writable: [`${root}/`], compactFocus: "", environment: [], effort: "low",
    agents: () => ({ digger: { description: "digs", prompt: "You dig.", model: "fake:digger-default", tools: ["Read"] } }),
  }, other.mods);
  const session = start();
  t.after(() => (api.close(), setTimeout(() => process.exit(), 500).unref()));
  /** Sends `go`; the main thread answers it with one spawn call, then [OK]. */
  const ask = (go: string, input: object, rest: typeof script = () => "done") => {
    let spawned = false; // `go` may come in with a tool's result, when the last test's report is still being read
    script = (model, last, whole) => (model === "main" ? (last.includes(go) && !spawned ? ((spawned = true), { tool: "spawn", input }) : "[OK]") : rest(model, last, whole));
    seen.length = 0;
    session.send(go);
  };

  await t.test("a spawned agent runs on the model named, and reports back", async () => {
    ask("GO-1", { prompt: "TASK-1", title: "a job", model: "fake:cheap" }, () => "REPORT-1");
    await until("the report reaching the main thread", () => seen.some((s) => s.model === "main" && s.text.includes("REPORT-1")));
    const main = seen.find((s) => s.model === "main")!;
    assert(seen.some((s) => s.model === "cheap" && s.agent && s.text.includes("TASK-1")));
    assert(seen.every((s) => s.key === "Bearer fake-key"));
    assert(!main.tools.includes("Agent"), "Agent is hidden");
    assert.equal(main.tools.filter((x) => /spawn/.test(x)).length, 1);
    assert.match(main.spawn!, /fake:main \(yours\)[\s\S]*fake:cheap: quick jobs[\s\S]*digger \(on fake:digger-default by default\)/);
    assert.match(main.system, /Changing yourself/);
  });

  await t.test("any id on a route it has, listed or not", async () => {
    ask("GO-2", { prompt: "TASK-2", title: "a job", model: "fake:vendor/never-listed" });
    await until("the agent", () => seen.some((s) => s.model === "vendor/never-listed" && s.agent));
  });

  await t.test("a type has its own default, and a call can override it", async () => {
    ask("GO-3", { prompt: "TASK-3", title: "dig", agent: "digger" });
    await until("the default", () => seen.some((s) => s.model === "digger-default" && s.system.includes("You dig.")));
    ask("GO-4", { prompt: "TASK-4", title: "dig", agent: "digger", model: "fake:cheap" });
    await until("the override", () => seen.some((s) => s.model === "cheap" && s.system.includes("You dig.")));
  });

  await t.test("with no model it runs on the main one", async () => {
    script = (_m, last) => (last.includes("GO-5") && !last.includes("tool_result") ? { tool: "spawn", input: { prompt: "TASK-5", title: "a job" } } : "[OK]");
    seen.length = 0;
    session.send("GO-5");
    await until("the agent", () => seen.some((s) => s.model === "main" && s.agent && s.text.includes("TASK-5")));
  });

  await t.test("an agent's own agents run side by side, and it has their reports before it goes on", async () => {
    const inner = (n: number) => ({ tool: "spawn", input: { prompt: `TASK-6-${n}`, title: "inner", model: `fake:inner${n}` } });
    ask("GO-6", { prompt: "TASK-6", title: "outer", model: "fake:outer" }, (model, _last, whole) =>
      model === "outer" ? (whole.includes("tool_result") ? "OUTER-REPORT" : [inner(1), inner(2)]) : `REPORT-${model}`);
    slow = { inner1: Number(process.env.SLOW_MS ?? 1500), inner2: Number(process.env.SLOW_MS ?? 1500) };
    const start = Date.now();
    await until("the outer report", () => seen.some((s) => s.model === "main" && s.text.includes("OUTER-REPORT")), 120_000);
    const after = seen.filter((s) => s.model === "outer").at(-1)!;
    assert(after.text.includes("REPORT-inner1") && after.text.includes("REPORT-inner2"));
    assert(Date.now() - start < 2 * slow.inner1, "side by side");
    slow = {};
  });

  await t.test("a finished agent picked up again keeps its model", async () => {
    ask("GO-7", { prompt: "TASK-7", title: "a job", name: "helper", model: "fake:kept" }, () => "REPORT-7");
    await until("the report", () => seen.some((s) => s.model === "main" && s.text.includes("REPORT-7")));
    await until("idle", () => !session.busy());
    script = (model, last) => (model === "main" && last.includes("GO-8") && !last.includes("tool_result") ? { tool: "SendMessage", input: { to: "helper", summary: "more", message: "MORE-8" } } : "[OK]");
    seen.length = 0;
    session.send("GO-8");
    await until("the follow-up", () => seen.some((s) => s.agent && s.text.includes("MORE-8")));
    assert.equal(seen.find((s) => s.agent && s.text.includes("MORE-8"))!.model, "kept");
  });

  await t.test("a helper has the same 300k window as the main agent, not Claude Code's 200k for a model it doesn't know", async () => {
    for (const [go, model, tokens, compacts] of [["GO-17", "under", 240_000, false], ["GO-18", "over", 290_000, true]] as const) {
      size = { [model]: tokens };
      ask(go, { prompt: `TASK-${go}`, title: "a long job", model: `fake:${model}` }, (_m, _last, whole) =>
        whole.includes("tool_result") || !whole.includes(`TASK-${go}`) ? `REPORT-${model}` : { tool: "Read", input: { file_path: `${root}/prompt.md` } });
      await until(`${model}: its report`, () => seen.some((s) => s.model === "main" && s.text.includes(`REPORT-${model}`)));
      assert.equal(seen.some((s) => s.model === model && /summary/i.test(s.text)), compacts, `${tokens} tokens`);
      await until("idle", () => !session.busy());
    }
    size = {};
  });

  await t.test("a fork starts with the conversation so far, on the main model", async () => {
    ask("GO-16", { prompt: "TASK-16", title: "musing", agent: "fork" });
    // the fork runs on "main" too, so it's told apart by its directive
    const main = script;
    script = (model, last, whole) => (last.includes("Your directive: TASK-16") ? "FORK-REPORT" : main(model, last, whole));
    await until("the fork", () => seen.some((s) => s.agent && s.text.includes("TASK-16")));
    const f = seen.find((s) => s.agent && s.text.includes("TASK-16"))!;
    assert.equal(f.model, "main");
    assert(f.text.includes("GO-1"), "it has the earlier conversation");
    await until("its report", () => seen.some((s) => s.model === "main" && !s.agent && s.text.includes("FORK-REPORT")));
  });

  await t.test("a wrong name is refused with the right ones", async () => {
    for (const [go, model, why] of [["GO-9", "opus", /isn't a full model name[\s\S]*fake:cheap/], ["GO-10", "claude-opus-5-5", /isn't set up for/], ["GO-11", "nope:x", /isn't set up for/]] as const) {
      ask(go, { prompt: "TASK", title: "a job", model });
      await until(`refusing ${model}`, () => seen.some((s) => s.model === "main" && why.test(s.text)));
      assert(!seen.some((s) => s.agent));
      await until("idle", () => !session.busy());
    }
  });

  await t.test("a message during a turn that a report started joins that turn", async () => {
    await until("idle", () => !session.busy());
    slow = { cheap: 1500, main: 700 };
    let looked = 0;
    // the report's own turn reads a file, so it has a tool boundary for the message to come in at
    script = (model, last) => (model !== "main" ? "REPORT-20" : last.includes("GO-20") && !last.includes("tool_result") ? { tool: "spawn", input: { prompt: "TASK-20", title: "a job", model: "fake:cheap" } }
      : last.includes("REPORT-20") && !looked++ ? { tool: "Read", input: { file_path: `${root}/prompt.md` } } : "[OK]");
    seen.length = 0;
    session.send("GO-20");
    const mains = () => seen.filter((s) => s.model === "main" && s.tools.length);
    await until("the report's turn", () => mains().some((s) => s.text.includes("REPORT-20")));
    const before = mains().length;
    session.send("GO-21");
    await until("the message", () => mains().some((s) => s.text.includes("GO-21")));
    assert.equal(mains().findIndex((s) => s.text.includes("GO-21")), before, "with the tool's result, not after the turn");
    slow = {};
  });

  await t.test("after a compaction the prompt is the current one, once, and a helper at work survives it", async () => {
    slow = { slowpoke: 4000 };
    ask("GO-12", { prompt: "TASK-12", title: "slow job", model: "fake:slowpoke" }, () => "REPORT-12");
    await until("the helper starting", () => seen.some((s) => s.model === "slowpoke"));
    await until("idle", () => !session.busy());
    writeFileSync(`${root}/prompt.md`, "You are a test, REVISED.");
    session.compact();
    await until("the compaction", () => said.some((l) => l.startsWith("compacted")));
    await until("idle", () => !session.busy());
    seen.length = 0;
    session.send("GO-13");
    const last = () => seen.find((s) => s.model === "main" && s.text.includes("GO-13"));
    await until("the next turn", last);
    const all = last()!.system + last()!.text;
    assert.equal(all.split("You are a test, REVISED.").length - 1, 1, "the new prompt is there once");
    assert(!all.includes("You are a test.\\n"), "the old one is gone");
    assert(!last()!.text.includes("<instructions-changed>"), "and isn't sent as a message");
    await until("the helper's report", () => seen.some((s) => s.model === "main" && s.text.includes("REPORT-12")));
    assert(!said.some((l) => l.includes("without its instructions")), said.join("\n"));
    slow = {};
  });

  await t.test("a restart that resumes the session has the prompt of now", async () => {
    await until("idle", () => !session.busy());
    writeFileSync(`${root}/prompt.md`, "You are a test, AFTER RESTART.");
    const again = start();
    seen.length = 0;
    script = () => "[OK]";
    again.send("GO-14");
    const last = () => seen.find((s) => s.model === "main" && s.text.includes("GO-14"));
    await until("its turn", last);
    assert(last()!.text.includes("GO-13"), "it resumed");
    const all = last()!.system + last()!.text;
    assert(all.includes("AFTER RESTART."), "the new prompt reached it");
assert(last()!.text.includes("<instructions-changed>"), "as a message, until a compaction puts it in the prompt");
  });

  await t.test("if prompt/ doesn't load, nothing runs until the instructions are in another way", async () => {
    const home = `${root}/broken`;
    mkdirSync(home);
    const mod = `${import.meta.dirname}/prompt`;
    const broken = start({ home, mods: ["spawn"] });
    let tried = 0;
    script = (_m, last) => (last.includes("GO-15") && !last.includes("tool_result") && !tried++ ? { tool: "Read", input: { file_path: `${mod}/hooks/hooks.json` } } : "[OK]");
    seen.length = 0;
    broken.send("GO-15");
    await until("noticing", () => said.some((l) => l.includes("without its instructions")));
    assert(!seen.some((s) => s.text.includes("register.ts")), "the tool didn't run");
    await until("the new session", () => seen.some((s) => s.system.includes("AFTER RESTART.") && s.text.includes("started without your instructions")));
  });

  const log = readFileSync(`${root}/logs/${new Date().toISOString().slice(0, 10)}.jsonl`, "utf8");
  assert.match(log, /"call":"[^"]*spawn"/);
});
