// Whether work nobody asked for (musings, routine checks) may start now. People asking never wait on this; what an agent decides to
// do on its own does.
//
// The Claude plan's week is the cap that matters: Claude Code reports how much of it is used (rate_limit_event, seven_day),
// and optional work holds while that runs ahead of how much of the week has gone, or past PACE_STOP.

/** how far ahead of the week's clock usage may run before optional work holds: none, so it holds once ahead of pace */
const SLACK = Number(process.env.PACE_SLACK ?? 0);
/** past this, optional work holds whatever the day */
const STOP = Number(process.env.PACE_STOP ?? 0.95);
const WEEK = 7 * 24 * 3600;

export type Plan = { used: number; resetsAt: number; heard: number };
let plan: Plan | undefined;

/** What Claude Code said about the plan's weekly window, from any session in this process. */
export function heard(info: { rateLimitType?: string; utilization?: number; resetsAt?: number; unifiedWindows?: Record<string, { utilization?: number; resetsAt?: number }> }, now = Date.now()) {
  const w = info.unifiedWindows?.seven_day ?? (info.rateLimitType === "seven_day" ? info : undefined);
  if (typeof w?.utilization === "number" && typeof w.resetsAt === "number") plan = { used: w.utilization, resetsAt: w.resetsAt, heard: now };
}

export const heardPlan = () => plan;

/** The plan's week as of `now`, from whoever heard of it last: a reset that has passed since then means none of it is used.
 *  `began` is when this week started, in ms. */
export function planWeek(seen: (Plan | undefined)[], now = Date.now()) {
  const last = seen.filter((p) => p !== undefined).sort((a, b) => b.heard - a.heard)[0];
  if (!last) return;
  const over = Math.max(0, Math.ceil((now / 1000 - last.resetsAt) / WEEK));
  return { used: over ? 0 : last.used, began: (last.resetsAt + (over - 1) * WEEK) * 1000 };
}

/** Why optional work should wait, or undefined when it may go. */
export function holdOptional(now = Date.now()): string | undefined {
  if (!plan || now / 1000 > plan.resetsAt) return;
  const gone = Math.min(1, Math.max(0, 1 - (plan.resetsAt - now / 1000) / WEEK));
  const used = Math.round(plan.used * 100);
  if (plan.used >= STOP) return `the Claude plan is at ${used}% of the week`;
  if (plan.used > gone + SLACK) return `the Claude plan is at ${used}% with ${Math.round(gone * 100)}% of the week gone`;
}

/** A bot alone spending this much of the plan's week (%) within PING_HOURS gets its operator pinged. 2% in 3 hours is
 *  0.67% an hour, a bit over the even pace for the whole plan (100% / 168 h = 0.6%): that bot by itself would use up the
 *  week. Per bot, because a bot's activity is what the operator can turn down. */
export const PING_PCT = Number(process.env.PACE_PING_PCT ?? 2);
export const PING_HOURS = 3;

/** The ping for a bot that spent `pct` of the plan's week in the last PING_HOURS, or undefined when that's under the line. */
export function paceNote(who: string, pct: number, now = Date.now()): string | undefined {
  if (!(pct >= PING_PCT)) return;
  const even = (PING_HOURS / 168) * 100;
  let note = `${who} used ${pct.toFixed(1)}% of the Claude plan's week in the last ${PING_HOURS} hours; even pace for everything together is ${even.toFixed(1)}%.`;
  if (plan && now / 1000 < plan.resetsAt) {
    const gone = Math.min(1, Math.max(0, 1 - (plan.resetsAt - now / 1000) / WEEK));
    note += ` The plan is at ${Math.round(plan.used * 100)}% with ${Math.round(gone * 100)}% of the week gone.`;
  }
  return note;
}

export const _forTests = { reset: () => (plan = undefined) };
