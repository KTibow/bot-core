// Follows an agent's log: an instance's watch.sh runs this with WATCH_LOGS set to that agent's logs/. Not `tail -f`, because Syncthing doesn't append on the machines it syncs to:
// it replaces the whole file (a new inode each time), and tail reprints all of it on every replace. The merge in
// ../syncthing.ts rewrites it in time order too. So this remembers which lines it has printed, rereads the file when
// it's replaced, prints only the lines that are new (in time order), and moves on to the next day's file at UTC midnight.
import { closeSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { join } from "node:path";

const LOGS = process.env.WATCH_LOGS ?? join(process.cwd(), "logs");
const POLL_MS = 400;
const CONFLICT = /^(\d{4}-\d{2}-\d{2})\.sync-conflict-.*\.jsonl$/;

type Entry = Record<string, any>;
const one = (s: unknown) => String(s ?? "").replace(/\s+/g, " ");
const cut = (s: unknown, n: number) => {
  const t = typeof s === "string" ? s : JSON.stringify(s) ?? "";
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

function format(line: string): string | undefined {
  let e: Entry;
  try {
    e = JSON.parse(line);
  } catch {
    return undefined;
  }
  const time = String(e.at ?? "").slice(11, 19);
  const pre = e.sub ? "  ↳ " : "";
  const pad = " ".repeat(time.length + 1 + pre.length + 4);
  let body: string;
  if (e.in) {
    const changed = /^<instructions-changed>/.test(e.in) ? [...String(e.in).matchAll(/<file path="([^"]+)"/g)].map((m) => m[1].replace(/^.*\/bots\/[^/]+\//, "")) : null;
    body = changed ? `▶ instructions changed: ${changed.join(", ")}` : `▶ ${cut(one(e.in), 400)}`;
  } else if (e.thought) body = `… ${e.thought}`;
  else if (e.call === "Agent") body = `SUBAGENT ${e.input?.description ?? ""}\n${e.input?.prompt ?? ""}`;
  else if (e.call) body = e.input ? `${e.call} ${cut(e.input.command ?? e.input.file_path ?? e.input.pattern ?? e.input, 200)}` : `${e.call}`;
  else if (e.retry) body = `retry ${e.retry} ${cut(e.error, 200)}`;
  else if (e.error) body = `! ${e.tool ?? ""} ${cut(e.error, 300)}`;
  else if (e.tool && e.args) body = `→ ${e.tool} ${cut(e.args, 300)}`;
  else if (e.tool) body = `  = ${cut(one(e.result), 200)}`;
  else if (e.cost !== undefined) body = `— turn done · ${e.context} tokens · $${Math.round(e.cost * 100) / 100}${e.ms ? ` · ${Math.round(e.ms / 1000)}s` : ""}`;
  else {
    const { at: _, ...rest } = e;
    body = cut(rest, 300);
  }
  return `${time} ${pre}${body.replace(/\n/g, `\n${pad}`)}`;
}

/** One log file (or a Syncthing conflict copy of one), read from where it was last read while it's only appended to. */
class Tracked {
  ino = -1;
  offset = 0;
  path: string;
  constructor(path: string) {
    this.path = path;
  }

  /** Its complete lines since the last call: the new tail when it was appended to, all of it when it was replaced. */
  lines(): string[] {
    let st;
    try {
      st = statSync(this.path);
    } catch {
      return [];
    }
    if (st.ino === this.ino && st.size === this.offset) return [];
    const from = st.ino === this.ino && st.size > this.offset ? this.offset : 0;
    let buf: Buffer;
    try {
      const fd = openSync(this.path, "r");
      buf = Buffer.alloc(st.size - from);
      readSync(fd, buf, 0, buf.length, from);
      closeSync(fd);
    } catch {
      return [];
    }
    const end = buf.lastIndexOf(10) + 1; // a line still being written waits for the next poll
    this.ino = st.ino;
    this.offset = from + end;
    return buf.subarray(0, end).toString("utf8").split("\n").filter(Boolean);
  }
}

const day = (offsetDays = 0) => new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);
const files = new Map<string, Tracked>();
const printed = new Set<string>(); // every line is unique: it starts with its own millisecond timestamp
const at = (l: string) => l.slice(7, 31); // session.ts writes every line as {"at":"<iso>",…

/** Lines not printed yet, across yesterday's and today's logs and their conflict copies, in time order. */
function poll(): string[] {
  const days = new Set([day(-1), day()]);
  const names = [...days].map((d) => `${d}.jsonl`);
  for (const name of readdirSync(LOGS)) {
    const m = CONFLICT.exec(name);
    if (m && days.has(m[1])) names.push(name);
  }
  for (const name of names) if (!files.has(name)) files.set(name, new Tracked(join(LOGS, name)));
  for (const name of files.keys()) if (!names.includes(name)) files.delete(name);
  if (printed.size && !days.has(at(printed.values().next().value!).slice(0, 10))) {
    for (const l of printed) if (!days.has(at(l).slice(0, 10))) printed.delete(l);
  }
  const fresh = new Set<string>();
  for (const f of files.values()) for (const l of f.lines()) if (!printed.has(l)) fresh.add(l);
  for (const l of fresh) printed.add(l);
  return [...fresh].sort((a, b) => (at(a) < at(b) ? -1 : at(a) > at(b) ? 1 : 0));
}

const print = (lines: string[]) => {
  for (const l of lines) {
    const s = format(l);
    if (s) process.stdout.write(`${s}\n`);
  }
};

const n = Number(process.argv[2] ?? 20);
print(poll().slice(-n));
setInterval(() => print(poll()), POLL_MS);
