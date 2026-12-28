// node --test (from core/)
import assert from "node:assert/strict";
import { test } from "node:test";
import { configure } from "./config.ts";
import { forward, mainModel, parse, plan, withoutClaude, type ModelTraffic } from "./models.ts";

configure({ isStaff: () => false, operator: "x", handed: [], rules: {} as never });
const all = { hub: { url: "https://hub.test", key: "HUB_KEY" } };
const keys = { HUB_KEY: "hub-secret" };
const login = { authorization: "Bearer sk-ant-oat-mine", "anthropic-beta": "oauth-2025-04-20,tools-1", host: "127.0.0.1", "x-app": "cli" };
const body = (model: string) => Buffer.from(JSON.stringify({ model, messages: [], metadata: { user_id: JSON.stringify({ device_id: "d", account_uuid: "me", session_id: "s" }) } }));

test("names", () => {
  assert.deepEqual(parse("claude-opus-5-5"), { route: "claude", id: "claude-opus-5-5" });
  assert.deepEqual(parse("inferhub:zai/glm-5.4"), { route: "inferhub", id: "zai/glm-5.4" });
  assert.deepEqual(parse("deepseek-v4.1-flash-1214"), { route: "inferhub", id: "deepseek-v4.1-flash-1214" }, "as recorded before routes had names");
});

test("a unit from before routes had names still means the same", () => {
  const { ANTHROPIC_BASE_URL: url, AGENT_MODEL: model } = process.env;
  process.env.ANTHROPIC_BASE_URL = "https://api.inferhub.dev";
  process.env.AGENT_MODEL = "deepseek-x";
  assert.equal(mainModel(), "inferhub:deepseek-x");
  assert.equal(mainModel("claude-opus-5-5"), "claude-opus-5-5");
  delete process.env.ANTHROPIC_BASE_URL;
  delete process.env.AGENT_MODEL;
  assert.equal(mainModel(), "claude-opus-5-6");
  if (url) process.env.ANTHROPIC_BASE_URL = url;
  if (model) process.env.AGENT_MODEL = model;
});

test("anything that isn't Claude makes the session strict", () => {
  assert.equal(plan("claude-opus-5-5", { "claude-sonnet-5-5": "" }).strict, false);
  assert.equal(plan("claude-opus-5-5", { "hub:a": "" }).strict, true);
  assert.equal(plan("claude-opus-5-5", {}, ["hub:a"]).strict, true);
  assert.equal(plan("claude-opus-5-5", {}, ["inherit", "opus", undefined]).strict, false);
  const mixed = withoutClaude(plan("hub:a", { "claude-opus-5-5": "x", "hub:b": "y" }));
  assert.deepEqual(mixed, { main: "hub:a", models: { "hub:a": "", "hub:b": "y" }, routes: ["hub"], strict: true });
});

test("Claude's requests pass through untouched", () => {
  const sent = body("claude-opus-5-5");
  const up = forward("/v1/messages?beta=true", login, sent, all, keys);
  assert(typeof up === "object");
  assert.equal(up.url, "https://api.anthropic.com/v1/messages?beta=true");
  assert.equal(up.body, sent);
  assert.equal(up.headers.authorization, login.authorization);
  assert.equal(up.headers["anthropic-beta"], login["anthropic-beta"]);
});

test("the Claude login and account never reach another API", () => {
  const up = forward("/v1/messages", { ...login, "x-api-key": "sk-ant-api", cookie: "c" }, body("hub:zai/glm"), all, keys);
  assert(typeof up === "object");
  assert.equal(up.url, "https://hub.test/v1/messages");
  assert.equal(up.headers.authorization, "Bearer hub-secret");
  assert.equal(up.headers["anthropic-beta"], "tools-1");
  assert.doesNotMatch(JSON.stringify(up.headers) + up.body, /sk-ant|"me"|account_uuid|cookie/);
  assert.equal(JSON.parse(up.body.toString()).model, "zai/glm");
});

test("with no Claude login, a Claude name becomes the session's own model, never Claude on another API", () => {
  for (const name of ["claude-haiku-5-5", "claude-sonnet-5"]) {
    const up = forward("/v1/messages", { authorization: "Bearer no-claude-login:hub:zai/glm" }, body(name), all, keys);
    assert(typeof up === "object");
    assert.equal(up.url, "https://hub.test/v1/messages");
    assert.equal(up.headers.authorization, "Bearer hub-secret");
    assert.equal(JSON.parse(up.body.toString()).model, "zai/glm");
  }
});

