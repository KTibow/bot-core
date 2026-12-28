// Which model each agent runs on, and which API serves it.
//
// A model is named in one string, the same in config, in the `spawn` tool and in what the agent says:
//   claude-opus-5-6                     a Claude name is Claude on this machine's own Claude login
//   inferhub:deepseek-v4.1-flash-1214   <route>:<the id that API uses>, for anything reached with a key
// A bare name that isn't Claude's is InferHub's, as it was before routes had names: a conversation or helper recorded then
// still asks for one when it's resumed.
// So any agent, main or spawned, can run on any of them.
//
// Claude Code talks to one address per process. When a session can use more than Claude, that address is the router
// below, in this process: it reads each request's model and sends it where the name says. Requests for Claude go through
// byte for byte, with Claude Code's own login on them, which this never stores or logs. Requests for anything else have
// that login taken off and the route's key put on. A session that only uses Claude has no router and talks to Anthropic itself.

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import type { AddressInfo } from "node:net";
import { extname, isAbsolute } from "node:path";
import { promisify } from "node:util";
import * as zlib from "node:zlib";
import { config } from "./config.ts";
import { health } from "./health.ts";

/** An API that speaks Anthropic's Messages format, and the environment variable holding its key. */
export type Route = { url: string; key: string };

/** One request through the router and what came back, metadata only (never prompt or answer text). */
export type ModelTraffic = {
  at: string;
  route: string;
  model: string;
  requested?: string;
  path: string;
  session?: string;
  agent?: string;
  stream?: boolean;
  status?: number;
  ms?: number;
  headers?: Record<string, string | string[]>;
  /** what was asked, without its text: headers but the login, the body's settings, how many messages, the tools' names */
  request?: { bytes: number; headers: Record<string, string | string[]>; body: Record<string, unknown> };
  response?: unknown;
  error?: string;
  /** audio files it was given to hear */
  heard?: number;
};

const ANTHROPIC = "https://api.anthropic.com";
export const CLAUDE = "claude";
const DEFAULT = "claude-opus-5-6";

/** Every route but Claude's. ANTHROPIC_BASE_URL in a unit still says where InferHub is, as it did before routes had names. */
export const routes = (): Record<string, Route> => ({
  inferhub: { url: process.env.ANTHROPIC_BASE_URL ?? "https://api.inferhub.dev", key: "INFERHUB_KEY" },
  ...config().routes,
});

/** `inferhub:zai/glm-5.4` is route `inferhub`, id `zai/glm-5.4`; `claude-…` is Claude's; any other bare name is InferHub's. */
export function parse(model: string): { route: string; id: string } {
  const at = model.indexOf(":");
  if (at > 0) return { route: model.slice(0, at), id: model.slice(at + 1) };
  return { route: /^claude\b/.test(model) ? CLAUDE : "inferhub", id: model };
}

/** What a session with no Claude login gives Claude Code as its credential: Claude Code wants one, and the router knows by
 *  it that a Claude name asked for here (Claude Code's own small jobs, auto mode's judge, a helper recorded on Claude) means
 *  `model`, the session's own. Never the Claude name itself: another API can serve Claude too (InferHub will answer
 *  auto mode's judge as claude-sonnet-5), and a session with no Claude login is one whose content stays off Claude. */
export const noLogin = (model: string) => `no-claude-login:${model}`;

/** The model an agent's main thread runs on: its profile's, or AGENT_MODEL. In a unit that sets ANTHROPIC_BASE_URL, a
 *  bare AGENT_MODEL means that API's. */
export function mainModel(own?: string): string {
  if (own) return own;
  const model = process.env.AGENT_MODEL ?? DEFAULT;
  return process.env.ANTHROPIC_BASE_URL && !model.includes(":") ? `inferhub:${model}` : model;
}

/** What one session can run on. */
export type Plan = {
  /** the main thread's */
  main: string;
  /** every model it's told about, the main one first, with what each is for */
  models: Record<string, string>;
  /** the routes those use: a spawned agent may run on any model of these */
  routes: string[];
  /** something in it isn't Claude, so the session goes through the router, and can run without a Claude login if its main
   *  model isn't Claude either */
  strict: boolean;
};

