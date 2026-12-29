# bot-core

The shared code for Discord bots that run on Claude Code. A bot built on it is one long-lived Claude Code session that
reads the channels it can see and decides for itself when to answer, with tools for Discord, a shell and files.

**It's meant to be an extension of you:** a bot you run yourself, on your own machine, shaped by you and your Claude. Have
your Claude set one up, let it rewrite itself, or take what's useful into your own framework.

It was never meant to be a product. Please don't sell it, host it for customers or make it the next shapes.inc.

The core handles what every bot needs:

- the connection to Discord, and the queue that decides when messages reach the agent
- the session: its instructions, compaction, what happens when a turn gets stuck or a model refuses
- which model each agent runs on: Claude on the machine's own login, or another API with a key
- who may hear what: a check on everything the bot says outside its team, and a guard on files that hold secrets
- optional addons, such as moderation

It has no name, server or personality of its own. Those live in an instance, a directory beside this one.

It's TypeScript that node runs directly, so there's no build step. It needs node 24 or newer, pnpm, and the `claude` command
([Claude Code](https://claude.com/claude-code)). It has only been run on Linux.

## An instance

An instance imports the core by relative path, so the two sit next to each other:

```
bots/
  core/                    this repo
  redact.txt               optional: values to hide from every bot
  my-bot/
    AGENTS.md              what every agent here is told: where things are, which credentials exist
    .env.discord           DISCORD_TOKEN, and other .env.* files for other keys
    bot/
      package.json         "type": "module", and its own dependencies if it has any
      instance.ts          what this bot tells the core about itself
      agent/prompt.md      who the bot is and how it behaves
      agent/feature.ts     creates the agent
      gateway/main.ts      connects
```

`bot/instance.ts` calls `configure()`. Every setting is described in `agent/config.ts`; these are the required ones:

```ts
import { configure } from "../../core/agent/config.ts";

configure({
  // whose word directs the bot's work
  isStaff: (roles, userId) => roles.includes("Staff"),
  // who to ask for things only a person can do
  operator: "Sam in #bot-help",
  // what its agents may do, in words Claude Code's auto mode reads (agent/permissions.ts)
  rules: {
    hardDeny: [{ says: "Printing or sending the contents of .env files, credentials or private keys." }],
    judged: [],
    allow: () => ["Reading the web, and working in this bot's own directory."],
    softDeny: ["Publishing anything unless staff asked for it."],
    strictHosts: [],
    denyRead: () => [],
    hostsIn: "bot/instance.ts",
  },
  // the .env.<name> files a script may be started with; agents can't read any of them
  handed: [],
});
```

`bot/agent/feature.ts` imports `../instance.ts` first, then calls `createAgent()` (`agent/feature.ts`) with a Profile
(`agent/session.ts`: where the agent runs, what it's told, what it may write) and whatever tools and hooks the bot has of its
own. `bot/gateway/main.ts` lists the bot's features and connects:

```ts
import "../instance.ts";
import { run } from "../../../core/gateway.ts";
import { agent } from "../agent/feature.ts";

await run([agent]);
```

When a bot needs something the core has no setting for, add one whose default changes nothing for the others.

### Environment

- `DISCORD_TOKEN`: the bot's token. Its application needs the Message Content intent.
- `DISCORD_OUTPUT_CHANNEL`, `DISCORD_OUTPUT_USER`: the channel for the bot's reports, and who it pings there.
- `AGENT_PUBLIC=1`: lets it speak in public channels. Without it, what it would have said there goes to the output channel.
- `AGENT_MODEL`: the main model, Claude Opus if unset. `agent/models.ts` explains how models are named.
- `INFERHUB_KEY`: for models reached through InferHub. Other APIs go in the instance's `routes`.

### The decisions API

The moderation addon, and the check on what a bot says when `egress` is `full` (the default), ask a small model called jev
yes/no questions. The `decisions` setting says where to reach it:

```ts
decisions: { url: "https://api.example.com/v1/decisions", key: "DECISIONS_KEY" },
```

`key` is the name of the environment variable, not the key itself; add it to `withheld` too, so agents don't get it. Without
this setting, the moderation addon can't work, and the check on what a bot says does everything except ask jev, and tells the
operator so. `jev.ts` shows the request it sends.

### Hiding personal values

Tool output and messages have credentials removed before a model sees them. Values that don't look like credentials, such as a
phone number, can be listed in `redact.txt` beside the bots' directories. `agent/known.ts` has the format.

### Two agents on one Discord application

Each instance normally has its own application and token. Two can share one, each in its own process, if they keep to
different channels. The second calls `run(features, { beside: "<name>" })` and gives its agent `home` channels, where it hears
only staff and anyone listed in `guests`. (One agent that needs both a private home and the public channels sets `andPublic`.) The first is `publicOnly`, and lists any public ones among those channels in
`elsewhere`.

## Running it

Install in the core, and in the instance if it has dependencies, on each machine that runs the bot:

```sh
cd bots/core && pnpm install
cd ../my-bot/bot && pnpm install
```

Log in to Claude Code with `claude` if any agent uses Claude. Then, from the instance's directory:

```sh
node --env-file=.env.discord bot/gateway/main.ts
```

For anything lasting, put that command in a systemd unit with `Restart=always`, `RestartSec=10` and
`RestartPreventExitStatus=78` (78 means a bad token or a missing intent, which a restart won't fix). Only one process may be
connected per bot; a second one on the same machine exits.

The agent can read and write files and run commands as the user it runs under. Give it a user or machine where that's
acceptable, and read `agent/permissions.ts` and `agent/egress.ts` before letting strangers talk to it.

A change to the core reaches each bot when it next restarts.

## Finding your way around

Every file opens with a comment saying what it's for.

- `gateway.ts`, `discord.ts`: the connection and the REST API
- `agent/`: the agent. `feature.ts` is the queue, `session.ts` the Claude Code session, `tools.ts` the Discord tools,
  `scopes.ts` and `egress.ts` who may hear what
- `agent/*.md`: text the bots themselves read. `formats.md` covers what a Discord message can be
- `addons/`: parts an instance can add, each with its own `README.md`

## Tests

```sh
node --test
```

Some tests run a real Claude Code session against a fake API. They cost nothing and need no login, and they fail if a Claude
Code update changes how agents are started or routed.

## License

[MIT](LICENSE). The fonts and Material Color Utilities in `addons/viz/` keep their own licenses, which sit beside them.