test("auto mode's own check goes to the judge model, not Claude on the login", () => {
  const judge = (extra: object) => Buffer.from(JSON.stringify({ model: "claude-sonnet-5", max_tokens: 64, system: [{ type: "text", text: "You are a security monitor for autonomous AI coding agents.\n\n## Context" }], messages: [{ role: "user", content: "x" }], ...extra }));
  configure({ isStaff: () => false, operator: "x", handed: [], rules: {} as never, judge: "hub:fast" });
  try {
    const up = forward("/v1/messages", login, judge({}), all, keys);
    assert(typeof up === "object");
    assert.equal(up.url, "https://hub.test/v1/messages");
    assert.equal(up.headers.authorization, "Bearer hub-secret");
    assert.equal(JSON.parse(up.body.toString()).model, "fast");
    // marked, so that when the judge model fails the check goes back to Claude
    assert.equal(up.info.judged, true);
    const back = forward("/v1/messages", login, judge({}), all, keys, false);
    assert(typeof back === "object");
    assert.equal(back.route, "claude");
    assert.equal(JSON.parse(back.body.toString()).model, "claude-sonnet-5-6");
    assert.equal(back.info.judged, undefined);
    // the session's own turns stay on Claude
    for (const own of [body("claude-sonnet-5"), judge({ stream: true, tools: [{ name: "Bash" }] })]) assert.equal((forward("/v1/messages", login, own, all, keys) as { route: string }).route, "claude");
    // with no key for the judge's route, it stays where it was rather than failing
    assert.equal((forward("/v1/messages", login, judge({}), all, {}) as { route: string }).route, "claude");
  } finally {
    configure({ isStaff: () => false, operator: "x", handed: [], rules: {} as never });
  }
});

test("the request is logged without its text", () => {
  const up = forward("/v1/messages", login, Buffer.from(JSON.stringify({ model: "hub:a", max_tokens: 9, system: "SYSTEM SECRET", tools: [{ name: "Bash", description: "TOOL SECRET" }], messages: [{ role: "user", content: "PROMPT SECRET" }] })), all, keys);
  assert(typeof up === "object");
  const r = up.info.request!;
  assert.deepEqual(r.body.tools, ["Bash"]);
  assert.equal(r.body.messages, 1);
  assert.equal(r.body.max_tokens, 9);
  assert.equal(r.headers["x-app"], "cli");
  assert.doesNotMatch(JSON.stringify(r), /SECRET|sk-ant/);
});

