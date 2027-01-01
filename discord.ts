// The Discord REST client everything here shares. Needs DISCORD_TOKEN. (Optional: GUILD_ID.)

const API = "https://discord.com/api/v10";
const TOKEN = process.env.DISCORD_TOKEN;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** fetch with retries on 429 (honouring retry_after when given) and 5xx. */
export async function request(url: string, init: RequestInit, label: string): Promise<any> {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(url, init);
    if ((res.status === 429 || res.status >= 500) && attempt < 6) {
      const retryAfter = res.status === 429 ? Number((await res.json().catch(() => ({}))).retry_after) : NaN;
      await sleep(Number.isFinite(retryAfter) ? retryAfter * 1000 + 100 : attempt * 2000);
      continue;
    }
    if (!res.ok) throw new Error(`${label} ${res.status}: ${(await res.text()).slice(0, 300)}`);
    return res.status === 204 ? undefined : res.json();
  }
}

/** A setting from .env.discord, e.g. a channel id; throws if it's missing. */
export function setting(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`missing env ${name} (.env.discord)`);
  return value;
}

export function discord<T>(path: string, init: RequestInit = {}): Promise<T> {
  if (!TOKEN) throw new Error("missing env DISCORD_TOKEN");
  // a FormData body sets its own Content-Type, with the boundary
  const type = init.body instanceof FormData ? {} : { "Content-Type": "application/json" };
  const headers = { Authorization: `Bot ${TOKEN}`, ...type, ...(init.headers as Record<string, string>) };
  return request(`${API}${path}`, { ...init, headers }, `discord ${path}`);
}

/** Guild message search (newest first). Discord answers 202 with a retry_after while it indexes. */
export async function search<T = Message>(guildId: string, params: Record<string, string | string[]>): Promise<T[]> {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) for (const x of [v].flat()) q.append(k, x);
  for (let attempt = 1; ; attempt++) {
    const r = await discord<{ code?: number; retry_after?: number; messages?: T[][] }>(`/guilds/${guildId}/messages/search?${q}`);
    if (!r.code || attempt >= 5) return (r.messages ?? []).flat();
    await sleep((r.retry_after || 2) * 1000);
  }
}

export type User = { id: string; username: string; global_name?: string | null; discriminator?: string; avatar?: string | null; bot?: boolean };
export type Embed = {
  /** "rich" for one a message was sent with; anything else is Discord's preview of a link in it */
  type?: string;
  title?: string;
  description?: string;
  url?: string;
  color?: number;
  author?: { name: string; url?: string; icon_url?: string };
  footer?: { text: string; icon_url?: string };
  fields?: { name: string; value: string; inline?: boolean }[];
};
export type Attachment = { filename: string; url: string; size: number; content_type?: string; width?: number; height?: number };
export type Message = {
  id: string;
  type: number;
  content: string;
  timestamp: string;
  edited_timestamp?: string | null;
  author: User;
  mentions?: User[];
  embeds: Embed[];
  attachments: Attachment[];
  message_reference?: { message_id?: string; channel_id?: string; guild_id?: string };
  /** forwarded messages: `content` is empty, the forwarded text lives here */
  message_snapshots?: { message: Pick<Message, "content" | "embeds" | "attachments"> }[];
  components?: Component[];
  flags?: number;
  poll?: { question: { text?: string }; answers: { poll_media: { text?: string } }[] };
  /** the thread started from this message, when there is one */
  thread?: { id: string; name: string; message_count?: number; total_message_sent?: number };
};
export type Component = {
  type: number;
  content?: string;
  label?: string;
  url?: string;
  placeholder?: string;
  file?: { url?: string };
  media?: { url?: string };
  items?: { media?: { url?: string }; description?: string | null }[];
  options?: { label?: string }[];
  components?: Component[];
  accessory?: Component;
};
export type Channel = {
  id: string;
  name: string;
  type: number;
  position?: number;
  topic?: string | null;
  parent_id?: string;
  last_message_id?: string;
  permission_overwrites?: { id: string; type: number }[];
};

/** The bot's own user id. */
let me: Promise<string> | undefined;
export const botId = () => (me ??= discord<{ id: string }>("/users/@me").then((u) => u.id));

