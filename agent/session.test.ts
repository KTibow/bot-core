import assert from "node:assert/strict";
import { test } from "node:test";
import { lostNote, spendDelta, stuckTurn } from "./session.ts";

const usage = (input: number, output: number, read = 0, write = 0, cost = 0) => ({
  inputTokens: input,
  outputTokens: output,
  cacheReadInputTokens: read,
  cacheCreationInputTokens: write,
  costUSD: cost,
});

test("spendDelta reports what a cumulative result added, by model", () => {
  const first = spendDelta({ total: 1, models: { a: usage(100, 20, 10, 5, 1) } }, undefined);
  assert.equal(first.cost, 1);
  assert.deepEqual(first.models, { a: { input: 100, output: 20, cacheRead: 10, cacheWrite: 5, cost: 1 } });

  const next = spendDelta({ total: 1.5, models: { a: usage(130, 40, 30, 5, 1.5), b: usage(10, 2, 0, 0, 0.1) } }, { total: 1, models: { a: usage(100, 20, 10, 5, 1) } });
  assert.equal(next.cost, 0.5);
  assert.deepEqual(next.models.a, { input: 30, output: 20, cacheRead: 20, cacheWrite: 0, cost: 0.5 });
  assert.deepEqual(next.models.b, { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, cost: 0.1 });
});

test("spendDelta treats a dropped total as a cleared session and counts what is there now", () => {
  const d = spendDelta({ total: 0.2, models: { a: usage(4, 1, 0, 0, 0.2) } }, { total: 10, models: { a: usage(1000, 500, 0, 0, 10) } });
  assert.equal(d.cost, 0.2);
  assert.deepEqual(d.models.a, { input: 4, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0.2 });
});

test("stuckTurn doesn't count the idle time before a turn as the turn being quiet", () => {
  const min = 60_000, now = Date.now(), cut = (answered: number, since: number, ran = since) => stuckTurn({ lastAnswer: now - answered * min }, now - since * min, ran * min, 30 * min, 180 * min);
  assert.equal(cut(34, 1), undefined, "a compaction a minute in, after half an hour idle");
  assert.equal(cut(90, 31), "quiet", "a turn that never got an answer");
  assert.equal(cut(31, 60), "quiet", "a turn that stopped answering");
  assert.equal(cut(1, 60), undefined, "a long turn that keeps answering");
  assert.equal(cut(1, 181), "long");
});

test("lostNote names what a replaced session had running, and only what it started itself", () => {
  assert.equal(lostNote([], "/x/abc.jsonl"), "");
  const note = lostNote([
    { task_id: "a1", task_type: "local_agent", description: "Draw the map" },
    { task_id: "b2", task_type: "local_bash", description: "Render", parent_task_id: "a1" },
  ], "/x/abc.jsonl");
  assert.match(note, /- Draw the map \(subagent a1\)/);
  assert.match(note, /\/x\/abc\/subagents\/agent-<its id>\.jsonl/);
  assert.doesNotMatch(note, /Render/);
});
