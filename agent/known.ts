// Values the operator wants hidden wherever they turn up, in what an agent reads and in what it says: an ID number, a home
// address. redac---n finds credentials by itself but not personal data, so these are listed by hand, one to a line, in
// `redact.txt` beside the bots' folders (egress.ts counts it as a secrets file, so agents can't open it):
//
//   # phone
//   206-555-0100
//   2065550100
//
// A # line names the values under it, in the placeholder an agent sees. A value is matched only as it's written, so every
// way of writing it needs its own line. The file is read again when it changes; a line taken out counts until a restart.

import { readFileSync, statSync } from "node:fs";
import type { Redactor } from "redac---n";

/** Returns the redactor, having first given it whatever is new in the file. */
export function withKnown(redactor: Redactor, file: string, log: (line: string) => void = console.log): () => Redactor {
  let seen = "";
  return () => {
    let now = "";
    try {
      const s = statSync(file, { throwIfNoEntry: false });
      now = s ? `${s.mtimeMs} ${s.size}` : "";
      if (now === seen) return redactor;
      if (s) {
        const { added, refused } = addKnown(redactor, readFileSync(file, "utf8"));
        // by line number, since a log is read by agents too
        log(`[known] values listed to hide: ${added}${refused.length ? `. too short or ordinary to hide everywhere, so not hidden: line ${refused.join(", ")}` : ""}`);
      }
    } catch (e) {
      log(`[known] couldn't read the values to hide: ${(e as NodeJS.ErrnoException).code}`);
    }
    seen = now;
    return redactor;
  };
}

function addKnown(redactor: Redactor, list: string) {
  let label: string | undefined;
  let added = 0;
  const refused: number[] = [];
  for (const [i, raw] of list.split("\n").entries()) {
    const line = raw.replace(/^\uFEFF/, "").trim();
    if (line.startsWith("#")) label = line.replace(/^#+\s*/, "");
    else if (line) redactor.addKnown(line, label || "private value") ? added++ : refused.push(i + 1);
  }
  return { added, refused };
}