test("what can't be routed says why", () => {
  assert.match(String(forward("/v1/messages", {}, body("nope:a"), all, keys)), /no route called nope/);
  assert.match(String(forward("/v1/messages", {}, body("constructor:a"), all, keys)), /no route called constructor/);
  assert.match(String(forward("/v1/messages", {}, body("hub:a"), all, {})), /HUB_KEY isn't set/);
  assert.match(String(forward("/v1/messages", {}, Buffer.from("x"), all, keys)), /isn't JSON/);
});

test("an API refusing the key or wanting money is an outage of that route", async () => {
  const { createServer } = await import("node:http");
  const { onOutage } = await import("./health.ts");
  const { router } = await import("./models.ts");
  const hub = createServer((_q, s) => void s.writeHead(402, { "content-type": "application/json" }).end('{"error":"balance too low"}'));
  await new Promise<void>((ok) => hub.listen(0, "127.0.0.1", ok));
  configure({ isStaff: () => false, operator: "x", handed: [], rules: {} as never, routes: { hub: { url: `http://127.0.0.1:${(hub.address() as { port: number }).port}`, key: "HUB_KEY" } } });
  process.env.HUB_KEY = "k";
  const heard: string[] = [];
  onOutage((route, now) => heard.push(`${route} ${now?.what}`));
  const r = await fetch(`${await router()}/v1/messages`, { method: "POST", body: body("hub:a") });
  assert.equal(r.status, 402);
  assert.equal((await r.json()).error, "balance too low");
  assert.deepEqual(heard, [`hub HTTP 402 from 127.0.0.1:${(hub.address() as { port: number }).port}`]);
  assert.equal((await fetch(`${(await router()).replace(/\/[^/]+$/, "/wrong")}/v1/messages`, { method: "POST", body: body("hub:a") })).status, 404, "the secret path guards the keys");
  hub.close();
});

test("the router logs request and response metadata, never answer text", async (t) => {
  const { createServer } = await import("node:http");
  const heard: ModelTraffic[] = [];
  const hub = createServer((_q, s) => {
    s.writeHead(200, { "content-type": "text/event-stream", "x-inferhub-billing": "0.00123", "request-id": "req_1" });
    const ev = (type: string, d: object) => s.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...d })}\n\n`);
    ev("message_start", {
      message: { id: "msg_1", type: "message", role: "assistant", model: "a", content: [], usage: { input_tokens: 12, output_tokens: 1, cache_read_input_tokens: 3 }, billing: { cost_usd: 0.00123 } },
    });
    ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: "SECRET ANSWER" } });
    ev("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5, billing_cost_usd: 0.00456 } });
    ev("message_stop", {});
    s.end();
  });
  await new Promise<void>((ok) => hub.listen(0, "127.0.0.1", ok));
  t.after(() => hub.close());
  configure({
    isStaff: () => false, operator: "x", handed: [], rules: {} as never,
    routes: { hub: { url: `http://127.0.0.1:${(hub.address() as { port: number }).port}`, key: "HUB_KEY" } },
    onModelTraffic: (e) => heard.push(e),
  });
  const { router } = await import("./models.ts");
  const r = await fetch(`${await router()}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-claude-code-agent-id": "agent-123" },
    body: JSON.stringify({ model: "hub:a", stream: true, metadata: { user_id: JSON.stringify({ session_id: "sess-1", device_id: "dev" }) }, messages: [{ role: "user", content: "PROMPT SECRET" }] }),
  });
  assert((await r.text()).includes("SECRET ANSWER"));
  assert.equal(heard.length, 1);
  const e = heard[0];
  assert.equal(e.model, "a");
  assert.equal(e.route, "hub");
  assert.equal(e.session, "sess-1");
  assert.equal(e.agent, "agent-123");
  assert.equal(e.status, 200);
  assert.equal(e.headers?.["x-inferhub-billing"], "0.00123");
  assert.match(JSON.stringify(e.response), /billing_cost_usd/);
  assert.match(JSON.stringify(e.response), /cache_read_input_tokens/);
  assert.doesNotMatch(JSON.stringify(e), /SECRET ANSWER|PROMPT SECRET/);
  hub.close();
});

test("a compressed answer's metadata is read too (Anthropic gzips its stream)", async (t) => {
  const { createServer } = await import("node:http");
  const { gzipSync } = await import("node:zlib");
  const heard: ModelTraffic[] = [];
  const sse = [
    { type: "message_start", message: { id: "msg_z", type: "message", role: "assistant", model: "a", content: [], usage: { input_tokens: 7, output_tokens: 1 } } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "SECRET ANSWER" } },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 42 } },
  ].map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
  const hub = createServer((_q, s) => {
    s.writeHead(200, { "content-type": "text/event-stream", "content-encoding": "gzip" });
    s.end(gzipSync(sse));
  });
  await new Promise<void>((ok) => hub.listen(0, "127.0.0.1", ok));
  t.after(() => hub.close());
  configure({
    isStaff: () => false, operator: "x", handed: [], rules: {} as never,
    routes: { hub: { url: `http://127.0.0.1:${(hub.address() as { port: number }).port}`, key: "HUB_KEY" } },
    onModelTraffic: (e) => heard.push(e),
  });
  process.env.HUB_KEY = "k";
  const { router } = await import("./models.ts");
  const r = await fetch(`${await router()}/v1/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "hub:a", stream: true, messages: [] }) });
  assert((await r.text()).includes("SECRET ANSWER"), "the client still gets the answer, decompressed by fetch");
  for (let i = 0; i < 50 && !heard.length; i++) await new Promise((ok) => setTimeout(ok, 10));
  assert.equal(heard.length, 1);
  assert.match(JSON.stringify(heard[0].response), /"output_tokens":42/);
  assert.doesNotMatch(JSON.stringify(heard[0]), /SECRET ANSWER/);
});

test("a model over its price cap hands the request to the next one", async () => {
  const { createServer } = await import("node:http");
  const { router } = await import("./models.ts");
  const asked: [string, unknown, unknown][] = [];
  const api = createServer(async (req, res) => {
    let b = "";
    for await (const c of req) b += c;
    const { model, messages } = JSON.parse(b);
    asked.push([model, req.headers["x-max-input-price"], messages]);
    const status = { dear: 422, full: 503 }[model as string] ?? 200;
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ model }));
  });
  await new Promise<void>((ok) => api.listen(0, "127.0.0.1", ok));
  process.env.HUB_KEY = "hub-secret";
  configure({ isStaff: () => false, operator: "x", handed: [], rules: {} as never,
    routes: { hub: { url: `http://127.0.0.1:${(api.address() as { port: number }).port}`, key: "HUB_KEY" } },
    caps: { "hub:dear": { in: 0.02, out: 0.1, then: "hub:full" }, "hub:full": { in: 0.2, out: 1, then: "hub:plain" } } });
  const ask = async (model: string) => {
    const r = await fetch(`${await router()}/v1/messages`, { method: "POST", body: JSON.stringify({ model, messages: ["m"] }) });
    return [r.status, (await r.json()).model];
  };
  assert.deepEqual(await ask("hub:dear"), [200, "plain"]);
  assert.deepEqual(asked, [["dear", "0.02", ["m"]], ["full", "0.2", ["m"]], ["plain", undefined, ["m"]]]);
  assert.deepEqual(await ask("hub:plain"), [200, "plain"]);
  api.close();
});

