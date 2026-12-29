import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Redactor } from "redac---n";
import { withKnown } from "./known.ts";

test("listed values are hidden as written, under the name above them, and a change to the list counts at once", () => {
  const dir = mkdtempSync(join(tmpdir(), "known-"));
  const file = join(dir, "list");
  const log: string[] = [];
  const redactor = withKnown(new Redactor(), file, (l) => log.push(l));
  const say = (t: string) => redactor().redact(t).text;
  try {
    assert.equal(say("call 206-555-0100"), "call 206-555-0100", "no list, nothing hidden");
    assert.deepEqual(log, []);
    writeFileSync(file, "# phone\n206-555-0100\r\n\n# code\n1234\n");
    assert.match(say("call 206-555-0100 or 206 555 0100"), /^call \[REDACTED phone #\w+\] or 206 555 0100$/);
    assert.deepEqual(log, ["[known] values listed to hide: 1. too short or ordinary to hide everywhere, so not hidden: line 5"]);
    writeFileSync(file, "# phone\n206-555-0100\n206 555 0100\n");
    assert.doesNotMatch(say("call 206-555-0100 or 206 555 0100"), /555[- ]/); // a tag can have 555 in it by chance
    assert.equal(log.length, 2);
  } finally {
    rmSync(dir, { recursive: true });
  }
});
