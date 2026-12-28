// Syncthing leaves `<name>.sync-conflict-<date>-<time>-<device>.<ext>` beside a file when two machines both
// changed it since they last agreed. Only the bot's machine writes its logs and state, but it has happened anyway,
// and whichever copy loses is renamed aside. For a log that's lines missing from the record; for state, an old copy
// that could be read back after a restart. These fold both back in.
import { readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const CONFLICT = /^(.*)\.sync-conflict-\d{8}-\d{6}-[A-Z0-9]{7}(\.[^.]*)?$/;

function conflicts(dir: string): { copy: string; of: string }[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    const m = CONFLICT.exec(name);
    return m ? [{ copy: join(dir, name), of: join(dir, m[1] + (m[2] ?? "")) }] : [];
  });
}

const lines = (path: string) => {
  try {
    return readFileSync(path, "utf8").split("\n").filter(Boolean);
  } catch {
    return [];
  }
};
const at = (line: string) => {
  try {
    return String(JSON.parse(line).at ?? "");
  } catch {
    return "";
  }
};

/**
 * Folds each conflict copy of a `.jsonl` log in `dir` back into the file it split from, in time order, then removes it.
 * Lines both copies have are kept once; a line the copy has more often than the file (two identical entries in one
 * millisecond) is kept that many times. Synchronous, so the caller's appends can't interleave. Returns what it did.
 */
export function mergeLogConflicts(dir: string): string[] {
  const done: string[] = [];
  for (const { copy, of } of conflicts(dir)) {
    if (!of.endsWith(".jsonl")) continue;
    const mine = lines(of);
    const count = new Map<string, number>();
    for (const l of mine) count.set(l, (count.get(l) ?? 0) + 1);
    const extra = lines(copy).filter((l) => {
      const n = count.get(l) ?? 0;
      if (n > 0) return count.set(l, n - 1), false;
      return true;
    });
    if (extra.length) {
      const merged = [...mine, ...extra].map((l, i) => ({ l, i, at: at(l) })).sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.i - b.i));
      const tmp = join(dirname(of), `.${basename(of)}.merging`);
      writeFileSync(tmp, merged.map((m) => m.l).join("\n") + "\n");
      renameSync(tmp, of);
    }
    rmSync(copy);
    done.push(`merged ${basename(copy)}: ${extra.length} line(s) it alone had`);
  }
  return done;
}

/** Call right after writing `path` from memory: the file is current again, so any conflict copy of it is stale. */
export function dropConflictsOf(path: string): void {
  for (const { copy, of } of conflicts(dirname(path))) if (of === path) rmSync(copy, { force: true });
}
