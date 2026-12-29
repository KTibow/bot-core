// The one thread: a single long-lived Claude Code session, fed by streaming input. Everything that
// depends on Claude Code is in this file and spawn/. To move off it, keep tools.ts, prompt.md and feature.ts,
// and write the same three functions (send, compact, onResult) around something else. Which model it and the
// agents it starts run on, through which API, is models.ts.
//
// The instance says who each agent is with a Profile: where it runs, what it's told, what it may write.
//
// Why these settings:
// - settingSources: [] so nothing on the machine leaks in (no ~/.claude rules). The system prompt is
//   built from files instead, in a fixed order (instructions.ts).
// - env is passed whole, without the bot's own keys (config.ts `withheld`), so nothing it runs can see them.
// - auto mode decides on shell commands, with rules for this job, and a hook has the last word on
//   secrets files, because a rule in prose is a suggestion and a hook isn't.
// - everything goes through redac---n before the model sees it: tool output
//   here, messages in feature.ts. So keys never reach a model or its provider's logs.
// - tool output is remembered as internal, so egress.ts can tell if it comes back out.

import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { createSdkMcpServer, query, tool, type AgentDefinition, type HookCallback, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { mergeLogConflicts } from "../syncthing.ts";
import { Blocked, ending, nudge, replacedNews, replacedNote, type Replacement } from "./blocked.ts";
import { config } from "./config.ts";
import { isSecretFile, observe, scrubOutput, scrubText, textOf } from "./egress.ts";
import { health } from "./health.ts";
import { assemble, block, changing, common, gptStyle, type Part } from "./instructions.ts";
import { CLAUDE, claudeLoggedIn, filterSaid, mainModel, noLogin, parse, plan, router, routes, withoutClaude } from "./models.ts";
import { heard, holdOptional } from "./pace.ts";
import { autoModeRules, SPAWN, type Where } from "./permissions.ts";
import { INTERNAL } from "./scopes.ts";
import type { Tool } from "./tools.ts";

/** The context window an agent and those it starts get unless its profile says otherwise; they compact about 33k tokens short of it. */
const WINDOW = 300_000;
/** A session whose transcript is past this is rotated: Claude Code appends to one file per session forever, compactions
 *  included, and every resume or repair reads the whole thing. */
const ROTATE_BYTES = Number(process.env.AGENT_ROTATE_MB ?? 300) * 1024 * 1024;

/** Where Claude Code keeps a session's transcript: its projects directory, keyed by the cwd. */
export function transcriptPath(root: string, id: string) {
  const base = process.env.CLAUDE_CONFIG_DIR ?? `${process.env.HOME}/.claude`;
  return `${base}/projects/${root.replace(/[^A-Za-z0-9]/g, "-")}/${id}.jsonl`;
}
const transcriptSize = (root: string, id: string) => {
  try {
    return statSync(transcriptPath(root, id)).size;
  } catch {
    return 0;
  }
};

export type Running = { task_id: string; task_type: string; description: string; parent_task_id?: string };
/** What a new session is told about the background work the old one had: ending a session ends it all, and no notice of
 *  that comes, so unsaid it looks as if it's still running. */
export function lostNote(tasks: Running[], transcript: string) {
  // one that another subagent started is that one's to start again
  const own = tasks.filter((t) => !t.parent_task_id);
  if (!own.length) return "";
  const list = own.map((t) => `- ${t.description} (${t.task_type === "local_agent" ? "subagent" : "command"} ${t.task_id})`).join("\n");
  return `Replacing it also stopped everything you had running in the background, partway through:\n${list}\nNone of it will report, and SendMessage can't reach a subagent of the old session. Start again what you still need, telling each new subagent to carry on from what the old one left. A subagent's prompt and everything it did are in ${transcript.replace(/\.jsonl$/, "")}/subagents/agent-<its id>.jsonl.`;
}

/** The summary the last compaction wrote, read from the end of the transcript backwards a chunk at a time. */
export function lastSummary(path: string): string | undefined {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return;
  }
  try {
    const size = statSync(path).size;
    const CHUNK = 16 * 1024 * 1024;
    let end = size;
    let carry = "";
    while (end > 0) {
      const start = Math.max(0, end - CHUNK);
      const buf = Buffer.alloc(end - start);
      readSync(fd, buf, 0, buf.length, start);
      const text = buf.toString("utf8") + carry;
      const lines = text.split("\n");
      // the first line may be cut off; keep it for the next chunk
      carry = start > 0 ? lines.shift() ?? "" : "";
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i].includes('"isCompactSummary":true')) continue;
        try {
          const row = JSON.parse(lines[i]);
          // a subagent's own compaction isn't the agent's
          if (row.isSidechain || row.agentId) continue;
          const c = row.message?.content;
          return typeof c === "string" ? c : Array.isArray(c) ? c.map((b: { text?: string }) => b.text ?? "").join("\n") : undefined;
        } catch {}
      }
      end = start;
    }
  } finally {
    closeSync(fd);
  }
}
/** how long a main-thread shell command may hold the thread before Claude Code backgrounds it */
const AUTO_BACKGROUND_MS = 3_000;
/** The bot's environment without the keys it keeps to itself: what a Claude Code process it starts gets. Those are
 *  the bot's own (Discord's, the model routes', the instance's `withheld`), and whatever would silently take over from
 *  the Claude login or decide the model: startSession sets what a session needs. */
export function childEnv(): Record<string, string> {
  const withheld = ["DISCORD_TOKEN", "ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", ...Object.values(routes()).map((r) => r.key), ...(config().withheld ?? [])];
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !withheld.includes(k)) env[k] = v;
  return env;
}

