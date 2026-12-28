// Whether the model API is answering. While it isn't, the bot hears everything and says nothing, and it can't tell anyone
// itself: an empty balance silences every bot on it, and each message that comes in spends itself on a failed turn. So
// this watches what the API does, whatever the cause, and code tells the operator (feature.ts).
//
// One per route (models.ts): sessions in a process that share an API share its alert, and one API failing says nothing about another.

/** Errors that stay until a person does something: an empty balance, a bad key, a model that isn't there. */
const PERSON = new Set(["billing_error", "authentication_failed", "oauth_org_not_allowed", "account_on_hold", "verification_required", "model_not_found", "cloud_credential_error"]);
const PERSON_TEXT = /\b40[123]\b|balance|billing|credit/i;
/** A blip heals by itself: one failed turn, or retries shorter than this, says nothing. */
const RETRYING_MS = 5 * 60_000;
/** It's back once it answers this long after the last failure: with a balance nearly gone, small requests still pass. */
const CLEAR_MS = 2 * 60_000;
/** A second outage this soon after the last alert is the same one to whoever reads it. */
const AGAIN_MS = 60 * 60_000;

export type Outage = { what: string; since: number };

export class Health {
  private failed = 0;
  private firstFail = 0;
  private lastFail = 0;
  private retryingSince = 0;
  private alertedAt = -Infinity;
  private down: (Outage & { told: boolean }) | undefined;
  private listener: ((now: Outage | undefined, was?: Outage) => void) | undefined;

  /** Hears each outage once when it starts, and `undefined` when it's over. */
  listen(f: (now: Outage | undefined, was?: Outage) => void) {
    this.listener = f;
  }

  /** A turn, or a subagent, ended on an API error: Claude Code had already retried whatever it retries. */
  failure(error: string, text: string, sub = false, now = Date.now()) {
    const person = PERSON.has(error) || PERSON_TEXT.test(text);
    // a subagent's own trouble says little about the API unless it's the kind that stops everyone
    if (sub && !person) return;
    this.firstFail ||= this.retryingSince || now;
    this.retryingSince = 0;
    this.lastFail = now;
    this.failed++;
    if (person || this.failed >= 2) this.start(text || error, now);
  }

  /** A request failed and is being tried again. */
  retrying(status: number | null, now = Date.now()) {
    this.retryingSince ||= now;
    this.lastFail = now;
    if (now - this.retryingSince >= RETRYING_MS) this.start(status ? `HTTP ${status}, still retrying` : "no connection, still retrying", this.retryingSince, now);
  }

  /** The model answered. */
  answered(now = Date.now()) {
    if (this.down && now - this.lastFail < CLEAR_MS) return;
    this.failed = this.firstFail = this.retryingSince = 0;
    const was = this.down;
    this.down = undefined;
    if (was?.told) this.listener?.(undefined, was);
  }

  private start(what: string, since: number, now = since) {
    if (this.down) return;
    const told = now - this.alertedAt >= AGAIN_MS;
    this.down = { what, since: this.firstFail || since, told };
    if (!told) return;
    this.alertedAt = now;
    this.listener?.(this.down);
  }
}

const all = new Map<string, Health>();
let listener: ((route: string, now: Outage | undefined, was?: Outage) => void) | undefined;

/** The watch on one route's API. */
export function health(route: string): Health {
  let h = all.get(route);
  if (!h) {
    all.set(route, (h = new Health()));
    h.listen((now, was) => listener?.(route, now, was));
  }
  return h;
}

/** Hears every route's outages start and end. */
export function onOutage(f: typeof listener) {
  listener = f;
}