export function plan(main: string, offered: Record<string, string> = {}, types: (string | undefined)[] = []): Plan {
  const models: Record<string, string> = { [main]: offered[main] ?? "" };
  for (const [m, what] of Object.entries(offered)) models[m] ??= what;
  // a subagent type's own default counts too; "inherit" and Claude Code's aliases aren't names of ours
  for (const m of types) if (m && (m.includes(":") || m.startsWith("claude-"))) models[m] ??= "";
  const used = [...new Set(Object.keys(models).map((m) => parse(m).route))];
  return { main, models, routes: used, strict: used.some((r) => r !== CLAUDE) };
}

/** The plan without Claude, for a machine where Claude Code isn't logged in: one model that can't answer mustn't stop the rest. */
export const withoutClaude = (p: Plan): Plan =>
  plan(p.main, Object.fromEntries(Object.entries(p.models).filter(([m]) => parse(m).route !== CLAUDE)));

export async function claudeLoggedIn(env: Record<string, string>): Promise<boolean> {
  try {
    const { stdout } = await promisify(execFile)("claude", ["auth", "status"], { env, timeout: 20_000 });
    return JSON.parse(stdout).loggedIn === true;
  } catch {
    return false;
  }
}

/** Models instances name in their `models` and `caps` (config.ts). */
export const ASTRA = "inferhub:oai/gpt-6.3-astra";
export const DEEPSEEK = "inferhub:deepseek-v4.1-flash-1214";

/** Another host for the same model, for when one's content filter refuses a conversation or it returns nothing. InferHub picks
 *  the host for a bare name itself, and doesn't try another after a refusal. */
const ALTERNATE: Record<string, string> = {
  [DEEPSEEK]: "inferhub:fw/deepseek-v4p1-flash-1214",
  "inferhub:fw/deepseek-v4p1-flash-1214": "inferhub:vtp/deepseek/deepseek-v4.1-flash-1214",
};

/** Conversations a model's content filter stopped, and until when they skip that model: what it objected to stays in the
 *  conversation, so it would refuse every request after too. */
const filtered = new Map<string, number>();
const FILTERED_MS = 60 * 60_000;
const talk = (i: Upstream["info"]) => `${i.session}/${i.agent ?? ""}/${i.route}:${i.model}`;
/** Whether an error is a content filter's, whoever's it is: InferHub names its class, some hosts only say it in words. */
export const filterSaid = (text: string) => /cyber_policy|content_policy|content_filter|flagged for possible|content_refused|DataInspectionFailed/.test(text);
const isFiltered = (status: number | undefined, text: string) => status === 400 && filterSaid(text);

// ---- the router ----------------------------------------------------------------------------------

/** Headers about one connection, not the request. */
const HOP = new Set(["host", "connection", "keep-alive", "proxy-authorization", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade", "content-length", "expect"]);
/** Whatever says who the Claude login belongs to. */
const LOGIN = new Set(["authorization", "x-api-key", "cookie"]);

export type Upstream = {
  route: string;
  url: string;
  headers: Record<string, string | string[]>;
  body: Buffer;
  info: { route: string; model: string; requested?: string; path: string; session?: string; agent?: string; stream?: boolean; request?: ModelTraffic["request"]; judged?: boolean; heard?: number };
};

/** Auto mode's own check of an action, which Claude Code makes when the session's API didn't make it on the way (another
 *  model, or an API that drops the request's `safeguards`): a security monitor's prompt and no tools. */
export const isJudge = (json: { system?: unknown; tools?: unknown; stream?: unknown }) =>
  !json.stream && !(Array.isArray(json.tools) && json.tools.length) && /security monitor for autonomous AI coding agents/.test(JSON.stringify(json.system ?? ""));

/** The request without its text, for the traffic log. */
function described(json: Record<string, unknown>, headers: IncomingHttpHeaders, bytes: number): ModelTraffic["request"] {
  const body: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(json)) {
    if (k === "messages" && Array.isArray(v)) body.messages = v.length;
    else if (k === "tools" && Array.isArray(v)) body.tools = v.map((t) => (t as { name?: unknown })?.name);
    else if (k === "system" || k === "safeguards") body[k] = `[${JSON.stringify(v).length} chars]`;
    else body[k] = scrubMeta(v);
  }
  const kept: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(headers)) if (v !== undefined && !LOGIN.has(k) && !HOP.has(k)) kept[k] = v;
  return { bytes, headers: kept, body };
}

