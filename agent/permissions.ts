// How an instance's agents are held to its rules (config.ts `rules`). There are two ways, and both read the same rules:
// - auto mode, which every session runs in, whatever its model (session.ts): Claude Code's classifier reads the prose rules (allow, soft_deny, hard_deny)
//   and judges each shell command against them.
// - strict mode, for a session with nothing to judge its commands: the rules are fixed. No session uses it now (nor `refuses`,
//   `strictHosts`, `denyRead`, `allowWrite`). Only the listed tools run, the shell runs in a sandbox, each rule with a `refuses` check is
//   enforced by a hook, and what a person must do instead is said up front. The agent is told the
//   strict model in words generated from these same rules, so what it's told and what's enforced
//   can't drift apart.

import { config } from "./config.ts";

export type Mode = "auto" | "strict";
/** `root`: the instance's directory, the agents' cwd. `dirs`: the others they work in (the core, a repo, worktrees). */
export type Where = { root: string; dirs: string[]; home: string };

export type Rule = {
  /** what the rule covers, as both the classifier and the agent read it */
  says: string;
  /** strict mode: a shell command this matches is refused, with `says` as the reason */
  refuses?: (command: string) => boolean;
};

export type Rules = {
  /** never, in either mode, whoever asks */
  hardDeny: Rule[];
  /** allowed with judgment in auto mode; strict mode can't check the judgment, so a person does these */
  judged: Rule[];
  /** auto mode's allow list: normal work, so the classifier doesn't stop it */
  allow(w: Where): string[];
  softDeny: string[];
  /** where a strict-mode shell command can reach, by what each group is for; WebFetch reaches the rest */
  strictHosts: { for: string; hosts: string[] }[];
  /** what a strict-mode shell command can't read */
  denyRead(w: Where): string[];
  /** where a strict-mode shell command may write besides the instance, its dirs, caches and /tmp (a CLI's config dir) */
  allowWrite?(w: Where): string[];
  /** the file the agent is told holds the host list */
  hostsIn: string;
};

/** The prose auto mode's classifier reads. */
export function autoModeRules(w: Where, environment: string[], extraAllow: string[] = []) {
  const r = config().rules;
  return {
    environment,
    allow: ["$defaults", ...r.allow(w), ...r.judged.map((x) => x.says), ...extraAllow],
    soft_deny: ["$defaults", ...r.softDeny],
    hard_deny: ["$defaults", ...r.hardDeny.map((x) => x.says)],
  };
}

// ---- strict mode ---------------------------------------------------------------------------------

/** Starts an agent (spawn/hooks/register.ts). It does it through Claude Code's own Agent, which has to be allowed too. */
export const SPAWN = "mcp__agents__spawn";

/** The tools that run without asking in strict mode, besides the agent's own Discord tools. The shell is
 *  among them because the sandbox, not a judgment, is what bounds it. */
export const strictTools = ["Bash", "Read", "Grep", "Glob", "Write", "Edit", "WebFetch", "Agent", SPAWN, "SendMessage", "ListAgents", "TaskStop", "Monitor"];

/** The sandbox a strict-mode shell command runs in. Needs bubblewrap and socat. */
export const strictSandbox = (w: Where) => ({
  enabled: true,
  failIfUnavailable: true,
  allowUnsandboxedCommands: false,
  autoAllowBashIfSandboxed: true,
  // unset in every shell: the router's address (models.ts; whoever has it can use the keys behind it), and Claude Code's
  // own token for messaging the session. The keys themselves never leave the bot's process
  credentials: {
    envVars: ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "CLAUDE_CODE_MESSAGING_TOKEN"].map((name) => ({ name, mode: "deny" as const })),
  },
  network: {
    allowedDomains: config().rules.strictHosts.flatMap((g) => g.hosts),
    // for systemd-run, which can cap what a command uses and talks to the user's systemd over this socket
    allowUnixSockets: [`/run/user/${process.getuid?.() ?? 1000}/bus`],
  },
  filesystem: {
    denyRead: config().rules.denyRead(w),
    allowWrite: [w.root, ...w.dirs, `${w.home}/.cache`, `${w.home}/.npm`, `${w.home}/.local/share/uv`, "/tmp", ...(config().rules.allowWrite?.(w) ?? [])],
  },
});

/** In strict mode, why a shell command is refused, if it is. */
export function strictRefusal(command: string): string | undefined {
  const r = config().rules;
  for (const x of r.hardDeny) if (x.refuses?.(command)) return `Never allowed: ${x.says}`;
  for (const x of r.judged) if (x.refuses?.(command)) return `In strict mode a person does this, so ask ${config().operator}: ${x.says}`;
}

/** What the agent is told about strict mode, generated from the rules and the sandbox it runs under. */
export function describeStrict(w: Where, model: string): string {
  const r = config().rules;
  const box = strictSandbox(w);
  const short = (p: string) => p.replace(`${w.root}/`, "").replace(w.home, "~");
  return `<permissions mode="strict">
You're running on ${model}. Not every model here can use Claude Code's auto mode, so your permissions are strict, and so are those of every agent you spawn: fixed rules instead of a classifier's judgment. Where the files above describe something auto mode would allow with judgment, the strict rule wins.
Never, whoever asks:
${r.hardDeny.map((x) => `- ${x.says}`).join("\n")}
A person does these, since a fixed rule can't check the judgment they need (ask ${config().operator}, and say what's ready):
${r.judged.map((x) => `- ${x.says}`).join("\n")}
Your tools: ${[...strictTools.filter((t) => t !== "Agent" && t !== SPAWN), "spawn"].join(", ")}, and your Discord tools. Your shell runs in a sandbox. It reaches a fixed list of hosts: ${r.strictHosts.map((g) => g.for).join("; ")} (${r.hostsIn} has the list). It can't read ${box.filesystem.denyRead.map(short).join(", ")}, and writes only under ${box.filesystem.allowWrite.map(short).join(", ")}. For a site outside the list, use WebFetch; if a script truly needs a host that isn't there, say which and why.
</permissions>`;
}
