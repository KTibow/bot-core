// A conversation the model won't answer. A safeguard stops the reply, or a provider's content filter blanks it, over
// something in the conversation, and since that stays there, so does the trouble: only a session without it gets past.
// Some topics make a provider return nothing. Counting that or a refusal as an answer keeps the session that caused it, and
// counting it as an outage tells the operator the API is down when it isn't.
//
// This decides what to do at the end of each turn, whichever of the two it was. It climbs one step at a time and starts over
// at the first answer:
//   nudge    the same session, told to steer away (refusals only: a blanked reply can't be steered)
//   replace  a new session, from the last compaction's summary
//   bare     a new session without the summary, which may be what carries it
//   wait     the same, but nothing is sent until something real comes in: by now each try would only cost another refusal
// What went wrong with the API instead (an outage, a limit) is health.ts's, and says nothing about the conversation.

/** How a turn ended. `neither`: nothing to learn from it (an API error, an interrupt, a compaction that was asked for). */
export type Ending = "answered" | "refused" | "blank" | "neither";
export type Replacement = "replace" | "bare" | "wait";
export type Step = "nudge" | Replacement;

const NUDGES = 2;
/** One blank turn can be a fluke. */
const BLANKS = 1;
const REPLACEMENTS: Replacement[] = ["replace", "bare", "wait"];

/** From the turn's result message, whether the main thread got anything from the model, and whether it was a /compact.
 *  `called`: whether the model was asked at all. A turn Claude Code ends without asking it is no sign of a filter: a
 *  restart can bring a couple, a few ms each, and so does every notice that an agent is waiting on work of its own; counting
 *  them would replace a healthy session.
 *  `filtered`: a content filter's error ended it, which is a blank answer that says so. */
export function ending(r: { subtype: string; is_error?: boolean; stop_reason?: string | null }, answered: boolean, compacted: boolean, called = true, filtered = false): Ending {
  // first, since a reply can be stopped partway, and Claude Code reports the stop as an API error
  if (r.stop_reason === "refusal") return "refused";
  if (filtered && r.is_error) return "blank";
  if (r.subtype !== "success" || r.is_error || compacted || !called) return "neither";
  return answered ? "answered" : "blank";
}

/** Whether a turn asked the model: a message came back, or it billed (in case a blanked reply comes as no message at all).
 *  An agent running in the background bills into the same total, so the bill counts only for a turn that took long enough
 *  to have reached an API. */
export const asked = (called: boolean, billed: boolean, ms: number) => called || (billed && ms >= 200);

export class Blocked {
  /** blocked turns in a row in this session */
  private turns = 0;
  /** sessions replaced since the last answer */
  private replaced = 0;

  /** What to do now, if anything, and whether it's news to the operator (a `bare` follows its `replace` within moments, and
   *  one that's waiting says so once). */
  ended(how: Ending): { step: Step; news: boolean } | undefined {
    if (how === "neither") return;
    if (how === "answered") return void (this.turns = this.replaced = 0);
    this.turns++;
    // a new session that's refused has had its steering, in the note it started with
    const patience = how === "blank" ? BLANKS : this.replaced ? 0 : NUDGES;
    if (this.turns <= patience) return how === "refused" ? { step: "nudge", news: false } : undefined;
    this.turns = 0;
    const n = this.replaced++;
    return { step: REPLACEMENTS[n] ?? "wait", news: n === 0 || n === 2 };
  }
}

export function nudge(category?: string): string {
  const avoid =
    category === "cyber"
      ? "how an attack or exploit would work: keep to what you're checking, what you found and what to do about it, and leave out working attack detail"
      : "the part of the work that tripped it: keep to what you're checking, what you found and what to do about it";
  return `<refused category="${category ?? "unknown"}">A safeguard stopped your last reply, so the rest of it wasn't sent or run. Carry on with the same job, but don't focus on ${avoid}. The message you were answering may have been taken out of your view: if you can't tell what was asked, read the channel.</refused>`;
}

/** What the new session is told about why it's new. */
export function replacedNote(how: Ending, step: Replacement, category?: string): string {
  const why =
    how === "refused"
      ? `a safeguard${category ? ` (${category})` : ""} kept stopping your replies over something in the conversation`
      : "for two turns in a row the model's provider sent back nothing, or a content filter's error, over something in the conversation (some topics make a provider return nothing)";
  const gone = step === "replace" ? "Everything said since your last compaction went with it." : "A new one from your last summary didn't get past it, so this one starts without the summary too.";
  return `Your session was replaced: ${why}. ${gone} Don't bring the topic back into this session, from your logs either: if someone raises it again, say in a line that you can't talk about that on the model you run on, without restating it. Read the channels you were in if you need to see what came in meanwhile, and answer anything else that was waiting.`;
}

/** What the operator is told: `seen` names the model and route, and for a blank turn what came back in the last one. */
export function replacedNews(how: Ending, step: Replacement, category?: string, seen?: { model: string; detail: string }): string {
  const model = seen?.model ?? "the model";
  const why =
    how === "refused"
      ? `a safeguard${category ? ` (${category})` : ""} on ${model} kept stopping my replies`
      : `${model} kept answering with nothing${seen?.detail ? ` (last: ${seen.detail})` : ""}, likely its provider's content filter,`;
  return step === "wait"
    ? `${why} even in new sessions, so I've stopped retrying until the next message comes in. it's probably something every session of mine starts with, like my prompt, or something I read first.`
    : `${why} over something in the conversation, so I started a new session. the API itself isn't down. anything sent to me just before may need a nudge.`;
}