// ---- hearing -------------------------------------------------------------------------------------
//
// Claude Code's Read refuses an audio file, since Claude can't hear. For a model that can, the refusal is replaced on the way
// out with the sound itself, so reading a recording works like reading a picture, and Read's description says it does (without
// that, a model that hears went looking for a transcriber instead). The conversation Claude Code keeps still
// has the refusal: a model that can't hear, given the same conversation, reads that.

const SOUND: Record<string, string> = { ".mp3": "audio/mpeg", ".wav": "audio/wav", ".m4a": "audio/mp4", ".ogg": "audio/ogg", ".webm": "audio/webm" };
const REFUSED = "This tool cannot read binary files";
/** Sent again with every request of the conversation, and an API takes about 32 MB, a third of it lost to base64. */
const SOUND_MAX = 15_000_000;
const SOUNDS_MAX = 20_000_000;

const HEARS = "\n- You can hear. To listen to a recording or transcribe it, Read the file first (mp3, wav, m4a, ogg, webm): it plays to you, as a picture is shown to you. No transcriber is needed.";

/** Every `route:id` that hears, by what each route's own list says it takes. */
const hearing = new Set<string>();
const asked = new Map<string, { until: number; done: Promise<void> }>();
/** Asks a route for that list, once an hour. */
function whoHears(route: string, to: Route): Promise<void> {
  const url = `${to.url.replace(/\/$/, "")}/v1/models`;
  const last = asked.get(url);
  if (last && last.until > Date.now()) return last.done;
  const now = { until: Date.now() + 60 * 60_000, done: Promise.resolve() };
  now.done = fetch(url, { signal: AbortSignal.timeout(5_000) })
    .then((r) => r.json() as Promise<{ data: { id: string; modality?: unknown }[] }>)
    .then(({ data }) => {
      for (const m of data) hearing[/\baudio\b/.test(String(m.modality ?? "")) ? "add" : "delete"](`${route}:${m.id}`);
    })
    .catch(() => void (now.until = Date.now() + 60_000));
  asked.set(url, now);
  return now.done;
}

/** Files already given, by the call that read them: the same call must carry the same sound for the rest of the conversation. */
const given = new Map<string, { type: string; data: string }>();

/** An audio file as a request carries it, or what to tell the model instead. */
function sound(path: string): { type: string; data: string } | string {
  const type = SOUND[extname(path).toLowerCase()];
  try {
    // the guard on Read goes by the path as written, and a link can point anywhere
    const real = realpathSync(path);
    if ((config().fence ?? []).some((dir) => real === dir || real.startsWith(`${dir}/`))) return "That file belongs to another bot.";
    const { size } = statSync(real);
    if (size > SOUND_MAX) return `That's ${Math.round(size / 1e6)} MB of audio, and ${SOUND_MAX / 1e6} MB is the most you can hear at once. Make a smaller copy with ffmpeg (mono mp3) or cut it into parts, and Read that.`;
    const file = readFileSync(real);
    const start = file.toString("latin1", 0, 12);
    if (!/^(ID3|RIFF....WAVE|OggS|\x1aE\xdf\xa3|....ftyp|\xff[\xe0-\xff])/s.test(start)) return "That file isn't audio, whatever its name says.";
    return { type, data: file.toString("base64") };
  } catch (e) {
    return `That file couldn't be opened (${(e as NodeJS.ErrnoException).code ?? "error"}).`;
  }
}

type Block = { type?: string; id?: string; name?: string; input?: { file_path?: unknown }; tool_use_id?: string; content?: unknown; is_error?: boolean };

/** Puts the sound where Read refused an audio file, and says how many it put. */
function hear(messages: unknown): number {
  const blocks = (Array.isArray(messages) ? messages : []).flatMap((m) => (Array.isArray(m?.content) ? (m.content as Block[]) : []));
  const read = new Map<string, string>();
  for (const b of blocks) {
    const path = b.type === "tool_use" && b.name === "Read" ? String(b.input?.file_path ?? "") : "";
    if (b.id && isAbsolute(path) && extname(path).toLowerCase() in SOUND) read.set(b.id, path);
  }
  let heard = 0;
  let room = SOUNDS_MAX;
  // the newest first: when they don't all fit, the oldest go back to words
  for (const b of blocks.reverse()) {
    const id = b.tool_use_id ?? "";
    const path = b.type === "tool_result" ? read.get(id) : undefined;
    if (!path || !JSON.stringify(b.content ?? "").includes(REFUSED)) continue;
    const s = given.get(id) ?? sound(path);
    if (typeof s !== "string") {
      given.delete(id);
      given.set(id, s);
      while (given.size > 1 && [...given.values()].reduce((n, x) => n + x.data.length, 0) > 60_000_000) given.delete(given.keys().next().value!);
    }
    const bytes = typeof s === "string" ? 0 : s.data.length * 0.75;
    if (typeof s === "string") b.content = s;
    else if (bytes > room) b.content = "You heard this file earlier; there's no room left to keep its sound here. Read it again if you need it.";
    else {
      room -= bytes;
      heard++;
      delete b.is_error;
      b.content = [
        { type: "text", text: `The sound of ${path}:` },
        { type: "audio", source: { type: "base64", media_type: s.type, data: s.data } },
      ];
    }
  }
  return heard;
}

