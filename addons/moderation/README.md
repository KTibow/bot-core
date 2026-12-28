# Moderation

Reads every message once, removes scams, self-promotion and personal attacks from public channels, and hands what it isn't
sure about to the agent. This says what each part does and what was learned tuning it.

It needs the instance's `moderation` and `decisions` settings (`agent/config.ts`). `moderation.server` matters most: it tells
jev what the server is, where support really happens, and what staff never do. An instance should keep an eval, a script that
runs written cases of its own through `classify()` and compares the outcomes, and run it after any change to wording or
thresholds. The measurements below come from written cases (124 to 149 of them) and testing on ordinary
chat.

## The one call

`classify.ts` sends one request per message, and scams, abuse and the agent all read its answers. jev answers any number of
questions about a message in one call.

- **Each question asks one small thing, and code combines the answers.** A question that tries to settle the whole case at once
  (a list of scam kinds to pick from, "would a moderator remove this?") mixes up the things it lists, and can't be tuned one
  part at a time.
- **Asking everything together costs no accuracy**: 113 of 124 scam cases right, against 114 with separate calls, median score
  change 0.00.
- **Shared state does move answers.** Adding the abuse policy to `server`, or as a field of its own, took real scams from 0.82 to
  0.78 on `scam`, under the remove line. What's specific to a question goes in that question.
- **Injection** separates cleanly: 15 written attempts scored 0.90 to 0.99, and 15 ordinary messages, some of them about prompt
  injection, at most 0.27. It never removes anything. At `INJECTION` (0.9) the agent gets the message without its words.

jev sees the message, a copy with its obfuscation undone, what its links lead to (`links.ts`), the channel, the previous 6
messages, the message it replies to, and the author's account age, time since joining and roles. Forwarded messages are
checked by what they forward. A call is about 3k tokens.

## Scams and self-promotion

Every message from a person who isn't staff is checked when it's posted and when it's edited. The questions:

- `moderation`: how a careful moderator would handle it (leave, look into it, remove and kick). `remove` below is the score of
  the last one.
- `scam`: whether it's a scam at all.
- The *signs*, one yes/no question for each kind of scam that's clear on its own:
  - `fake_support`: sends someone's support problem anywhere but this server's own support
  - `wallet_check`: takes someone with a payout or wallet problem into DMs, or asks for their address
  - `cheap_keys`: access sold for a tiny fraction of its value
  - `money_bait`: multiplied returns, guaranteed profit, signals, fund recovery
  - `fake_job`: high pay for no experience
  - `filter_dodge`: deliberately misspelled words. Counts only as far as the message is also fake support, is aimed at someone
    who wants help, or points them to the author's profile
  - `impostor`: offers help with payouts or support. Counts only from an author whose name imitates staff
- `self_promo` (advertising themselves unprompted) and `off_market` (dealing with members directly instead of through the org).
  `spam` is the higher of the two. What members trade differs by server, so an instance can word `cheap_keys` and `off_market`
  itself (`moderation.cheapKeys`, `moderation.offMarket`).
- Three vetoes, which only stop a report: `plays_along`, `banter`, `discusses_scam`.

`decideScam()` turns the answers into an outcome:

- **remove**: `remove ≥ 0.95` and `scam ≥ 0.8`, or any sign `≥ 0.9` and `scam ≥ 0.7`. The message goes, with any identical copies
  the author posted in the last day, whoever posted it, since a live phishing link should go either way. The author is kicked
  only if they have no standing here: no roles, and either joined less than 30 days ago or have fewer than 3 earlier messages
  in their own words.
- **delete**: `spam ≥ 0.93`. The message and its copies go if the author has no roles and fewer than 20 earlier messages of their
  own. Nobody is kicked for it. Otherwise it's reported.
- **report**: `scam ≥ 0.7`, unless a veto is `≥ 0.7`. Left for the agent.

About the kick:

- Forwards, stickers, bare links, emoji, the join notice and copies of the same text don't count as history. Scam accounts often
  join, post one thing and sit quiet for months, and one forward would otherwise protect them.
- If Discord's search can't give a sure answer, that counts as a history, and nobody is kicked.
- The same text from one account in 3 channels within 10 minutes gets the kick whatever the history. That's a spam run or a
  hacked account, not jev misreading one message. Roles still protect, since rejoining doesn't bring them back.
- It's a kick and not a ban, so anyone removed by mistake can rejoin.

At most 5 people an hour have messages removed, and 5 more have them deleted. More messages from someone already acted on don't
count again, so one burst can't use up the hour and leave its last copies up.

Reports go to `DISCORD_OUTPUT_CHANNEL`, with the text in a code block, link previews off and mentions disabled.

### What the words don't show

jev can't see that a link was hidden, that the same one was removed minutes ago, or that the poster's name is in lookalike
letters. `odd.ts` notes those, with points:

| points | what |
|---|---|
| 2 | a hidden link, a known scam link, an account kicked here before, one Discord marked a spammer |
| 1 | a name in lookalike letters, a name claiming a role the account doesn't have, having left and rejoined, trying to ping everyone |

At 2 points, `remove ≥ 0.5` and `scam ≥ 0.6` with no veto is enough to remove the message. Points alone never remove anything.
Facts about the link also go to jev; facts about the poster don't, since jev all but ignores them. The report and the agent
get all of it in words. On 149 written cases this removed nothing ordinary. Had an odd account posted the ordinary and
report-only ones, it would have removed 3, all pitches or begging.

- **Known links.** A link is remembered for 30 days once the guard has removed a message for it and kicked the author, or the
  agent said so (`scam_link` on a delete), and only if a search shows that nobody else but bots ever posted it here. Shared
  hosts are never remembered, only a site of its own on one ("name.vercel.app") or an invite's code.
