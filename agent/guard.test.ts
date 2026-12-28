import assert from "node:assert/strict";
import { test } from "node:test";
import { configure } from "./config.ts";
import { guardTools, sleepsFor, type Profile } from "./session.ts";

configure({
  isStaff: () => false,
  operator: "the operator",
  handed: ["discord"],
  fence: ["/srv/bots/other"],
  rules: { hardDeny: [], judged: [], allow: () => [], softDeny: [], strictHosts: [], denyRead: () => [], hostsIn: "nowhere" },
});
const hook = guardTools({ root: "/srv/bots/mine", writable: ["/srv/bots/mine/"] } as Profile);
const run = async (tool_name: string, tool_input: Record<string, unknown>, more = {}) =>
  ((await hook({ hook_event_name: "PreToolUse", tool_name, tool_input, ...more } as never, undefined, {} as never)) as any).hookSpecificOutput;
const refused = async (command: string) => (await run("Bash", { command })).permissionDecision === "deny";

test("a command that only names a secrets file runs", async () => {
  for (const c of [
    "ls -la .env",
    "cd ~/x && ls -la .env* 2>/dev/null | awk '{print $5}'; date",
    "test -s ~/x/.env && echo yes",
    "until test -s x/.env; do true; done",
    "[ -f .env ] || echo 'no .env here'",
    "git check-ignore -v .env",
    "git commit -qm 'read keys from .env'",
    "grep -rn key --exclude='.env*' .",
    "curl -s https://example.com/raw/HEAD/.env.example",
    "cat > note.md <<'E'\nnever open .env files\nE\nls",
    "node --env-file=.env x.mjs",
    "node --env-file=$HOME/x/.env.discord x.mjs",
  ])
    assert.equal(await refused(c), false, c);
});

test("a command that could open one doesn't", async () => {
  for (const c of [
    "cat .env",
    "cat ~/x/.env.discord",
    "cat ~/bots/redact.txt",
    "wc -c <../redact.txt",
    "ls; cat .env",
    'echo "$(cat .env)"',
    "ls .env | xargs cat",
    "cat $(ls .env)",
    "ls .env | while read f; do cat $f; done",
    "grep KEY .env",
    "cut -d= -f1 .env",
    "cp .env /tmp/x",
    "printf 'A=1' > .env",
    "bash <<'E'\ncat .env\nE",
    "cat <<'E' | bash\ncat .env\nE",
    "cat > x <<E\n$(cat .env)\nE",
    "find . -name .env -exec cat {} +",
    "cat /home/me/.ssh/id",
  ])
    assert.equal(await refused(c), true, c);
  assert.equal((await run("Read", { file_path: "/x/.env" })).permissionDecision, "deny");
  assert.equal((await run("Grep", { pattern: "x", glob: ".env*" })).permissionDecision, "deny");
});

test("a short sleep runs once it can be backgrounded, and no command is changed on the way (each changed one would need a judge of its own)", async () => {
  const short = await run("Bash", { command: "sleep 3; npm test", description: "x" });
  assert.equal(short.permissionDecision, "deny");
  assert.match(short.permissionDecisionReason, /true; sleep/);
  assert.equal(short.updatedInput, undefined);
  assert.equal((await run("Bash", { command: "true; sleep 3; npm test" })).permissionDecision, undefined);
  assert.equal(await refused("sleep 10; date"), true);
  assert.equal((await run("Bash", { command: "sleep 60", run_in_background: true })).permissionDecision, undefined);
  assert.equal((await run("Bash", { command: "sleep 60" }, { agent_id: "a" })).permissionDecision, undefined);
  assert.deepEqual(["sleep 5", "sleep 1m", "sleep 5 5", "sleep $N", "ls", "sleep 0.5 && x"].map(sleepsFor), [5, 60, 10, Infinity, undefined, 0.5]);
});

test("files can be written anywhere but in a fenced directory or a secrets file", async () => {
  assert.equal((await run("Write", { file_path: "/home/me/elsewhere/a.md" })).permissionDecision, undefined);
  assert.equal((await run("Write", { file_path: "/srv/bots/other/a.md" })).permissionDecision, "deny");
  assert.equal((await run("Edit", { file_path: "/srv/x/.env" })).permissionDecision, "deny");
});