/** Where a request goes and what it carries, or why it can't go. */
export function forward(path: string, headers: IncomingHttpHeaders, body: Buffer, all = routes(), keys: NodeJS.ProcessEnv = process.env, rejudge = true): Upstream | string {
  let json: { model?: unknown; stream?: unknown; system?: unknown; tools?: unknown; messages?: unknown; metadata?: { user_id?: unknown } };
  try {
    json = JSON.parse(body.toString("utf8"));
  } catch {
    return "the request isn't JSON";
  }
  if (typeof json?.model !== "string") return "the request names no model";
  const requested = json.model;
  let session: string | undefined;
  if (typeof json.metadata?.user_id === "string") {
    try {
      const { session_id } = JSON.parse(json.metadata.user_id);
      if (typeof session_id === "string") session = session_id;
    } catch {}
  }
  const rawAgent = headers["x-claude-code-agent-id"];
  const agent = Array.isArray(rawAgent) ? rawAgent[0] : rawAgent;
  const stream = json.stream === true;
  const request = described(json, headers, body.length);
  const info = (route: string, model: string): Upstream["info"] => ({ route, model, requested, path, ...(session && { session }), ...(agent && { agent }), stream, request, ...(judged && { judged }) });
  let { route, id } = parse(json.model);
  const fallback = String(headers.authorization ?? "").match(/^Bearer no-claude-login:(\S+)$/)?.[1];
  if (route === CLAUDE && fallback) ({ route, id } = parse(fallback));
  // Claude Code asks auto mode's check of Claude Sonnet on the login when the session's own API didn't make it. It goes to
  // the judge model instead, when there's a key for that.
  const judge = config().judge ?? DEEPSEEK;
  let judged = false;
  if (rejudge && route === CLAUDE && judge && isJudge(json)) {
    const j = parse(judge);
    if (j.route === CLAUDE || (Object.hasOwn(all, j.route) && keys[all[j.route].key])) ({ route, id } = j), (judged = j.route !== CLAUDE);
  }
  const out: Upstream["headers"] = {};
  for (const [k, v] of Object.entries(headers)) if (v !== undefined && !HOP.has(k)) out[k] = v;
  if (route === CLAUDE && !rejudge && isJudge(json)) {
    id = BACKUP_JUDGE;
    // it can't have its thinking turned off, as Claude Code's check asks, and needs room for the little it does
    const asked = { ...json, model: id, max_tokens: 4096, thinking: { type: "adaptive" }, output_config: { effort: "low" } };
    return { route, url: ANTHROPIC + path, headers: out, body: Buffer.from(JSON.stringify(asked)), info: info(route, id) };
  }
  if (route === CLAUDE) return { route, url: ANTHROPIC + path, headers: out, body, info: info(route, id) };

  const to = Object.hasOwn(all, route) ? all[route] : undefined;
  if (!to) return `there's no route called ${route} (${[CLAUDE, ...Object.keys(all)].join(", ")})`;
  const key = keys[to.key];
  if (!key) return `${to.key} isn't set, which ${route} needs`;
  for (const k of LOGIN) delete out[k];
  out.authorization = `Bearer ${key}`;
  const beta = String(out["anthropic-beta"] ?? "").split(",").map((b) => b.trim()).filter((b) => b && !b.startsWith("oauth-"));
  if (beta.length) out["anthropic-beta"] = beta.join(",");
  else delete out["anthropic-beta"];
  json.model = id;
  const cap = config().caps?.[`${route}:${id}`];
  if (cap) Object.assign(out, { "x-max-input-price": String(cap.in), "x-max-output-price": String(cap.out) });
  // Claude Code puts the account's id in here beside the session's; only the session's is any use to them (caching)
  if (typeof json.metadata?.user_id === "string") {
    try {
      const { session_id } = JSON.parse(json.metadata.user_id);
      json.metadata.user_id = JSON.stringify({ session_id });
    } catch {
      delete json.metadata;
    }
  }
  let heard = 0;
  if (hearing.has(`${route}:${id}`) && !path.includes("count_tokens")) {
    heard = hear(json.messages);
    for (const t of Array.isArray(json.tools) ? json.tools : []) if (t?.name === "Read" && typeof t.description === "string") t.description += HEARS;
  }
  return { route, url: to.url.replace(/\/$/, "") + path, headers: out, body: Buffer.from(JSON.stringify(json)), info: { ...info(route, id), ...(heard && { heard }) } };
}

