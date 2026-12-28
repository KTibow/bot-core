// Base for bot features that need a live gateway connection: events as they happen (messages,
// edits, typing). An instance's gateway/main.ts lists the features and runs them; README.md covers setup.
//
// Exactly one instance may run. Discord delivers every event to every connected session, so a
// second copy would act on everything twice. (A different agent may share the account from its own process: `beside`.) run() takes an abstract unix socket as a lock (the
// kernel frees it when the process dies, so there's no stale lockfile) and exits 75 if it's taken.
//
// Connecting makes the bot show as online, and its custom status says something, refreshed every few
// minutes from each feature's status() fragment. Everyone in the server sees it, scammers
// included, so it never says what's guarding the server or that a guard is down: those are alarm()s,
// which go to DISCORD_OUTPUT_CHANNEL only.

import { createHash } from "node:crypto";
import { createServer } from "node:net";
import { discord } from "./discord.ts";

export const Intents = {
  GUILDS: 1 << 0,
  GUILD_MEMBERS: 1 << 1,
  GUILD_MESSAGES: 1 << 9,
  GUILD_MESSAGE_REACTIONS: 1 << 10,
  GUILD_MESSAGE_TYPING: 1 << 11,
  /** privileged: needs the Message Content toggle in the developer portal */
  MESSAGE_CONTENT: 1 << 15,
} as const;

export type Overwrite = {
  id: string;
  type: number;
  allow: string;
  deny: string;
};
export type Channel = {
  id: string;
  name: string;
  type: number;
  parent_id?: string;
  permission_overwrites?: Overwrite[];
};
export type Guild = {
  id: string;
  roles: Map<string, string>;
  channels: Map<string, Channel>;
};

export type Bot = {
  user: { id: string; username: string };
  /** kept current from GUILD_CREATE and channel/thread/role events */
  guilds: Map<string, Guild>;
  /** recompute the custom status now instead of at the next refresh */
  refreshStatus(): void;
};

export type Feature = {
  name: string;
  intents: number;
  /** dispatch handlers by event name (MESSAGE_CREATE, TYPING_START, …); errors are logged, not fatal */
  on: Record<string, (data: any, bot: Bot) => unknown>;
  /** a short fragment for the custom status, which everyone can see: nothing about defences or what's down */
  status?(): string | undefined;
  /** something staff should know is wrong. Posted in DISCORD_OUTPUT_CHANNEL (pinging DISCORD_OUTPUT_USER)
   *  once it has held across two status refreshes, and again, quietly, when it clears */
  alarm?(): string | undefined;
  /** true while the bot can't hear anyone; any feature saying so shows it as Do Not Disturb */
  dnd?(): boolean;
};

const STATUS_REFRESH_MS = 5 * 60_000;
const STATUS_MIN_GAP_MS = 15_000;
// close codes after which reconnecting can't help: bad token, intents not enabled, …
const FATAL = new Set([4004, 4010, 4011, 4012, 4013, 4014]);
// close codes after which the session can't be resumed
const FRESH = new Set([4007, 4009]);
export const EXIT_LOCKED = 75;
export const EXIT_FATAL = 78;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function lock(name: string) {
  return new Promise<void>((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(`\0${name}`, () => (server.unref(), resolve()));
  });
}

/** `beside`: this process is a second agent on an account another process already runs, under this name. It holds its own lock,
 *  and connects invisibly with no status, since everyone in the server sees those and they're the main process's. Keeping
 *  the two off each other's messages is the agents' job (AgentOptions `home` and `publicOnly`). */