/** One long-lived agent: where it runs and keeps its session and logs, what it's told, and what it may write. */
export type Profile = {
  /** for log lines */
  name: string;
  /** the instance's directory: its cwd */
  root: string;
  /** other directories it works in (the core, a repo, worktrees): readable, and writable by the shell in strict mode */
  dirs: string[];
  /** state/ (the session id) and logs/ go here */
  home: string;
  /** its own instructions */
  prompt: string;
  /** its system prompt, whole files in order; a file that changes later reaches it as a message */
  parts(): Part[];
  /** where it works, as directories ending in /: handed to Claude Code as its additional directories. Not a limit: its file tools
   *  may write anywhere but a fenced directory or a secrets file, as its shell always could */
  writable: string[];
  /** what a compaction keeps */
  compactFocus: string;
  /** what auto mode is told this agent is for, and what it normally does */
  environment: string[];
  /** extra lines for auto mode's allow list */
  allow?: string[];
  /** the model its main thread runs on, named as in models.ts; AGENT_MODEL if left out */
  model?: string;
  /** its context window in tokens and its helpers', 300,000 if left out. Past 200,000 a Claude model runs with its 1M window on. A bigger one
   *  compacts less often, and every request re-reads more, which uses up a plan's limits faster */
  window?: number;
  /** the types of agent it can start, given the read-only Discord tools they may have. A type's `model` is its default, named the same way */
  agents(readOnlyDiscord: string[]): Record<string, AgentDefinition>;
  /** its prompt has it end a turn with `[OK]`: a turn that ends in other text with nothing said or done through its tools gets asked about it */
  endsWithOk?: boolean;
  effort: "low" | "medium" | "high" | "xhigh" | "max";
};

/** A project's own .env given to a process, with --env-file or by sourcing it: normal for a script, and the agent still never
 *  reads one itself. Only a plain `.env`: the bot's own keys are all .env.<name>, and go by `handed`. */