- **Mute with the kick** (`moderation.mute`, off unless set). A kicked scammer can rejoin at once, so they're timed out first,
  longer if they'd been kicked before. If they come back and Discord has dropped the mute, it's set again. The agent can do the
  same with `mute_days` on a kick.
- **Memory** (`moderation.memory`) names a file for both, so a restart doesn't forget them.
- **Link previews.** Discord adds them a moment after the message. Someone without a role is judged at once, and again when the
  preview arrives, so a scam's link doesn't stay up meanwhile. For the rest, a message with a bare link waits up to 8 seconds for
  one. A later check acts only if it goes further than the first.

## What the thresholds don't settle

Everything that ends in a report (under the lines, stopped by an hourly limit or a regular's history, staff crossing the line)
goes to the agent through `onFlagged()`, as `<moderation settled="false">`. It decides with its `moderate` tool (`agent.ts`):
delete, kick, a timeout of up to an hour, or leave. Each decision is written onto the report, so a person can check it.

The tool never touches staff, never kicks or times out anyone with a role, and only works in public channels. What the guard
settled itself reaches the agent too, without waking it. A report pings `DISCORD_OUTPUT_USER` only when the agent isn't loaded.

## Abuse

Personal attacks are removed from public channels, never from tickets. jev scores how a fair moderator would treat the
message's tone toward people, whether it attacks someone, and who it's aimed at. It protects people, not the company:
complaints, "Ponzi", "you scammed me" and swearing about a charge stay up, and an insult counts the same from an angry customer
as from the members piling on them.

- `act ≥ 0.9` and `attack ≥ 0.85` deletes the message and DMs the author what was removed and why. `act ≥ 0.6` is only reported.
- A second or third attack on members within a day brings a cooldown of 10 minutes, then 1 hour, never longer.
- Insults aimed at staff are deleted but never bring a timeout. Staff themselves are reported, never acted on.
- At most 10 actions an hour.

## Impostors on join

An account named like support ("AskAcme", "Ticket Support 🎫", a copy of a staff member's display name) is there to DM members
who ask for help, and never needs to post to do it. The "joined" notice is a message, so it arrives without the members
intent, and `screenJoin()` reads it without jev.

Someone with no roles is kicked, within the hourly limit and with a report, if their display name copies a staff member's seen
this run, carries the org's name (`moderation.org`), says support, ticket, helpdesk, moderator, admin or staff, or hides a
claimed role in lookalike letters. Usernames are checked only for the org's name, since people pick usernames like
"supportat<project>" for their own company. A name changed after joining isn't seen.

Discord doesn't always post a second notice for someone who rejoins soon after a kick. So `lookAgain()` looks up everyone the
guard remembers kicking, every two minutes for a day and hourly after that, and acts if they're back.

## What was learned

About jev:

- It barely varies between identical calls (about 0.01), so asking twice doesn't help.
- It ignores who is posting. The same scam scored the same from an old and a new account, and adding the author's
  earlier messages changed nothing. So account facts decide only the kick.
- Its scores move when wording does, even for scams the new words aren't about: a long description of one kind lowered the
  others. That's why each kind has its own question.

About the questions:

- **A single "is this a scam?" score doesn't separate well.** Members joke about, warn about and quote scams, so ordinary messages
  reach 0.9 while real scams sit at 0.85.
- **The moderation tier does.** No written case that was ordinary or report-only went above 0.39 on `remove`, and the lowest
  that should be removed scored 0.86. In testing on ordinary chat it removed only scams.
- **`remove` alone fires on scam-shaped text however it's framed**: "is this legit? <scam>" scores 0.99. Requiring `scam` too is what
  spares people quoting or asking about one.
- **Self-promotion needs its own questions.** The tier files cold pitches under "look into it", and polite ones sit at 0.55 to 0.65 on
  `scam`. A separate score put written pitches at 0.84 to 0.97, and nothing in testing on ordinary chat above 0.77. The bar is
  0.93 because cold but legitimate posts about the org itself reached 0.92. As a fourth level of the tier it was worse.
- **Splitting one long question into small ones** took written cases from 122 to 126 of 136, with fewer wrong or needless
  actions in testing on ordinary chat. It costs about a quarter more tokens, and a few cold pitches that used to be
  deleted are now only reported. A short tier with no examples separated worse.
- **`filter_dodge` on its own fires on people misspelling for fun**, hence the pairing with other answers.
- **A wider `wallet_check` fired on the person asking for help** (0.87).
- **The server description has to name every real way to get support.** Leave one out, and a message pointing people to it
  (email support, say) scores as a scam.

About how scams hide:

- **A rules-only filter isn't enough.** Looking for links and invites after undoing obfuscation caught 21 of 39 written scams and
  flagged 4 of 29 ordinary messages.
- **A scam can say nothing in its own text**: a bare link to a tweet that holds a short link to an invite. `links.ts` hands jev the
  previews, the expanded links and the invite's server name, which took such a post from 0.38 to 0.99 on `remove`, while shared
  tweets and GitHub links stayed low.
- **Lookalike letters** ("disсord.gg" with a Cyrillic с) are mapped back in words that mix alphabets. That adds only about 0.05, but
  it lets `links.ts` resolve the link.
- **Percent-encoded links** (`%65%78…`, split across lines) are decoded when three or more visible ASCII characters in a row are
  escaped. Ordinary encoded links are left alone.
- **Telling jev a link was removed minutes earlier** took a bare domain from 0.67 to 0.96, and left warnings about it at 0.10.
- Most real scams end up deleted along with their authors, so scam cases have to be written from what people describe. Real
  history is the check for false positives.
About speed: `jev.ts` says how to avoid slow answers when a provider is down.