test("a check the judge model can't make goes back to Claude, whatever went wrong, a filter's 400 included", async () => {
  const { createServer } = await import("node:http");
  const { router } = await import("./models.ts");
  const heard: ModelTraffic[] = [];
  const api = createServer((_q, res) => void res.writeHead(400, { "content-type": "application/json" }).end('{"error":{"message":"Input text data may contain inappropriate content."}}'));
  await new Promise<void>((ok) => api.listen(0, "127.0.0.1", ok));
  process.env.HUB_KEY = "hub-secret";
  configure({ isStaff: () => false, operator: "x", handed: [], rules: {} as never, judge: "hub:fast", onModelTraffic: (e) => heard.push(e),
    routes: { hub: { url: `http://127.0.0.1:${(api.address() as { port: number }).port}`, key: "HUB_KEY" } } });
  // Claude's own answer isn't this test's: only that it was asked
  await fetch(`${await router()}/v1/messages`, { method: "POST", signal: AbortSignal.timeout(15_000), body: JSON.stringify({ model: "claude-sonnet-5", max_tokens: 64, system: "You are a security monitor for autonomous AI coding agents.", messages: [] }) }).catch(() => {});
  assert.match(heard[0]?.error ?? "", /couldn't check it .*went to claude:claude-sonnet-5-6/);
  api.close();
});

test("a conversation a capped model's filter stops goes on with the next model, and stays off the first", async () => {
  const { createServer } = await import("node:http");
  const { router } = await import("./models.ts");
  let asked: string[] = [];
  const api = createServer(async (req, res) => {
    let b = "";
    for await (const c of req) b += c;
    const { model, messages } = JSON.parse(b);
    asked.push(model);
    const bad = model === "gpt" && { abuse: "cyber_policy: flagged", broken: "messages: too short" }[messages[0] as string];
    res.writeHead(bad ? 400 : 200, { "content-type": "application/json" }).end(JSON.stringify(bad ? { error: { message: bad } } : { model }));
  });
  await new Promise<void>((ok) => api.listen(0, "127.0.0.1", ok));
  process.env.HUB_KEY = "hub-secret";
  configure({ isStaff: () => false, operator: "x", handed: [], rules: {} as never,
    routes: { hub: { url: `http://127.0.0.1:${(api.address() as { port: number }).port}`, key: "HUB_KEY" } },
    caps: { "hub:gpt": { in: 1, out: 1, then: "hub:plain" } } });
  const ask = async (session: string, message: string) => {
    asked = [];
    const r = await fetch(`${await router()}/v1/messages`, { method: "POST", body: JSON.stringify({ model: "hub:gpt", messages: [message], metadata: { user_id: JSON.stringify({ session_id: session }) } }) });
    return [r.status, (await r.text()).slice(0, 60), asked.join()];
  };
  assert.deepEqual(await ask("a", "abuse"), [200, '{"model":"plain"}', "gpt,plain"]);
  assert.deepEqual(await ask("a", "hello"), [200, '{"model":"plain"}', "plain"], "the same conversation doesn't go back");
  assert.deepEqual(await ask("b", "hello"), [200, '{"model":"gpt"}', "gpt"], "another one does");
  assert.deepEqual(await ask("b", "broken"), [400, '{"error":{"message":"messages: too short"}}', "gpt"], "a bad request is still an error");
  api.close();
});

test("a host's error returned as text is cut off, so the retry goes to the next model", async () => {
  const { createServer } = await import("node:http");
  const { router } = await import("./models.ts");
  const api = createServer(async (req, res) => {
    let b = "";
    for await (const c of req) b += c;
    const { model } = JSON.parse(b);
    const text = model === "gpt" ? "\n\n[Codex error: cyber_policy: This content was flagged" : "fine";
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: {} })}\n\n`);
    setTimeout(() => res.end(`data: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text } })}\n\n`), 20);
  });
  await new Promise<void>((ok) => api.listen(0, "127.0.0.1", ok));
  process.env.HUB_KEY = "hub-secret";
  configure({ isStaff: () => false, operator: "x", handed: [], rules: {} as never,
    routes: { hub: { url: `http://127.0.0.1:${(api.address() as { port: number }).port}`, key: "HUB_KEY" } },
    caps: { "hub:gpt": { in: 1, out: 1, then: "hub:plain" } } });
  const ask = async () =>
    (await fetch(`${await router()}/v1/messages`, { method: "POST", body: JSON.stringify({ model: "hub:gpt", stream: true, metadata: { user_id: JSON.stringify({ session_id: "cut" }) } }) })).text();
  await assert.rejects(ask());
  assert.match(await ask(), /fine/);
  api.close();
});

