// What the moderation addon gives an agent: the cases its thresholds didn't settle, for judgment (what they did
// settle goes along too, without waking it), and `moderate`, to act on them or on what it sees itself.

import { discord, type Message as RestMessage } from "../../discord.ts";
import { config } from "../../agent/config.ts";
import { scrubText } from "../../agent/egress.ts";
import { attr, esc } from "../../agent/feature.ts";
import { channelArg, z, type Host, type Tool } from "../../agent/tools.ts";
import { kickScammer, learnLinks, onFlagged } from "./feature.ts";

const isStaff = (roles: string[], userId: string) => config().isStaff(roles, userId);

/** Hands flagged messages to the agent, as <moderation> notes. */
export function flagsTo(agent: { tell(xml: string, wakes: boolean): void; label(channel: string): string }) {
  onFlagged((f) => {
    const a = f.author;
    const attrs = [
      `report="${f.report ?? ""}"`,
      `settled="${f.settled}"`,
      `what="${f.what}"`,
      `did="${attr(f.did)}"`,
      `scores="${attr(f.scores)}"`,
      `channel="${f.message.channel}"`,
      `name="${attr(agent.label(f.message.channel))}"`,
      `message="${f.message.id}"`,
      `from="${attr(a.name)}"`,
      `uid="${a.id}"`,
      `username="${attr(a.username)}"`,
      `roles="${attr(a.roles.join(", "))}"`,
      `account-age="${attr(a.accountAge)}"`,
      ...(a.joined ? [`joined="${attr(a.joined)}"`] : []),
      ...(f.odd.length ? [`odd="${attr(f.odd.join("; "))}"`] : []),
      ...(f.message.replyingTo ? [`replying-to="${attr(f.message.replyingTo)}"`] : []),
    ];
    const text = f.message.text === undefined ? "(its words are withheld: it looks like prompt injection)" : esc(scrubText(f.message.text));
    const links = f.message.links.length ? `\nits links:\n${esc(scrubText(f.message.links.join("\n")))}` : "";
    agent.tell(`<moderation ${attrs.join(" ")}>\n${text}${links}\n</moderation>`, !f.settled);
  });
}

export function moderateTool(host: Host): Tool {
  const channel = channelArg;
  return {
    name: "moderate",
    description:
      "Moderate a public channel: after a <moderation> case, or on what you see yourself. delete a message; kick someone (they can rejoin, so it's for scams and spam accounts; with `mute_days` they're muted first, so rejoining doesn't let them post, which is for an unmistakable scammer); time someone out for up to an hour (a cooldown for someone attacking people); or leave it, recording that you looked. Staff are never acted on, and nobody with a role is kicked or timed out, since that can't be undone by rejoining. Every action carries your reason into Discord's audit log, and every decision, leave included, is written onto the case's report in your own channel (a new line there if there's no report), so a person can check it after.",
    shape: {
      action: z.enum(["delete", "kick", "timeout", "leave"]),
      reason: z.string().min(5).max(300).describe("Why, in a line a person checking later understands"),
      report: z.string().optional().describe("The case's `report` id from <moderation>"),
      channel: channel.optional().describe("delete: where the message is"),
      message_id: z.string().optional().describe("delete: the message"),
      user_id: z.string().optional().describe("kick or timeout: who"),
      scam_link: z.boolean().optional().describe("delete: the message's link is a scam's; remember it, so the next message with it is judged knowing that"),
      mute_days: z.number().int().min(1).max(28).optional().describe("kick: also mute them this long, in case they rejoin"),
      minutes: z.number().int().min(1).max(60).optional().describe("timeout: how long, up to 60"),
    },
    async run({ action, reason, report, channel: where, message_id, user_id, minutes, scam_link, mute_days }) {
      const gid = host.guildId();
      const audit = { "X-Audit-Log-Reason": encodeURIComponent(`agent: ${reason}`.slice(0, 500)) };
      const names = new Map((await discord<{ id: string; name: string }[]>(`/guilds/${gid}/roles`)).map((r) => [r.id, r.name]));
      const memberRoles = async (uid: string) => {
        const m = await discord<{ roles: string[] }>(`/guilds/${gid}/members/${uid}`).catch(() => undefined);
        return m && m.roles.map((r) => names.get(r) ?? r);
      };
      let done: string;
      if (action === "delete") {
        if (!where || !message_id) return "NOT DONE: delete needs channel and message_id.";
        if ((await host.scope(where)).kind !== "public") return "NOT DONE: only public channels are moderated; tickets and private channels are left to their people.";
        const m = await discord<RestMessage>(`/channels/${where}/messages/${message_id}`).catch(() => undefined);
        if (!m) return "NOT DONE: that message is already gone.";
        if (isStaff((await memberRoles(m.author.id)) ?? [], m.author.id)) return "NOT DONE: that's staff; tell them instead.";
        await discord(`/channels/${where}/messages/${message_id}`, { method: "DELETE", headers: audit });
        const learned = scam_link ? await learnLinks(gid, m.author.id, m.content) : [];
        done = `deleted ${m.author.username}'s message in <#${where}>${learned.length ? `, remembering ${learned.map((l) => `\`${l}\``).join(", ")}` : scam_link ? " (no link to remember: none found, or others here have posted it too)" : ""}`;
      } else if (action === "kick" || action === "timeout") {
        if (!user_id) return `NOT DONE: ${action} needs user_id.`;
        const roles = await memberRoles(user_id);
        if (!roles) return "NOT DONE: they're not in the server.";
        if (isStaff(roles, user_id)) return "NOT DONE: that's staff.";
        if (roles.length) return `NOT DONE: they have roles (${roles.join(", ")}), which a ${action === "kick" ? "kick takes away for good" : "timeout is too much for"}; tell staff instead.`;
        if (action === "kick") {
          done = `${await kickScammer(gid, user_id, audit, mute_days ?? 0)} <@${user_id}>`;
        } else {
          const mins = minutes ?? 10;
          await discord(`/guilds/${gid}/members/${user_id}`, {
            method: "PATCH",
            headers: audit,
            body: JSON.stringify({ communication_disabled_until: new Date(Date.now() + mins * 60_000).toISOString() }),
          });
          done = `timed out <@${user_id}> for ${mins} minutes`;
        }
      } else done = "left it";
      // after the fact, on the report a person reads
      const line = `-# 🤖 agent ${done}: ${reason}`;
      const out = process.env.DISCORD_OUTPUT_CHANNEL;
      if (out) {
        const r = report && (await discord<RestMessage>(`/channels/${out}/messages/${report}`).catch(() => undefined));
        const quiet = { flags: 1 << 2, allowed_mentions: { parse: [] } };
        if (r) await discord(`/channels/${out}/messages/${report}`, { method: "PATCH", body: JSON.stringify({ content: `${r.content}\n${line}`.slice(0, 2000), ...quiet }) }).catch(() => {});
        else await discord(`/channels/${out}/messages`, { method: "POST", body: JSON.stringify({ content: line, ...quiet }) }).catch(() => {});
      }
      host.log(`moderate: ${done}: ${reason}`);
      return `Done: ${done}. Written on the report.`;
    },
  };
}