const PROJECT_ENV = /(?:--env-file(?:-if-exists)?[= ]|(?:^|[;&|(\n]|&&)\s*(?:\.|source)\s+)["']?(?:[\w~.$\/{}-]*\/)?\.env["']?(?=$|[\s;|&)])/g;
/** The instance's .env files that may be handed to a process (config.ts `handed`); nothing may read them. */
const handed = () => new RegExp(String.raw`--env-file[= ]["']?(?:[\w~./{}$-]*/)?\.env\.(?:${config().handed.join("|")})\b["']?`, "g");

/** A command without the parts that only name a file: listing it or testing it's there, a URL, an --exclude, a message, a
 *  file being written from a heredoc. What's left is what could open one, so a secrets file named there is refused. Meant for
 *  honest mistakes, and unsure means refused: when a listing's output feeds another command, nothing is taken out. */
const JUST_NAMES = /^\s*(?:(?:if|then|elif|else|while|until|do|!|time)\s+)*(?:ls|stat|test|\[\[?|echo|printf|git\s+(?:-C\s+\S+\s+)?(?:check-ignore|ls-files|commit))(?=\s)/;
const FEEDS_ANOTHER = /\bxargs\b|\|\s*(?:while|read|sh|bash)\b|`|<\(|\$\(\s*(?:ls|echo|printf|git)\b/;
export function opens(command: string): string {
  const rest = command
    // only a quoted delimiter: in any other heredoc the shell still runs what's in $( )
    .replace(/\bcat\b([^\n]*)<<-?\s*(['"])(\w+)\2([^\n]*)\n[\s\S]*?\n[ \t]*\3(?=\n|$)/g, (all, a, _q, _d, b) => (/^[^|;&]*>[^|;&]*$/.test(a + b) ? `cat ${a}${b}` : all))
    .replace(/https?:\/\/[^\s"'|;&)]+/g, " ")
    .replace(/--exclude(?:-dir)?[= ](?:"[^"\n]*"|'[^'\n]*'|[^\s;|&]+)/g, " ");
  if (FEEDS_ANOTHER.test(rest)) return rest;
  // a listing that writes to a file or reads from one keeps those
  return rest.split(/([;&|()\n]+)/).map((part) => (JUST_NAMES.test(part) ? (part.match(/[<>]\s*[^\s<>]+/g) ?? []).map((r) => ` ${r.slice(1)}`).join(" ") : part)).join("");
}

/** Seconds a command starting with sleep waits first, or undefined if it doesn't start with one. */
export function sleepsFor(command: string) {
  const m = command.match(/^\s*sleep\b([^;&|\n]*)/);
  if (!m) return;
  return m[1].trim().split(/\s+/).reduce((sum, a) => {
    const n = a.match(/^(\d+(?:\.\d+)?)([smhd]?)$/);
    return sum + (n ? +n[1] * { "": 1, s: 1, m: 60, h: 3600, d: 86_400 }[n[2] as "s"] : Infinity);
  }, 0);
}
const SLEEP_MAX_S = 10;

/** The fenced directory a path or command names, if it names one (config.ts `fence`). */
function fenced(text: string, root: string): string | undefined {
  const home = process.env.HOME ?? "";
  for (const dir of config().fence ?? []) {
    const name = basename(dir);
    const forms = [dir, dir.replace(home, "~"), dir.replace(home, "$HOME")];
    if (forms.some((f) => text.includes(f)) || new RegExp(String.raw`(?:^|[\s"'=:/])(?:\.\.|bots)/${name.replace(/[.*+?^$|()[\]{}\\]/g, "\\$&")}(?:$|[/\s"';|&)])`).test(text)) return dir;
    if (text.startsWith("/") || text.startsWith(".")) if (resolve(root, text).startsWith(`${dir}/`) || resolve(root, text) === dir) return dir;
  }
}

const allow = { hookSpecificOutput: { hookEventName: "PreToolUse" as const } };
const deny = (reason: string) => ({ hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "deny" as const, permissionDecisionReason: reason } });

export const guardTools = (p: Profile): HookCallback => async (input) => {
  if (input.hook_event_name !== "PreToolUse") return {};
  const args = input.tool_input as Record<string, string>;
  if (input.tool_name === "Bash") {
    const command = String(args.command ?? "").replace(handed(), "").replace(PROJECT_ENV, " ");
    const fence = fenced(command, p.root);
    if (fence) return deny(`${fence} belongs to another bot; this one never reads or changes it.`);
    if (isSecretFile(opens(command))) return deny("That reads a secrets file. Give a script its project's .env with --env-file or by sourcing it, and don't open one yourself; the bot's own keys stay with the bot.");
    // a command starting with sleep is the one kind Claude Code never backgrounds (and it only refuses sleeps of 25s and up), so
    // on the main thread it would hold everyone off for its whole length, what follows the sleep included. With a `true;` in
    // front it's backgrounded like any other. The agent has to put it there: a command changed here is no longer the one the
    // API checked for auto mode, so Claude Code would ask its judge separately, and from 2027-02-16 refuse it
    const wait = !input.agent_id && !args.run_in_background ? sleepsFor(command) : undefined;
    if (wait !== undefined && wait < SLEEP_MAX_S) return deny("A command that starts with sleep can't be backgrounded, so it would hold everyone off until all of it ends. Start it with `true; sleep …` instead, this time and from now on.");
    if (wait !== undefined)
      return deny("Don't wait on the main thread. To wait for a command, start it with run_in_background and do nothing; you'll be woken when it ends. To wait for a condition, use Monitor.");
  } else if (["Read", "Grep", "Glob"].includes(input.tool_name)) {
    const path = String(args.file_path ?? args.path ?? args.pattern ?? "");
    const fence = [args.file_path, args.path, args.pattern, args.glob].filter(Boolean).map((x) => fenced(String(x), p.root)).find(Boolean);
    if (fence) return deny(`${fence} belongs to another bot; this one never reads it.`);
    if (isSecretFile(path) || /\.env/.test(args.glob ?? "")) return deny("Secrets files aren't readable.");
  } else if (["Write", "Edit", "NotebookEdit"].includes(input.tool_name)) {
    const path = resolve(String(args.file_path ?? "/"));
    if (fenced(path, p.root)) return deny(`${path} belongs to another bot; this one never changes it.`);
    if (isSecretFile(path)) return deny("Secrets files aren't writable.");
  }
  return allow;
};

export const readOutput: HookCallback = async (input) => {
  if (input.hook_event_name !== "PostToolUse") return {};
  // the bot's own tools tag their output with its scope and scrub it themselves
  if (input.tool_name.startsWith("mcp__discord__")) return {};
  const scrubbed = scrubOutput(input.tool_response);
  observe(textOf(scrubbed), INTERNAL);
  return { hookSpecificOutput: { hookEventName: "PostToolUse" as const, updatedToolOutput: scrubbed } };
};

class Inbox {
  private waiting: ((m: SDKUserMessage) => void)[] = [];
  private queued: SDKUserMessage[];
  /** Takes what the last session's inbox hadn't delivered. Each session needs its own, or a dead
   *  session's reader would swallow the next message. */
  constructor(queued: SDKUserMessage[] = []) {
    this.queued = queued;
  }
  drain() {
    return this.queued.splice(0);
  }
  push(m: SDKUserMessage) {
    const w = this.waiting.shift();
    w ? w(m) : this.queued.push(m);
  }
  async *[Symbol.asyncIterator]() {
    for (;;) yield this.queued.shift() ?? (await new Promise<SDKUserMessage>((r) => this.waiting.push(r)));
  }
}

export type Usage = {
  context: number;
  turns: number;
  lastTurn: number;
  /** when anything in the session last answered: a model response of the main thread, or of a subagent it is waiting on */
  lastAnswer: number;
  compacted: number;
  limited?: { until?: number; status: string };
  /** the UTC day's turns: how long they held the thread, and the SDK's estimated cost for them */
  today: { day: string; ms: number; cost: number };
};

/** Per-model token and cost totals as the SDK reports them: cumulative across a query, not per turn. */
export type ModelSpend = {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  costUSD?: number;
};
export type Spend = { total: number; models: Record<string, ModelSpend> };
export type SpendDelta = { cost: number; models: Record<string, { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number }> };

/** What one result added to a session's running spend totals (which restart lower after /clear). */
export function spendDelta(now: Spend, prev: Spend | undefined): SpendDelta {
  const one = (m: ModelSpend | undefined) => ({
    input: m?.inputTokens ?? 0,
    output: m?.outputTokens ?? 0,
    cacheRead: m?.cacheReadInputTokens ?? 0,
    cacheWrite: m?.cacheCreationInputTokens ?? 0,
    cost: m?.costUSD ?? 0,
  });
  const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
  const reset = !prev || now.total < prev.total;
  const models: SpendDelta["models"] = {};
  for (const [id, m] of Object.entries(now.models)) {
    const a = one(m);
    const b = reset ? zero : one(prev.models[id]);
    const dropped = a.input < b.input || a.output < b.output || a.cacheRead < b.cacheRead || a.cacheWrite < b.cacheWrite || a.cost < b.cost;
    const d = dropped ? a : { input: a.input - b.input, output: a.output - b.output, cacheRead: a.cacheRead - b.cacheRead, cacheWrite: a.cacheWrite - b.cacheWrite, cost: a.cost - b.cost };
    if (d.input || d.output || d.cacheRead || d.cacheWrite || d.cost) models[id] = d;
  }
  const cost = reset ? now.total : Math.max(0, now.total - (prev?.total ?? 0));
  return { cost, models };
}

/**
 * Why a running turn is cut, if it is. `quiet`: nothing has answered in `stuckMs`, so a tool or a model call never came back.
 * `long`: it has kept answering for `longestMs` (counted from when it was first seen running),  with nothing new sent in, so it is going in circles.
 * Quiet counts from `since`, when the turn was first seen running, if the last answer is older: a turn that starts after a long
 * idle stretch (a compaction, usually) hasn't been quiet for that stretch.
 * How long a turn has run says nothing on its own: messages fold into a running turn, so a healthy one carries an hour of work.
 */
export function stuckTurn(u: Pick<Usage, "lastAnswer">, since: number, runningMs: number, stuckMs: number, longestMs: number): "quiet" | "long" | undefined {
  if (Date.now() - Math.max(u.lastAnswer, since) > stuckMs) return "quiet";
  return runningMs > longestMs ? "long" : undefined;
}

/** What the agent is told after the watchdog cuts its turn. Claude Code records any cut as the user's doing ("the user
 *  doesn't want to take this action, STOP and wait"), and an agent that believes it holds all its work until a person
 *  happens to say carry on. */
export const cutNote = (why: "quiet" | "long") =>
  `<note>The bot's own watchdog cut your last turn, because ${why === "quiet" ? "nothing had answered in a long while" : "it had run for hours with nothing new coming in"}. No person stopped you or refused anything: "the user doesn't want to take this action" and "interrupted by user" are just how a cut gets recorded. Carry on where you were without asking. A call that was running may or may not have gone through, so check before repeating it. The cut also ended your background subagents and commands: pick up the ones you still need (SendMessage resumes a subagent).</note>`;

export type Session = {
  /** a new turn, or, if one's running, folded in at its next tool boundary */
  send(text: string): void;
  compact(): void;
  busy(): boolean;
  usage(): Usage;
  interrupt(): Promise<void>;
};

/** Every agent home a session in this process logs its turns to: the status adds up all of their spend, not just the
 *  Discord agent's (a bot can run a second agent of its own beside it). */
export const sessionHomes = new Set<string>();

export function startSession(
  tools: Tool[],
  on: { idle(): void; say(line: string): void; limited(status: string, until?: number): void; compacting(on: boolean): void; /** the main thread started a tool; only its name */ tool?(name: string): void; /** the model won't answer the conversation, so it was replaced (blocked.ts); `stuck` when that didn't help */ blocked?(news: string, stuck: boolean): void },
  p: Profile,
  /** the Claude Code mods beside this file; a test leaves one out */
  mods = ["spawn", "prompt"],
): Session {
  const where: Where = { root: p.root, dirs: p.dirs, home: process.env.HOME ?? "" };
  const instructions = () => [...p.parts(), common(), ...(/\bgpt-/.test(mainModel(p.model)) ? [gptStyle()] : []), changing()];
  const STATE = `${p.home}/state`;
  const LOGS = `${p.home}/logs`;
  for (const d of [STATE, LOGS]) mkdirSync(d, { recursive: true });
  sessionHomes.add(p.home);
  const sessionPath = `${STATE}/session.json`;
  // the instructions as they are now, which prompt/ puts in the system prompt when Claude Code renders it again after a
  // compaction, and what it last put there
  const promptPath = `${STATE}/instructions.txt`;
  const promptUsed = `${promptPath}.used`;
  // New messages reach the main thread only at a tool boundary. Shell commands move to the background
  // after AUTO_BACKGROUND_MS and subagents run there, so the one long deaf stretch left is a compaction.
  let compacting = false;
  const setCompacting = (now: boolean) => {
    if (now !== compacting) on.compacting((compacting = now));
  };

  // Syncthing occasionally splits a log in two (../syncthing.ts); fold it back now and then
  let merged = 0;
  const log = (entry: Record<string, unknown>) => {
    if (Date.now() - merged > 10 * 60_000) {
      merged = Date.now();
      try {
        for (const line of mergeLogConflicts(LOGS)) on.say(line);
      } catch (e) {
        on.say(`! merging log conflicts: ${(e as Error).message}`);
      }
    }
    const at = new Date().toISOString();
    appendFileSync(`${LOGS}/${at.slice(0, 10)}.jsonl`, `${JSON.stringify({ at, ...entry }, (_k, v) => (typeof v === "string" ? v.toWellFormed() : v))}\n`);
  };
  const server = createSdkMcpServer({
    name: "discord",
    version: "1.0.0",
    tools: tools.map((t) =>
      tool(t.name, t.description, t.shape, async (args: unknown) => {
        log({ tool: t.name, args });
        try {
          const r = await t.run(args);
          const text = scrubText(typeof r === "string" ? r : r.text);
          log({ tool: t.name, result: text.slice(0, 2000) });
          return {
            content: [{ type: "text" as const, text }, ...(typeof r === "string" ? [] : r.images.map((i) => ({ type: "image" as const, ...i })))],
          };
        } catch (e) {
          log({ tool: t.name, error: String(e) });
          return { content: [{ type: "text" as const, text: `Failed: ${(e as Error).message}` }], isError: true };
        }
      }),
    ),
  });
  const discordTools = tools.map((t) => `mcp__discord__${t.name}`);
  const acts = new Set(tools.filter((t) => !t.readOnly).map((t) => `mcp__discord__${t.name}`));
  const readOnlyDiscord = tools.filter((t) => t.readOnly).map((t) => `mcp__discord__${t.name}`);

  const env = childEnv();
  // a main-thread shell command still running after this moves to the background instead of
  // leaving the agent deaf; the harness wakes it when the command ends
  env.CLAUDE_CODE_AUTO_BACKGROUND_TIMEOUT_MS = String(AUTO_BACKGROUND_MS);
  // a refused turn ends here instead of moving the session to another model; blocked.ts decides what's next
  env.CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK = "1";
  // the client's name as Claude Code reports it, instead of the SDK's "sdk-ts"
  env.CLAUDE_CODE_ENTRYPOINT = "discord-bot";
  // the instance's directory, for tools that read its own settings from there wherever the shell has cd'd (viz: viz.json)
  env.AGENT_ROOT = p.root;
  const MODEL = mainModel(p.model);
  const ROUTE = parse(MODEL).route;
  const window = p.window ?? WINDOW;
  // Claude Code holds a model it doesn't know to 200k: a Claude one unless its name asks for the 1M window (`long`; the spawn
  // hook does the same for helpers), any other unless this says how much it takes
  const long = window > 200_000;
  const RUNS = long && ROUTE === CLAUDE && !MODEL.endsWith("[1m]") ? `${MODEL}[1m]` : MODEL;
  env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = String(window);
  const types = p.agents(readOnlyDiscord);
  let models = plan(MODEL, config().models, Object.values(types).map((t) => t.model));
  let checked = false;

  /** Points Claude Code at the models it may use. Before each run, since a login can come or go between them. */
  async function connect() {
    if (!checked && models.strict && models.routes.includes(CLAUDE) && !(await claudeLoggedIn(env))) {
      if (ROUTE === CLAUDE) throw new Error("Claude Code isn't logged in on this machine, and the main model is Claude: run `claude auth login`");
      on.say("Claude Code isn't logged in on this machine, so no agent here can run on Claude; run `claude auth login`, then restart");
      models = withoutClaude(models);
      for (const t of Object.values(types)) if (t.model && parse(t.model).route === CLAUDE) delete t.model;
    }
    checked = true;
    if (live) env.AGENT_PROMPT = promptPath;
    else delete env.AGENT_PROMPT;
    env.AGENT_SPAWN = JSON.stringify({
      main: MODEL,
      long,
      models: models.models,
      routes: models.routes,
      types: Object.fromEntries(Object.entries(types).map(([name, t]) => [name, { what: t.description, ...(t.model && { model: t.model }) }])),
    });
    // room for an instance whose agent types need explaining; past this length the description is cut
    env.CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH ??= "16000";
    if (!models.strict) return;
    env.ANTHROPIC_BASE_URL = await router();
    // with no Claude here the login isn't used, and Claude Code wants a credential before it starts; the router takes it off
    if (!models.routes.includes(CLAUDE)) env.ANTHROPIC_AUTH_TOKEN = noLogin(`${ROUTE}:${parse(MODEL).id}`);
    // Not CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, to keep things from shells: it leaves empty dotfiles in ~ (an empty
    // .bash_login breaks login shells) and lets the shell write all over ~ (anthropics/claude-code#78072)
    delete env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB;
    // Claude Code's own small jobs ask for haiku and the like by alias: on the main model when there's no Claude here.
    // With Claude here they stay on it, but auto mode's judge goes to config's `judge` (models.ts)
    if (!models.routes.includes(CLAUDE)) for (const alias of ["FABLE", "OPUS", "SONNET", "HAIKU"]) env[`ANTHROPIC_DEFAULT_${alias}_MODEL`] ??= MODEL;
  }

  let inbox = new Inbox();
  // parts: the hash of each instruction file as the agent last saw it
  let saved: { id?: string; parts?: Record<string, string>; route?: string; model?: string; live?: boolean; spend?: Spend } = {};
  // the hashes in the system prompt, which is what's left after a compaction
  let base: Record<string, string> = {};
  /** whether prompt/ supplies the instructions; if it ever doesn't, they're passed at startup the plain way */
  let live = true;
  let wanted = "";
  const hashes = (parts: Part[]) => Object.fromEntries(parts.map((x) => [x.path, x.hash]));
  /** The instructions as the system prompt carries them, written where prompt/ reads them. */
  function writePrompt(parts: Part[]): string {
    wanted = assemble(parts);
    writeFileSync(promptPath, wanted);
    return wanted;
  }
  /** No tool runs, so nothing is said or done, unless the instructions are in the prompt. */
  const instructed: HookCallback = async (input) => {
    if (input.hook_event_name !== "PreToolUse" || !live || input.agent_id) return {};
    if (existsSync(promptUsed) && readFileSync(promptUsed, "utf8") === wanted) return {};
    on.say("! the agent started without its instructions (prompt/ didn't load); replacing the session, with them passed the plain way");
    live = false;
    restartNow = true;
    void current?.interrupt().catch(() => {});
    return deny("This session is restarting to load its instructions. Do nothing more.");
  };
  let restartNow = false;
  /** the instructions in full, for the next message to carry */
  let owed = "";
  const beforeCompact: HookCallback = async (input) => {
    // a spawned agent's own compaction isn't the main thread's
    if (input.hook_event_name !== "PreCompact" || input.agent_id) return {};
    const parts = instructions();
    if (live) (writePrompt(parts), (base = hashes(parts)));
    // An automatic compaction's prompt doesn't carry compactFocus by itself, only a typed /compact does. Without it each
    // summary copies the last one forward and grows, until writing it takes as long as the work between two of them.
    return input.trigger === "auto" && p.compactFocus ? { systemMessage: p.compactFocus } : {};
  };
  try {
    saved = JSON.parse(readFileSync(sessionPath, "utf8"));
  } catch {}
  const usage: Usage = { context: 0, turns: 0, lastTurn: Date.now(), lastAnswer: Date.now(), compacted: 0, today: { day: "", ms: 0, cost: 0 } };
  let busy = false;
  let current: ReturnType<typeof query> | undefined;
  let failures = 0;
  let announced = false;
  /** set when the transcript is past ROTATE_BYTES after a compaction: the session is replaced when the turn ends */
  let rotateAfterTurn = false;
  /** the background work alive in this session, as Claude Code last listed it */
  let background: Running[] = [];
  /** a rotation just happened: the next run starts at once, not after the failure backoff */
  let rotated = false;
  /** of the turn running now: whether the main thread got any reply from the model, whether it was a /compact, what a
   *  safeguard that stopped it called the reason, and whether a content filter's error ended it */
  let turn: { answered?: boolean; called?: boolean; compacted?: boolean; category?: string; filtered?: boolean } = {};
  const blocked = new Blocked();
  /** what a new session that waits is to be told, with the next message */
  let held = "";
  /** Starts the next run as a new session, its first message the last compaction's summary. With `over`, the conversation is
   *  what's wrong: it isn't pointed back at its log, and past the first try it doesn't get the summary either. */
  function rotate(why: string, explain = "", over?: Replacement) {
    const old = saved.id;
    if (!old) return;
    const path = transcriptPath(p.root, old);
    const mb = Math.round(transcriptSize(p.root, old) / 1048576);
    const summary = over && over !== "replace" ? undefined : lastSummary(path);
    saved.id = undefined;
    saved.parts = undefined;
    delete saved.spend;
    writeFileSync(sessionPath, JSON.stringify(saved));
    on.say(`rotating the session (${why}; transcript ${mb} MB): the new one starts from ${summary ? "the last compaction's summary" : over ? "nothing" : "nothing, since no compaction summary was found"}`);
    log({ rotated: old, mb, summary: !!summary });
    const after = over ? "" : ` What happened after it is in your log (${LOGS}) if you need it.`;
    const before = summary
      ? `Below is the summary written at your last compaction: it's what you carried forward from before.${after}\n\n${summary}`
      : over ? "" : `No compaction summary was found, so you start without your earlier conversation; your log (${LOGS}) has it.`;
    const lost = lostNote(background, path);
    background = [];
    const seed = `<note>${explain || `Your session was rotated to keep its transcript small (it was ${mb} MB).`} ${[lost, before].filter(Boolean).join("\n\n")}`.trimEnd() + "</note>";
    const waiting = inbox.drain();
    rotateAfterTurn = false;
    // a new inbox either way: the old session's reader is still on the old one
    if (over === "wait" && !waiting.length) {
      held = seed;
      inbox = new Inbox();
      busy = false;
    } else {
      // first in line, ahead of whatever was waiting
      inbox = new Inbox([{ type: "user", message: { role: "user", content: seed }, parent_tool_use_id: null, priority: "later" }, ...waiting]);
      busy = true;
    }
    rotated = true;
  }

  /** Its own edits to its instructions: it knows what it wrote, so they aren't sent back to it. */
  const ownEdit: HookCallback = async (input, toolUseId) => {
    if (input.hook_event_name !== "PostToolUse" && input.hook_event_name !== "PostToolUseFailure") return {};
    if (!saved.parts) return {};
    const parts = instructions();
    let mine: Part[] = [];
    if (["Write", "Edit", "NotebookEdit"].includes(input.tool_name)) {
      const path = resolve(String((input.tool_input as { file_path?: string }).file_path ?? "/"));
      mine = parts.filter((x) => x.path === path);
    } else if (input.tool_name === "Bash") {
      // a shell edit (sed, python) of a file it had already seen: what changed during the command is its own
      const was = shellBefore.get(toolUseId ?? "");
      shellBefore.delete(toolUseId ?? "");
      mine = parts.filter((x) => was?.[x.path] !== undefined && was[x.path] !== x.hash);
    }
    const changed = mine.filter((x) => saved.parts![x.path] !== x.hash);
    for (const x of changed) saved.parts[x.path] = x.hash;
    if (changed.length) writeFileSync(sessionPath, JSON.stringify(saved));
    return {};
  };
  /** Before a shell command that names an instruction file: the hashes of those it has seen as they are now. */
  const shellBefore = new Map<string, Record<string, string>>();
  /** A helper on Claude while the plan runs ahead of the week waits, unless it's asked for twice: the second ask is
   *  the agent saying a person wanted Claude for this. */
  let pacedOnce = "";
  const paced: HookCallback = async (input) => {
    if (input.hook_event_name !== "PreToolUse" || input.tool_name !== SPAWN || ROUTE === CLAUDE) return {};
    const args = input.tool_input as { model?: string };
    if (!args.model || parse(args.model).route !== CLAUDE) return {};
    const why = holdOptional();
    const ask = JSON.stringify(args);
    if (!why || ask === pacedOnce) return (pacedOnce = ""), {};
    pacedOnce = ask;
    return deny(`Not on Claude now: ${why}, so a cap hit before the week resets would stop everything else on the plan. Use another model on your list. If a person asked for Claude for this, call spawn again with exactly the same arguments and it goes.`);
  };
  const ownEditBefore: HookCallback = async (input, toolUseId) => {
    if (input.hook_event_name !== "PreToolUse" || input.tool_name !== "Bash" || !saved.parts || !toolUseId) return {};
    const command = String((input.tool_input as { command?: string }).command ?? "");
    const seen = instructions().filter((x) => (command.includes(x.path) || command.includes(basename(x.path))) && saved.parts![x.path] === x.hash);
    if (seen.length) shellBefore.set(toolUseId, Object.fromEntries(seen.map((x) => [x.path, x.hash])));
    return {};
  };

  function send(text: string) {
    if (held) (text = `${held}\n\n${text}`), (held = "");
    // a running session keeps the system prompt it started with, so a changed file arrives as a message
    const changed = saved.parts ? instructions().filter((x) => saved.parts![x.path] !== x.hash) : [];
    for (const x of changed) saved.parts![x.path] = x.hash;
    const full = owed;
    owed = "";
    const body = full
      ? `<instructions-changed>\nYour instructions, in full:\n\n${full}\n</instructions-changed>\n\n${text}`
      : changed.length
      ? `<instructions-changed>\nThese files in your instructions changed since you last saw them. They now read, in full:\n\n${changed.map(block).join("\n\n")}\n</instructions-changed>\n\n${text}`
      : text;
    log({ in: body });
    if (changed.length) writeFileSync(sessionPath, JSON.stringify(saved));
    inbox.push({
      type: "user",
      message: { role: "user", content: body },
      parent_tool_use_id: null,
      // into the running turn at its next tool boundary, or a new turn if it's idle. Never "later": a turn that a
      // background task's notice started isn't known here yet, and "later" waits until every such turn is over
      priority: "next",
    });
    busy = true;
  }

  // A reply written as plain text reaches nobody. With `endsWithOk` a turn ends in `[OK]`, so one that ends in anything
  // else without a word to Discord most likely forgot to send: it's asked once, and what it does then stands.
  let spoke = false;
  let lastText = "";
  let asked = false;
  const unsent = () => !spoke && !asked && !!lastText && !/^\W*ok\W*$/i.test(lastText) && !lastText.startsWith("API Error");

  async function run() {
    // an oversized transcript isn't resumed: resuming reads all of it, and a long-lived one only grows
    if (saved.id && transcriptSize(p.root, saved.id) > ROTATE_BYTES) rotate("too big to resume");
    // one API's reasoning is signed for it alone, so another refuses a conversation that has it
    const was = saved.route ?? parse(mainModel()).route;
    if (saved.id && was !== ROUTE) rotate(`moved from ${was} to ${ROUTE}`, `You run on ${MODEL} now, a different API from before, so your session was replaced.`);
    saved.route = ROUTE;
    // the preset's dynamic sections, which name the model, are left out, so a session only knows its model from what it's
    // told: one moved to another model on the same API kept going on its earlier self-reports
    if (saved.id && saved.model !== MODEL) {
      const note = `<note>You run on ${MODEL} now${saved.model ? `, not ${saved.model}` : ""}. Anything earlier in this conversation about which model you are is out of date.</note>`;
      held = held ? `${held}\n\n${note}` : note;
      saved.model = MODEL;
      writeFileSync(sessionPath, JSON.stringify(saved));
    }
    saved.model = MODEL;
    const resumed = Boolean(saved.id);
    // a resumed process's first result counts its transcript's past again, never quite matching what was saved (a crash
    // loses the last saves): taking it as one turn's spend once logged a whole session's lifetime cost as a single turn
    let baseline = resumed;
    turn = {};
    await connect();
    const parts = instructions();
    base = hashes(parts);
    rmSync(promptUsed, { force: true });
    const text = writePrompt(parts);
    // A resumed conversation keeps the prompt recorded with it until its next compaction. One from before prompt/ has no
    // instructions in that record, so it gets them all as a message now
    if (saved.id && !saved.live && live) {
      saved.parts = {};
      owed = text;
    }
    saved.live = live;
    saved.parts ??= { ...base };
    const q = (current = query({
      prompt: inbox,
      options: {
        model: RUNS,
        effort: p.effort,
        cwd: p.root,
        env,
        settingSources: [],
        // auto mode whatever the models: on Claude the API checks each action within the turn; on another model Claude
        // Code asks its judge separately, which the router sends to config's `judge`, or with no Claude login to the
        // session's own model, so no session needs fixed rules
        permissionMode: "auto",
        pathToClaudeCodeExecutable: "claude",
        additionalDirectories: [...new Set([...p.writable.filter((w) => w.endsWith("/")).map((w) => w.slice(0, -1)), ...p.dirs])].filter((d) => d !== p.root && existsSync(d)),
        ...(saved.id && { resume: saved.id }),
        systemPrompt: { type: "preset", preset: "claude_code", ...(!live && { append: text }), excludeDynamicSections: true },
        settings: {
          autoMode: autoModeRules(where, p.environment, p.allow),
          // claude.ai's connectors, which come with a Claude login: their tools would ride in every request
          disableClaudeAiConnectors: true,
          idleCompaction: false, autoCompactWindow: window, autoCompactEnabled: true } as never,
        // WebSearch is Anthropic's server tool, which another API doesn't serve
        tools: ["Bash", "Read", "Grep", "Glob", "Write", "Edit", "WebFetch", ...(ROUTE === CLAUDE ? ["WebSearch"] : []), "Agent", "SendMessage", "ListAgents", "TaskStop", "Monitor"],
        disallowedTools: ["AskUserQuestion", "CronCreate", "ScheduleWakeup", "EnterPlanMode", "ExitPlanMode"],
        allowedTools: [...discordTools, "Read", "Grep", "Glob", "Agent", SPAWN],
        mcpServers: { discord: server },
        canUseTool: async (name) => ({ behavior: "deny", message: `${name} needs a person, and nobody's watching this session. Find another way or tell staff.` }),
        agents: types,
        // spawn, the one tool that starts agents, on any of `models`; prompt, which keeps the system prompt current
        plugins: mods.map((mod) => ({ type: "local" as const, path: `${import.meta.dirname}/${mod}` })),
        hooks: {
          PreToolUse: [{ hooks: [instructed, guardTools(p), paced, ownEditBefore] }],
          PostToolUse: [{ hooks: [readOutput, ownEdit] }],
          PostToolUseFailure: [{ hooks: [ownEdit] }],
          PreCompact: [{ hooks: [beforeCompact] }],
        },
      },
    }));
    for await (const m of q) {
      if (m.type === "system" && m.subtype === "init") {
        // sent again with every turn
        if (m.session_id !== saved.id || !announced) on.say(`session ${m.session_id} · ${m.model} · permission ${m.permissionMode}`);
        announced = true;
        if (m.session_id !== saved.id) (saved.id = m.session_id), writeFileSync(sessionPath, JSON.stringify(saved));
        // a resumed session comes back on whatever model it was left on, an earlier fallback included
        if (!m.model.startsWith(MODEL)) void q.setModel(RUNS).catch((e) => on.say(`couldn't switch back to ${MODEL}: ${String(e)}`));
      } else if (m.type === "system" && (m.subtype === "model_refusal_no_fallback" || m.subtype === "model_refusal_fallback")) {
        // a fallback still runs if the CLI ignores the switch-off; it answered this once, the session stays ours. Whether
        // the turn was refused is the result's to say
        if (m.subtype === "model_refusal_fallback" && m.scope !== "local") void q.setModel(RUNS).catch(() => {});
        turn.category = m.api_refusal_category ?? undefined;
        log({ refusal: m.api_refusal_category ?? null });
      } else if (m.type === "assistant") {
        // busy too: a background task's notice starts a turn without `send`
        if (!m.parent_tool_use_id) turn.called = busy = true;
        // a content filter's error is about the conversation too, not the API: taken for an outage, it would keep a session
        // that no provider will answer
        const words = m.error ? m.message.content.map((b) => (b.type === "text" ? b.text : "")).join(" ").trim() : "";
        const filter = !!m.error && filterSaid(words);
        if (!m.parent_tool_use_id && filter) turn.filtered = true;
        if (!m.parent_tool_use_id && (m.message.content ?? []).length) turn.answered = true;
        // an API error arrives as a message Claude Code wrote in the model's place. A long answer, a subscription's usage
        // window (`limited`) and a safeguard's stop (blocked.ts) are no fault of the API's. A spawned agent's answers count only when every model here
        // is on one route: otherwise they may be about another API than the main thread's
        if (!m.parent_tool_use_id || models.routes.length === 1) {
          if (!m.error) health(ROUTE).answered();
          else if (!filter && m.error !== "max_output_tokens" && m.message.stop_reason !== "refusal" && (ROUTE !== CLAUDE || m.error !== "rate_limit"))
            health(ROUTE).failure(m.error, words, !!m.parent_tool_use_id);
        }
        // the size of what was just sent, which the result's totals for the whole turn can't give
        const sent = m.message.usage as { input_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number } | undefined;
        if (sent && !m.parent_tool_use_id) usage.context = (sent.input_tokens ?? 0) + (sent.cache_read_input_tokens ?? 0) + (sent.cache_creation_input_tokens ?? 0);
        usage.lastAnswer = Date.now();
        for (const b of m.message.content) {
          if (b.type === "text") log({ thought: b.text, sub: m.parent_tool_use_id ?? undefined });
          if (b.type === "text" && !m.parent_tool_use_id) lastText = b.text.trim();
          if (b.type === "tool_use" && !m.parent_tool_use_id) {
            on.tool?.(b.name);
            lastText = "";
            // anything that reaches people or another agent: every Discord tool that isn't only a read
            if (acts.has(b.name)) spoke = true;
          }
          if (b.type === "tool_use") log({ call: b.name, input: b.name.startsWith("mcp__discord__") ? undefined : b.input, sub: m.parent_tool_use_id ?? undefined });
        }
      } else if (m.type === "system" && m.subtype === "status") {
        setCompacting(m.status === "compacting");
      } else if (m.type === "result") {
        setCompacting(false);
        usage.turns++;
        usage.lastTurn = usage.lastAnswer = Date.now();
        const day = new Date().toISOString().slice(0, 10);
        if (usage.today.day !== day) usage.today = { day, ms: 0, cost: 0 };
        usage.today.ms += m.duration_ms ?? 0;
        // result usage is cumulative over the query (and a resumed one carries its transcript's past), so log the step
        const now: Spend = { total: m.total_cost_usd ?? 0, models: (m.modelUsage ?? {}) as Record<string, ModelSpend> };
        const delta = baseline && (!saved.spend || now.total < saved.spend.total) ? { cost: 0, models: {} } : spendDelta(now, saved.spend);
        baseline = false;
        saved.spend = now;
        writeFileSync(sessionPath, JSON.stringify(saved));
        usage.today.cost += delta.cost;
        failures = 0;
        if (restartNow) {
          restartNow = false;
          // a new session: a resumed one would keep the prompt recorded without them
          rotate("started without its instructions", "Your session was replaced because it had started without your instructions, which you have now. Whatever came in just before this may be unanswered: check.");
          return;
        }
        log({ result: m.subtype, context: usage.context, cost: delta.cost, total_cost: now.total, models: delta.models, ms: m.duration_ms });
        const { category } = turn;
        // asked: a message came back, or the model billed for the turn (in case a blanked reply comes as no message at all)
        const billed = Object.keys(delta.models);
        const how = ending(m, !!turn.answered, !!turn.compacted, !!turn.called || billed.length > 0, turn.filtered);
        // what the operator is told it was: which model, by which route, and what came back
        const seen = {
          model: `${billed.join(", ") || MODEL} via ${ROUTE}`,
          detail: turn.filtered ? "a content filter's error" : how === "blank" ? `${turn.called ? "a message with no content" : "no message, though it billed"}, stop_reason ${m.stop_reason ?? "none"}, ${m.duration_ms ?? 0} ms` : "",
        };
        turn = {};
        const next = blocked.ended(how);
        if (next?.step === "nudge") {
          // the refused turn ends here; the nudge starts the next one
          inbox.push({ type: "user", message: { role: "user", content: nudge(category) }, parent_tool_use_id: null, priority: "later" });
          continue;
        }
        if (!next && p.endsWithOk && m.subtype === "success" && unsent()) {
          asked = true;
          log({ unsent: lastText.slice(0, 500) });
          lastText = "";
          inbox.push({ type: "user", message: { role: "user", content: "<unsent>Your last turn ended in text, which nobody sees, and nothing went to Discord. If it was meant for someone, send it now with `send`. If you meant to stay quiet, just say `[OK]`.</unsent>" }, parent_tool_use_id: null, priority: "later" });
          continue;
        }
        spoke = asked = false;
        lastText = "";
        busy = false;
        if (next) {
          rotate(`${how} over something in the conversation`, replacedNote(how, next.step, category), next.step);
          if (next.news) on.blocked?.(replacedNews(how, next.step, category, seen), next.step === "wait");
          if (!busy) on.idle();
          return;
        }
        if (rotateAfterTurn) {
          rotate("past the limit after a compaction");
          // ends this query; the loop starts the next run as a new session with the seed first
          return;
        }
        on.idle();
      } else if (m.type === "system" && m.subtype === "compact_boundary") {
        usage.compacted++;
        if (m.compact_metadata.trigger === "manual") turn.compacted = true;
        setCompacting(false);
        // what changed since the system prompt was written lived in messages the summary replaced, so the prompt is
        // written again with it (beforeCompact)
        saved.parts = { ...base };
        writeFileSync(sessionPath, JSON.stringify(saved));
        on.say(`compacted (${m.compact_metadata.trigger}, ${m.compact_metadata.pre_tokens} tokens)`);
        if (saved.id && transcriptSize(p.root, saved.id) > ROTATE_BYTES) rotateAfterTurn = true;
      } else if (m.type === "system" && m.subtype === "background_tasks_changed") {
        background = m.tasks;
      } else if (m.type === "rate_limit_event" && (heard(m.rate_limit_info), ROUTE === CLAUDE)) {
        // the Claude plan running out pauses an agent that runs on it; for one that only spawns on it, that spawn fails
        const info = m.rate_limit_info;
        if (info.status !== "allowed") {
          usage.limited = { status: info.status, until: info.resetsAt };
          on.limited(info.status, info.resetsAt);
        } else if (usage.limited) {
          usage.limited = undefined;
          on.limited("allowed");
        }
      } else if (m.type === "system" && m.subtype === "api_retry") {
        log({ retry: m.attempt, error: m.error_status });
        health(ROUTE).retrying(m.error_status);
      }
    }
  }

  async function loop() {
    for (;;) {
      inbox = new Inbox(inbox.drain());
      try {
        await run();
      } catch (e) {
        on.say(`session ended: ${String((e as Error).message ?? e).slice(0, 300)}`);
      }
      // a rotation set the seed waiting and cleared the id: start the new session straight away
      if (rotated) {
        rotated = false;
        setCompacting(false);
        continue;
      }
      busy = false;
      setCompacting(false);
      // the session it resumed may be gone (another machine, cleaned up): after two failures, start afresh
      if (++failures >= 2 && saved.id) {
        on.say("couldn't resume; starting a new session");
        saved.id = undefined;
        delete saved.spend;
        writeFileSync(sessionPath, JSON.stringify(saved));
      }
      await new Promise((r) => setTimeout(r, Math.min(300_000, 5000 * 2 ** failures)));
    }
  }
  // An edit someone else makes to its instructions reaches it now: in the running turn at its next tool
  // call, or as a turn of its own if it's idle. Otherwise a long turn runs on the old
  // text, and an idle agent doesn't see it until whatever wakes it next.
  setInterval(() => {
    if (saved.parts && instructions().some((x) => saved.parts![x.path] !== x.hash)) send("<note>Your instructions changed (above). Nothing else is new.</note>");
  }, 30_000).unref();

  loop();

  return {
    send,
    compact: () => {
      if (busy) return;
      inbox.push({ type: "user", message: { role: "user", content: `/compact ${p.compactFocus}` }, parent_tool_use_id: null });
      busy = true;
    },
    busy: () => busy,
    usage: () => usage,
    interrupt: async () => void (await current?.interrupt().catch(() => {})),
  };
}