test("a model that hears gets the sound of a file Read refused", async () => {
  const { createServer } = await import("node:http");
  const { mkdtempSync, mkdirSync, symlinkSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { router } = await import("./models.ts");
  const dir = mkdtempSync(join(tmpdir(), "hear-"));
  mkdirSync(join(dir, "theirs"));
  const mp3 = Buffer.from("ID3 a recording");
  writeFileSync(join(dir, "a.mp3"), mp3);
  writeFileSync(join(dir, "theirs/b.mp3"), mp3);
  symlinkSync(join(dir, "theirs/b.mp3"), join(dir, "link.mp3"));
  writeFileSync(join(dir, "notes.mp3"), "KEY=secret");
  const got: { model: string; messages: { content: { content: unknown; is_error?: boolean }[] }[]; tools: { description: string }[] }[] = [];
  const hub = createServer(async (q, s) => {
    if (q.url === "/v1/models") return void s.end(JSON.stringify({ data: [{ id: "ears", modality: "text,audio" }, { id: "liar", modality: "text,audio" }, { id: "deaf", modality: "text,image" }] }));
    const parts: Buffer[] = [];
    for await (const c of q) parts.push(c as Buffer);
    const json = JSON.parse(Buffer.concat(parts).toString());
    got.push(json);
    const no = json.model === "liar" && JSON.stringify(json).includes('"type":"audio"');
    s.writeHead(no ? 400 : 200, { "content-type": "application/json" }).end(no ? '{"error":"no audio here"}' : "{}");
  });
  await new Promise<void>((ok) => hub.listen(0, "127.0.0.1", ok));
  configure({ isStaff: () => false, operator: "x", handed: [], rules: {} as never, fence: [join(dir, "theirs")], routes: { inferhub: { url: `http://127.0.0.1:${(hub.address() as { port: number }).port}`, key: "HUB_KEY" } } });
  process.env.HUB_KEY = "k";
  const refused = "<tool_use_error>This tool cannot read binary files. The file appears to be a binary .mp3 file.</tool_use_error>";
  let n = 0;
  const read = async (model: string, file: string, tool = "Read", said = refused) => {
    const id = `t${n++}`;
    const messages = [{ role: "user", content: "listen" }, { role: "assistant", content: [{ type: "tool_use", id, name: tool, input: { file_path: join(dir, file) } }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: said, is_error: true }] }];
    const r = await fetch(`${await router()}/v1/messages`, { method: "POST", body: JSON.stringify({ model: `inferhub:${model}`, messages, tools: [{ name: "Read", description: "Reads a file." }] }) });
    assert.equal(r.status, 200);
    return got.at(-1)!.messages[2].content[0];
  };
  assert.deepEqual(await read("ears", "a.mp3"), {
    type: "tool_result", tool_use_id: "t0",
    content: [{ type: "text", text: `The sound of ${join(dir, "a.mp3")}:` }, { type: "audio", source: { type: "base64", media_type: "audio/mpeg", data: mp3.toString("base64") } }],
  });
  assert.match(got.at(-1)!.tools[0].description, /^Reads a file\.\n- You can hear/);
  assert.equal((await read("deaf", "a.mp3")).content, refused, "one that can't hear reads the refusal");
  assert.equal(got.at(-1)!.tools[0].description, "Reads a file.");
  assert.equal((await read("ears", "a.mp3", "Other")).content, refused, "only Read's");
  assert.equal((await read("ears", "a.mp3", "Read", "Permission denied")).content, "Permission denied");
  assert.match(String((await read("ears", "link.mp3")).content), /another bot/);
  assert.match(String((await read("ears", "notes.mp3")).content), /isn't audio/);
  assert.match(String((await read("ears", "gone.mp3")).content), /ENOENT/);
  assert.equal((await read("liar", "a.mp3")).content, refused, "one that turns out not to hear gets the request without the sound");
  hub.close();
});

test("a conversation one host refuses or returns nothing for goes on with another host", async () => {
  const { createServer } = await import("node:http");
  const { DEEPSEEK, router } = await import("./models.ts");
  let asked: string[] = [];
  const heard: ModelTraffic[] = [];
  const api = createServer(async (req, res) => {
    let b = "";
    for await (const c of req) b += c;
    const { model, messages } = JSON.parse(b);
    asked.push(model);
    const bare = !model.includes("/");
    if (messages[0] === "refuse" && bare) return void res.writeHead(400, { "content-type": "application/json" }).end('{"error":{"error_class":"content_refused","message":"{\\"code\\":\\"DataInspectionFailed\\"}"}}');
    if (messages[0] === "broken") return void res.writeHead(400, { "content-type": "application/json" }).end('{"error":{"message":"messages: too short"}}');
    const ev = (o: { type: string }) => res.write(`event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`);
    res.writeHead(200, { "content-type": "text/event-stream" });
    ev({ type: "message_start", message: { content: [] } } as never);
    setTimeout(() => {
      if (!(messages[0] === "empty" && bare)) ev({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } as never), ev({ type: "content_block_delta", delta: { type: "text_delta", text: "fine" } } as never);
      ev({ type: "message_delta", delta: { stop_reason: "stop_sequence", stop_sequence: null } } as never);
      res.end();
    }, 20);
  });
  await new Promise<void>((ok) => api.listen(0, "127.0.0.1", ok));
  process.env.HUB_KEY = "hub-secret";
  configure({ isStaff: () => false, operator: "x", handed: [], rules: {} as never, onModelTraffic: (e) => heard.push(e),
    routes: { inferhub: { url: `http://127.0.0.1:${(api.address() as { port: number }).port}`, key: "HUB_KEY" } } });
  const ask = async (session: string, message: string) => {
    asked = [];
    const r = await fetch(`${await router()}/v1/messages`, { method: "POST", body: JSON.stringify({ model: DEEPSEEK, stream: true, messages: [message], metadata: { user_id: JSON.stringify({ session_id: session }) } }) });
    return [r.status, /fine/.test(await r.text()), asked.map((m) => m.split("/")[0]).join()];
  };
  const bare = DEEPSEEK.split(":")[1];
  assert.deepEqual(await ask("r", "refuse"), [200, true, `${bare},fw`]);
  assert.deepEqual(await ask("r", "hello"), [200, true, "fw"], "the same conversation doesn't go back");
  await assert.rejects(ask("e", "empty"), "cut off, so Claude Code asks again");
  assert.match(heard.at(-1)!.error ?? "", /an empty answer/);
  assert.deepEqual(await ask("e", "empty"), [200, true, "fw"]);
  assert.deepEqual(await ask("n", "hello"), [200, true, bare], "another one starts where it should");
  assert.deepEqual(await ask("n", "broken"), [400, false, bare], "a bad request is still an error");
  api.close();
});