function refuse(res: ServerResponse, status: number, type: string, message: string) {
  if (res.headersSent) return void res.destroy();
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ type: "error", error: { type, message } }));
}

/** Response metadata for the traffic log: every field, except text-bearing fields are replaced with their length. */
export function scrubMeta(v: unknown, depth = 0): unknown {
  if (depth > 6) return "…";
  if (typeof v === "string") return v.length > 2000 ? `${v.slice(0, 2000)}…[${v.length} chars]` : v;
  if (Array.isArray(v)) return v.slice(0, 100).map((x) => scrubMeta(x, depth + 1));
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) {
      if (["text", "partial_json", "thinking", "signature"].includes(k) && typeof x === "string") out[k] = `[${x.length} chars]`;
      else if (k === "input" && x && typeof x === "object") out[k] = "[tool input]";
      else out[k] = scrubMeta(x, depth + 1);
    }
    return out;
  }
  return v;
}

async function serve(secret: string, req: IncomingMessage, res: ServerResponse) {
  // any process on the machine can reach the port, and the keys are behind it
  if (!req.url?.startsWith(`/${secret}/`)) return refuse(res, 404, "not_found_error", "not found");
  const path = req.url.slice(secret.length + 1);
  // Claude Code asks whether anyone's there before its first request
  if (req.method === "HEAD") return void res.writeHead(200).end();
  if (req.method !== "POST" || !path.startsWith("/v1/messages")) return refuse(res, 404, "not_found_error", "not found");
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const body = Buffer.concat(chunks);
  // Claude's requests have nothing to wait for
  if (body.includes('"Read"') && !/"model":\s*"claude-/.test(body.toString("latin1", 0, 200))) await Promise.all(Object.entries(routes()).map(([route, to]) => whoHears(route, to)));
  const up = forward(path, req.headers, body);
  if (typeof up === "string") return refuse(res, 400, "invalid_request_error", `model routing: ${up}`);
  send(up, path, req, res, body);
}

/** A decompressor for a response's content-encoding, if there's anything to undo and Node knows how. */
function unzipper(encoding: string): import("node:stream").Transform | undefined {
  if (encoding === "gzip" || encoding === "x-gzip") return zlib.createGunzip();
  if (encoding === "deflate") return zlib.createInflate();
  if (encoding === "br") return zlib.createBrotliDecompress();
  if (encoding === "zstd" && "createZstdDecompress" in zlib) return (zlib as unknown as { createZstdDecompress(): import("node:stream").Transform }).createZstdDecompress();
}

/** The same request, asked of the model that takes over: from a capped one, or with `refused`, from one that refused it or returned nothing.
 *  Auto mode's check has its own way back (unjudge). */
function handOver(up: Upstream, path: string, req: IncomingMessage, body: Buffer, refused = false): Upstream | undefined {
  if (up.info.judged) return;
  const name = `${up.route}:${up.info.model}`;
  const then = config().caps?.[name]?.then ?? (refused ? ALTERNATE[name] : undefined);
  const next = then && forward(path, req.headers, Buffer.from(JSON.stringify({ ...JSON.parse(body.toString("utf8")), model: then })));
  return typeof next === "object" ? next : undefined;
}

/** Auto mode's check, back on the Claude login, when the model it was moved to failed in any way: with nothing to answer
 *  it, every action is refused. Claude Code itself still asks for Sonnet 5 and takes nothing newer. */
const BACKUP_JUDGE = "claude-sonnet-5-6";
/** How long that model has to start answering: it usually takes 2 seconds, and Claude Code waits 110. */
const JUDGE_MS = 25_000;
function unjudge(up: Upstream, path: string, req: IncomingMessage, body: Buffer): Upstream | undefined {
  const next = up.info.judged && forward(path, req.headers, body, routes(), process.env, false);
  return typeof next === "object" ? next : undefined;
}

/** Sends it on and pipes the answer back. A capped model that nobody sells at its price or has room for, or any that
 *  refused the conversation and has another to go to, hands the request to the next. */
function send(up: Upstream, path: string, req: IncomingMessage, res: ServerResponse, body: Buffer) {
  const skip = up.info.session && (filtered.get(talk(up.info)) ?? 0) > Date.now() && handOver(up, path, req, body, true);
  if (skip) return send(skip, path, req, res, body);
  const url = new URL(up.url);
  const started = Date.now();
  let logged = false;
  const traffic = (extra: Partial<ModelTraffic>) => {
    if (logged) return;
    logged = true;
    try {
      config().onModelTraffic?.({ at: new Date().toISOString(), ...up.info, ms: Date.now() - started, ...extra });
    } catch {}
  };
  const out = (url.protocol === "http:" ? httpRequest : httpsRequest)(url, { method: "POST", headers: { ...up.headers, "content-length": up.body.length } }, (r) => {
    const headers = Object.fromEntries(Object.entries(r.headers).filter(([k]) => !HOP.has(k) || k === "content-length"));
    const logHeaders: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(r.headers)) if (v !== undefined && k !== "set-cookie") logHeaders[k] = v;
    const status = r.statusCode ?? 0;
    // a model listed as hearing that won't take the sound gets the request without it, or its agent could never go on
    const deaf = status === 400 && up.info.heard && hearing.delete(`${up.route}:${up.info.model}`) ? forward(path, req.headers, body) : undefined;
    const next = (typeof deaf === "object" ? deaf : undefined) ?? ([400, 422, 503].includes(status) ? handOver(up, path, req, body, status === 400) : undefined) ?? (status >= 400 ? unjudge(up, path, req, body) : undefined);
    if (next) {
      const parts: Buffer[] = [];
      r.on("data", (c: Buffer) => parts.push(c));
      r.on("error", () => res.destroy());
      r.on("end", () => {
        const said = Buffer.concat(parts);
        const stopped = isFiltered(r.statusCode, said.toString("utf8"));
        // any other 400 is about the request itself, and the next model would say the same
        if (r.statusCode === 400 && !stopped && !up.info.judged && !deaf) {
          traffic({ status: 400, headers: logHeaders, response: { text: said.toString("utf8").slice(0, 1000) } });
          res.writeHead(400, headers as Record<string, string | string[]>);
          return void res.end(said);
        }
        if (stopped && up.info.session) filtered.set(talk(up.info), Date.now() + FILTERED_MS);
        traffic({ status: r.statusCode ?? 0, headers: logHeaders, error: `${deaf ? `wouldn't take the sound (${said.toString("utf8").slice(0, 300)})` : stopped ? "its filter stopped it" : up.info.judged ? `couldn't check it (${said.toString("utf8").slice(0, 300)})` : "over its price cap or full"}: went to ${next.route}:${next.info.model}` });
        send(next, path, req, res, body);
      });
      return;
    }
    res.writeHead(r.statusCode ?? 502, headers as Record<string, string | string[]>);
    // An empty balance or a bad key on a route a spawned agent uses would otherwise only reach that agent's report: the
    // session can't tell which API a spawned agent's error came from, and here it's known. Claude's own is the session's
    // to judge, since its limits aren't failures.
    const counted = up.route !== CLAUDE && !path.includes("count_tokens");
    if (counted && [401, 402, 403].includes(r.statusCode ?? 0)) health(up.route).failure("authentication_failed", `HTTP ${r.statusCode} from ${url.host}`);
    else if (counted && r.statusCode === 200) health(up.route).answered();
    // Tap the response for its metadata (headers, usage/billing fields) without holding back or logging the answer text.
    const events: unknown[] = [];
    let sse = "";
    let whole = "";
    let began = false;
    const streaming = String(r.headers["content-type"] ?? "").toLowerCase().includes("text/event-stream");
    // Anthropic's answers come compressed, so the tap reads a decompressed copy; one it can't decompress it leaves alone
    const encoding = String(r.headers["content-encoding"] ?? "identity").toLowerCase();
    const unzip = unzipper(encoding);
    const read = (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      if (streaming) {
        sse += text;
        let i;
        while ((i = sse.indexOf("\n\n")) !== -1) {
          const block = sse.slice(0, i);
          sse = sse.slice(i + 2);
          const data = block.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n");
          if (!data || data === "[DONE]") continue;
          try {
            const ev = JSON.parse(data);
            if (ev?.type === "ping") continue;
            // some hosts return an error as text, as if the model had said it. Cut here, Claude Code asks again
            const oops = config().caps?.[`${up.route}:${up.info.model}`] && ev?.delta?.type === "text_delta" && /^\s*\[Codex error: .*/s.exec(ev.delta.text)?.[0];
            if (oops) {
              if (isFiltered(400, oops) && up.info.session) filtered.set(talk(up.info), Date.now() + FILTERED_MS);
              traffic({ status: r.statusCode ?? 0, headers: logHeaders, error: `an error as the answer: ${oops.trim().slice(0, 200)}` });
              r.destroy();
              return void res.destroy();
            }
            // a host can also return nothing. Cut too, and another host is asked
            if (ev?.type === "content_block_start") began = true;
            if (ev?.type === "message_delta" && !began && up.info.session && handOver(up, path, req, body, true)) {
              filtered.set(talk(up.info), Date.now() + FILTERED_MS);
              traffic({ status: r.statusCode ?? 0, headers: logHeaders, error: `an empty answer, stop_reason ${ev.delta?.stop_reason ?? "none"}: its filter, probably` });
              r.destroy();
              return void res.destroy();
            }
            if (ev?.type === "content_block_delta" && ["text_delta", "thinking_delta", "signature_delta", "input_json_delta"].includes(ev.delta?.type)) continue;
            events.push(scrubMeta(ev));
          } catch {
            if (events.length < 100) events.push({ raw: data.slice(0, 500) });
          }
        }
      } else if (whole.length < 2_000_000) whole += text;
    };
    const finish = () => {
      let response: unknown;
      if (events.length) response = { events };
      else if (sse.trim()) response = { sse: sse.trim().slice(0, 1000) };
      else if (whole.trim()) {
        try { response = scrubMeta(JSON.parse(whole)); } catch { response = { text: whole.slice(0, 1000) }; }
      }
      traffic({ status: r.statusCode ?? 0, headers: logHeaders, ...(response !== undefined && { response }) });
    };
    if (unzip) {
      unzip.on("data", read);
      unzip.on("error", () => {});
      unzip.on("end", finish);
      r.on("data", (c: Buffer) => unzip.write(c));
      r.on("end", () => unzip.end());
    } else {
      if (encoding === "identity") r.on("data", read);
      r.on("end", finish);
    }
    r.on("error", (e) => traffic({ status: r.statusCode ?? 0, headers: logHeaders, error: String(e) }));
    r.on("aborted", () => traffic({ status: r.statusCode ?? 0, headers: logHeaders, error: "aborted" }));
    res.on("error", () => {});
    r.pipe(res);
    // a stream cut upstream is cut here too, so Claude Code retries instead of waiting on it
    r.on("error", () => res.destroy());
    r.on("aborted", () => res.destroy());
  });
  const slow = up.info.judged ? setTimeout(() => out.destroy(new Error("no answer in time")), JUDGE_MS) : undefined;
  out.on("response", () => clearTimeout(slow));
  out.on("close", () => clearTimeout(slow));
  out.on("error", (e) => {
    traffic({ error: `couldn't reach ${url.host}: ${e.message}` });
    const next = !res.headersSent && !res.destroyed && unjudge(up, path, req, body);
    if (next) return send(next, path, req, res, body);
    refuse(res, 502, "api_error", `couldn't reach ${url.host}: ${e.message}`);
  });
  // a turn that's interrupted stops costing anything
  res.on("close", () => out.destroy());
  out.end(up.body);
}

let running: Promise<string> | undefined;
/** The router's address, for ANTHROPIC_BASE_URL. One per process, started the first time it's needed. */
export const router = () =>
  (running ??= new Promise((ok, no) => {
    const secret = randomBytes(24).toString("hex");
    const server = createServer((req, res) => void serve(secret, req, res).catch((e) => refuse(res, 502, "api_error", String(e))));
    server.on("error", no);
    // a long answer is a long request
    server.requestTimeout = server.timeout = 0;
    server.listen(0, "127.0.0.1", () => {
      server.unref();
      ok(`http://127.0.0.1:${(server.address() as AddressInfo).port}/${secret}`);
    });
  }));