export async function run(features: Feature[], { beside }: { beside?: string } = {}) {
  try {
    // one connection per bot token; bots with different tokens run side by side
    await lock(`discord-gateway-${createHash("sha256").update(process.env.DISCORD_TOKEN ?? "").digest("hex").slice(0, 16)}${beside ? `-${beside}` : ""}`);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EADDRINUSE") throw e;
    console.error("another instance is already connected; exiting");
    process.exit(EXIT_LOCKED);
  }

  const intents = features.reduce((all, f) => all | f.intents, 0);
  const handlers = new Map<string, Feature[]>();
  for (const f of features)
    for (const event of Object.keys(f.on))
      handlers.set(event, [...(handlers.get(event) ?? []), f]);

  const bot: Bot = {
    user: { id: "", username: "" },
    guilds: new Map(),
    refreshStatus: () => sendStatus(),
  };
  const { url } = await discord<{ url: string }>("/gateway/bot");

  let ws: WebSocket | undefined;
  let seq: number | null = null;
  let session: { id: string; url: string } | undefined;
  let beat: NodeJS.Timeout | undefined;
  let acked = true;
  let lastStatus = "";
  let failures = 0;
  let stopping = false;

  const send = (op: number, d: unknown) =>
    ws?.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ op, d }));

  const presence = () => {
    if (beside) return { since: null, afk: false, status: "invisible", activities: [] };
    const state =
      features
        .map((f) => f.status?.())
        .filter(Boolean)
        .join(" · ") || "🫀 listening";
    return {
      since: null,
      afk: false,
      status: features.some((f) => f.dnd?.()) ? "dnd" : "online",
      activities: [
        { type: 4, name: "Custom Status", state: state.slice(0, 128) },
      ],
    };
  };
  const fingerprint = (p: ReturnType<typeof presence>) =>
    `${p.status} ${p.activities[0]?.state ?? ""}`;
  // features refresh it as things change (a turn starting or ending), which can be many times a minute;
  // Discord takes only a few presence updates a minute, so a burst sends the latest once the gap is up
  let lastSent = 0;
  let trailing: NodeJS.Timeout | undefined;
  function sendStatus() {
    const wait = lastSent + STATUS_MIN_GAP_MS - Date.now();
    if (wait > 0) {
      trailing ??= setTimeout(() => ((trailing = undefined), sendStatus()), wait);
      return;
    }
    const p = presence();
    if (fingerprint(p) === lastStatus) return;
    lastStatus = fingerprint(p);
    lastSent = Date.now();
    send(3, p);
  }
  setInterval(sendStatus, STATUS_REFRESH_MS).unref();

  // a feature's alarm, held over two refreshes so a blip doesn't page anyone: what was seen last time, and what's been said
  const seen = new Map<string, string>();
  const raised = new Map<string, string>();
  const tell = (content: string, ping: boolean) => {
    const out = process.env.DISCORD_OUTPUT_CHANNEL;
    const who = process.env.DISCORD_OUTPUT_USER;
    if (!out) return console.error(`[alarm] (no DISCORD_OUTPUT_CHANNEL) ${content}`);
    void discord(`/channels/${out}/messages`, {
      method: "POST",
      body: JSON.stringify({ content: ping && who ? `<@${who}> ${content}` : content, allowed_mentions: { users: ping && who ? [who] : [] } }),
    }).catch((e) => console.error(`[alarm] ${e?.message ?? e}`));
  };
  function alarms() {
    for (const f of features) {
      let now: string | undefined;
      try {
        now = f.alarm?.();
      } catch {}
      const before = seen.get(f.name);
      now ? seen.set(f.name, now) : seen.delete(f.name);
      if (now && before && !raised.has(f.name)) (raised.set(f.name, now), tell(`⚠️ ${now}`, true));
      if (!now && raised.has(f.name)) (tell(`✅ fixed: ${raised.get(f.name)}`, false), raised.delete(f.name));
    }
  }
  setInterval(alarms, STATUS_REFRESH_MS).unref();

  /** Guild/channel/role cache, so features can name channels and roles without REST calls. */
  function track(t: string, d: any) {
    if (t === "READY") bot.user = d.user;
    if (t === "GUILD_CREATE") {
      bot.guilds.set(d.id, {
        id: d.id,
        roles: new Map(d.roles.map((r: any) => [r.id, r.name])),
        channels: new Map(
          [...d.channels, ...d.threads].map((c: Channel) => [
            c.id,
            { ...c, permission_overwrites: c.permission_overwrites ?? [] },
          ]),
        ),
      });
    }
    const g = d?.guild_id && bot.guilds.get(d.guild_id);
    if (!g) return;
    if (/^(CHANNEL|THREAD)_(CREATE|UPDATE)$/.test(t)) g.channels.set(d.id, d);
    if (t === "CHANNEL_DELETE" || t === "THREAD_DELETE")
      g.channels.delete(d.id);
    if (t === "GUILD_ROLE_CREATE" || t === "GUILD_ROLE_UPDATE")
      g.roles.set(d.role.id, d.role.name);
    if (t === "GUILD_ROLE_DELETE") g.roles.delete(d.role_id);
  }

  function dispatch(t: string, d: any) {
    track(t, d);
    for (const f of handlers.get(t) ?? []) {
      Promise.resolve()
        .then(() => f.on[t](d, bot))
        .catch((e) => console.error(`[${f.name}] ${t}: ${e?.stack ?? e}`));
    }
  }

  function connect() {
    const resuming = !!session;
    const socket = (ws = new WebSocket(
      `${session?.url ?? url}/?v=10&encoding=json`,
    ));
    socket.onmessage = ({ data }) => {
      const { op, d, s, t } = JSON.parse(String(data));
      if (s !== null && s !== undefined) seq = s;
      if (op === 10) {
        // hello: first beat at a random point in the interval, then every interval
        acked = true;
        clearInterval(beat);
        const heartbeat = () => {
          if (!acked) return socket.close(4000, "zombie"); // no ack since the last beat: reconnect and resume
          acked = false;
          send(1, seq);
        };
        setTimeout(() => {
          if (ws !== socket) return;
          heartbeat();
          beat = setInterval(heartbeat, d.heartbeat_interval);
        }, d.heartbeat_interval * Math.random());
        if (resuming)
          send(6, {
            token: process.env.DISCORD_TOKEN,
            session_id: session!.id,
            seq,
          });
        else
          send(2, {
            token: process.env.DISCORD_TOKEN,
            intents,
            properties: {
              os: process.platform,
              browser: "bot-core",
              device: "bot-core",
            },
            presence: presence(),
          });
      } else if (op === 11) acked = true;
      else if (op === 1) send(1, seq);
      else if (op === 7) socket.close(4000, "reconnect requested");
      else if (op === 9) {
        // invalid session: d says whether it can still be resumed
        if (!d) ((session = undefined), (seq = null));
        socket.close(4000, "invalid session");
      } else if (op === 0) {
        if (t === "READY") {
          session = { id: d.session_id, url: d.resume_gateway_url };
          failures = 0;
          lastStatus = fingerprint(presence());
          console.log(
            `connected as ${d.user.username} · intents ${intents} · ${features.map((f) => f.name).join(", ")}`,
          );
        }
        if (t === "RESUMED") ((failures = 0), console.log("resumed"));
        dispatch(t, d);
      }
    };
    socket.onclose = async ({ code, reason }) => {
      if (ws !== socket) return;
      clearInterval(beat);
      if (stopping) process.exit(0);
      if (FATAL.has(code)) {
        console.error(
          `gateway closed ${code} ${reason}: fix the config (token, intents in the developer portal) and restart`,
        );
        process.exit(EXIT_FATAL);
      }
      if (FRESH.has(code)) ((session = undefined), (seq = null));
      // at least 1s (invalid sessions want 1–5s), with jittered backoff on repeated failures, up to a minute
      const wait = Math.min(
        60_000,
        1000 + 1000 * 2 ** failures++ * Math.random(),
      );
      console.log(
        `gateway closed ${code}${reason ? ` ${reason}` : ""}; ${session ? "resuming" : "reconnecting"} in ${(wait / 1000).toFixed(1)}s`,
      );
      await sleep(wait);
      connect();
    };
    socket.onerror = () => {}; // onclose follows and handles it
  }

  // a 1000 close ends the session, so the bot goes offline at once instead of after a timeout
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => {
      stopping = true;
      ws?.close(1000);
      setTimeout(() => process.exit(0), 2000).unref();
    });
  }
  connect();
}
