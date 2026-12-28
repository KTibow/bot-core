// What an instance tells the core about itself, once, before any agent starts (its bot/instance.ts calls
// configure). Everything here is the same for every agent the instance runs; what differs per agent is
// its Profile (session.ts).

import type { ModelTraffic, Route } from "./models.ts";
import type { Rules } from "./permissions.ts";

export type Config = {
  /** Who's on the team, from their role names or user id. Staff direct the agent's work, and a member
   *  overwrite for one of them doesn't make a channel shared (scopes.ts). */
  isStaff(roles: string[], userId?: string): boolean;
  /** Who a person-only step goes to, as the agent reads it: "Sam in #bot-help". */
  operator: string;
  /** How much egress.ts checks before something is said outside the team. `full`: secrets, internal names, what this
   *  audience couldn't have read, and jev's leak and commitment questions. `secrets`: only secrets, for a bot that only
   *  ever reads and speaks in public. Default full. */
  egress?: "full" | "secrets";
  /** What the agent is, for the leak check's question: "Acme's support agent". */
  who?: string;
  /** What the leak check counts as one, as jev reads it, when the instance has more to keep than egress.ts's own wording
   *  covers. jev's scores move with the wording. */
  leak?: string;
  /** Names only the team should see, with what each is ("an internal table name"), refused outside team channels. */
  internals?: [RegExp, string][];
  /** Paths and commands that touch secrets, beyond .env files, credentials and ~/.ssh. */
  secretFiles?: RegExp;
  /** Directories its agents never touch: other instances, and what they work on. The guard refuses any file tool
   *  or shell command that names one (as an absolute path, ~/…, ../<name> or bots/<name>). */
  fence?: string[];
  /** For the moderation addon (../addons/moderation): what jev is told about the server, and the words it uses for it. */
  moderation?: {
    /** what the server is, where support happens, and what staff never do (no DMs, no airdrops), as jev reads it */
    server: string;
    /** the company or project people here may criticise as harshly as they like: "Acme" */
    org: string;
    /** what jev is asked about access sold too cheap to be real, and about dealing with members around the org, in the terms
     *  of what's traded there: the question, what a yes is, what a no is. classify.ts has neutral ones. */
    cheapKeys?: [string, string, string];
    offMarket?: [string, string, string];
    /** the last line of the DM to someone whose insult was taken down */
    dmFooter: string;
    /** days a scammer is muted for when they're kicked, so coming straight back doesn't work: the first time, and when
     *  they'd been kicked before (at most 28). Left out, a kick is only a kick. */
    mute?: { first: number; again: number };
    /** a JSON file for the links and accounts removed as scams, so they're still known after a restart */
    memory?: string;
  };
  /** Models its agents may start other agents on, beyond the one each runs on, with what each is good for (models.ts has how
   *  they're named). It also opens the rest of each one's route: list one InferHub model and any InferHub model works. */
  models?: Record<string, string>;
  /** The most to pay for a model whose price can jump, in dollars per million tokens in and out, and the model that takes
   *  over when nobody sells it for that (or has room). Full names, as in `models`. The route has to take InferHub's price
   *  cap headers. */
  caps?: Record<string, { in: number; out: number; then: string }>;
  /** What a week of the operator's Claude plan is worth at API prices, in dollars. With it, an agent spending the plan too fast
   *  pings the operator (pace.ts); without it, none does. To measure it, set the Claude calls in the model call logs, at API
   *  prices, against the plan's own 7d utilization header that came back with them, and do it again when the plan changes. */
  planWeekUsd?: number;
  /** APIs to reach models on besides Claude's login and InferHub, by route name (models.ts). */
  routes?: Record<string, Route>;
  /** The decisions API jev is asked on (../jev.ts), for the moderation addon and egress.ts's `full` checks: its URL and the
   *  environment variable holding its key. `prefer` is the providers to try first, and `failedHeader` the response header
   *  that names the ones a 502 came from ("a:-:unavailable,b:…"), so the retry can skip them. */
  decisions?: { url: string; key: string; prefer?: string[]; failedHeader?: string };
  /** The model auto mode's check runs on when Claude Code makes it itself (a session on a model that isn't Claude, or an
   *  agent being spawned), instead of Claude Sonnet on the login, which takes over when this one fails. Full name, as in `models`; DeepSeek (models.ts) unless set, "" to leave it on Claude. */
  judge?: string;
  /** Each model request the router sends, Claude's included, and what came back: the request's headers (not the login) and
   *  settings, the response's headers and usage/billing fields, never prompt or answer text. Left out, the core keeps them in
   *  the agent's logs/model/, where its status reads InferHub's bill. */
  onModelTraffic?: (entry: ModelTraffic) => void;
  /** What its agents may do (permissions.ts). */
  rules: Rules;
  /** Environment variables the bot keeps from everything its agents run, beyond DISCORD_TOKEN. */
  withheld?: string[];
  /** The instance's .env.<name> files that may be handed to a process with --env-file (nothing may read them). A project's
   *  own .env always may (session.ts). */
  handed: string[];
};

let current: Config | undefined;

export function configure(c: Config) {
  current = c;
}

export function config(): Config {
  if (!current) throw new Error("no instance configured: the instance's bot/instance.ts calls configure() before any agent starts");
  return current;
}