/** Unix seconds from a Discord snowflake id. */
export const snowflakeTime = (id: string) => Number(((BigInt(id) >> 22n) + 1420070400000n) / 1000n);

/** A link to the message a forward came from. Discord says where but not who wrote it. */
export function forwardSource(m: Pick<Message, "message_reference">) {
  const r = m.message_reference;
  return r?.channel_id && r.message_id ? `https://discord.com/channels/${r.guild_id ?? "@me"}/${r.channel_id}/${r.message_id}` : undefined;
}

/** What a message says outside `content`: Components V2 and polls, which would otherwise read as blank. */
export function richLines(m: Pick<Message, "components" | "poll">): string[] {
  const walk = (c: Component): string[] => [
    ...(c.content ? [c.content] : []),
    ...(c.file?.url ? [`[file: ${c.file.url}]`] : []),
    ...(c.media?.url ? [`[media: ${c.media.url}]`] : []),
    ...(c.items ?? []).map((i) => `[media: ${[i.media?.url, i.description].filter(Boolean).join(" ")}]`),
    ...(c.label ? [`[button: ${c.label}${c.url ? ` ${c.url}` : ""}]`] : []),
    ...(c.options?.length ? [`[menu: ${c.options.map((o) => o.label).join(" / ")}]`] : []),
    ...(c.components ?? []).flatMap(walk),
    ...(c.accessory ? walk(c.accessory) : []),
  ];
  const poll = m.poll ? [`[poll: ${m.poll.question.text ?? ""}: ${m.poll.answers.map((a) => a.poll_media.text).join(" / ")}]`] : [];
  return [...(m.components ?? []).flatMap(walk), ...poll];
}

/** The embeds a message was sent with, not the previews Discord adds for its links. */
export const sentEmbeds = (m: Pick<Message, "embeds">) => (m.embeds ?? []).filter((e) => !e.type || e.type === "rich");

/** An embed's words, all of them: author, title, description, fields, footer. */
export const embedText = (e: Embed) =>
  [e.author?.name, e.title, e.description, ...(e.fields ?? []).map((f) => `${f.name}: ${f.value}`), e.footer?.text].filter(Boolean).join("\n");

/** A message as the JSON that would send it again: what to start from to edit it. Discord's own additions
 *  (ids of its CDN copies, sizes, scan versions, flags it sets itself) are left out. */
export function editable(m: Pick<Message, "content" | "embeds" | "components"> & { flags?: number }) {
  const NOISE = new Set(["proxy_url", "proxy_icon_url", "content_scan_version", "flags"]);
  // on an image or file Discord fetched: what it found there, not what was sent
  const MEDIA = new Set(["width", "height", "content_type", "placeholder", "placeholder_version", "loading_state", "attachment_id"]);
  const clean = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(clean);
    if (!v || typeof v !== "object") return v;
    const media = "url" in v;
    return Object.fromEntries(Object.entries(v).filter(([k]) => !NOISE.has(k) && !(media && MEDIA.has(k))).map(([k, x]) => [k, clean(x)]));
  };
  const flags = (m.flags ?? 0) & (4 | 32768); // SUPPRESS_EMBEDS, IS_COMPONENTS_V2: the ones an edit carries
  return {
    ...(m.content && { content: m.content }),
    ...(sentEmbeds(m).length && { embeds: sentEmbeds(m).map((e) => clean(Object.fromEntries(Object.entries(e).filter(([k]) => k !== "type")))) }),
    ...(m.components?.length && { components: clean(m.components) }),
    ...(flags && { flags }),
  };
}

/** What a message forwards, as lines of text: where it came from, its words, embeds and attachment links. */
export function forwardLines(m: Pick<Message, "message_reference" | "message_snapshots">) {
  return (m.message_snapshots ?? []).flatMap(({ message: f }) => {
    const source = forwardSource(m);
    return [
      `[forwarded${source ? ` from ${source}` : ""}]`,
      f.content ?? "",
      ...(f.embeds ?? []).map((e) => `[embed: ${embedText(e)}]`),
      ...(f.attachments ?? []).map((a) => `[${a.filename}: ${a.url}]`),
    ].filter(Boolean);
  });
}
