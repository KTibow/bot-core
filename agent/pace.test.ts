import assert from "node:assert/strict";
import { test } from "node:test";
import { _forTests, heard, holdOptional, paceNote, planWeek } from "./pace.ts";

test("optional work holds only while the plan runs ahead of the week", () => {
  const now = Date.UTC(2026, 11, 15, 12);
  const resetsAt = now / 1000 + 2 * 86400; // five days of seven gone: 71%
  _forTests.reset();
  assert.equal(holdOptional(now), undefined, "nothing heard: go");
  heard({ rateLimitType: "seven_day", utilization: 0.7, resetsAt }, now);
  assert.equal(holdOptional(now), undefined, "at pace");
  heard({ rateLimitType: "seven_day", utilization: 0.73, resetsAt }, now);
  assert.match(holdOptional(now)!, /73% with 71%/, "ahead of it");
  heard({ unifiedWindows: { seven_day: { utilization: 0.9, resetsAt } } }, now);
  assert.match(holdOptional(now)!, /90% with 71% of the week gone/);
  heard({ rateLimitType: "five_hour", utilization: 0.1, resetsAt }, now);
  assert.match(holdOptional(now)!, /90%/, "another window doesn't count");
  assert.equal(holdOptional(now + 3 * 86400 * 1000), undefined, "a new week starts fresh");
  heard({ rateLimitType: "seven_day", utilization: 0.96, resetsAt: now / 1000 + 6.9 * 86400 }, now);
  assert.match(holdOptional(now)!, /96% of the week/);
});

test("a bot spending faster than the whole plan's even pace gets a ping", () => {
  const now = Date.UTC(2026, 11, 15, 12);
  _forTests.reset();
  assert.equal(paceNote("helper", 1.9, now), undefined, "under the line");
  assert.equal(paceNote("helper", NaN, now), undefined);
  assert.match(paceNote("helper", 2.4, now)!, /^helper used 2\.4% of the Claude plan's week in the last 3 hours; even pace for everything together is 1\.8%\.$/);
  heard({ rateLimitType: "seven_day", utilization: 0.5, resetsAt: now / 1000 + 3.5 * 86400 }, now);
  assert.match(paceNote("helper", 3, now)!, /The plan is at 50% with 50% of the week gone\.$/);
});

test("the plan's week follows its own reset", () => {
  const reset = Date.UTC(2026, 11, 24, 22);
  const week = 7 * 86400_000;
  const old = { used: 0.48, resetsAt: reset / 1000, heard: reset - 60_000 };
  assert.equal(planWeek([undefined], reset), undefined, "nothing heard");
  assert.deepEqual(planWeek([old], reset - 1000), { used: 0.48, began: reset - week });
  assert.deepEqual(planWeek([old], reset + 1000), { used: 0, began: reset }, "reset, and nothing heard since");
  assert.deepEqual(planWeek([old], reset + week + 1000), { used: 0, began: reset + week });
  const fresh = { used: 0.01, resetsAt: (reset + week) / 1000, heard: reset + 60_000 };
  assert.deepEqual(planWeek([old, undefined, fresh], reset + 120_000), { used: 0.01, began: reset }, "the latest to hear wins");
});
