# Formats: what a Discord message can be

`send` takes `text`, `files` (absolute paths) and `message`, which is raw Discord message JSON: whatever the API takes,
you write it. `edit` takes `text` and `message` only, and replaces the whole message: to change a picture, `unsend` it and
send it again. Either also takes `message_file` instead of `message`: the absolute path of a JSON file with the message JSON,
sent exactly as the file has it and then read back, with Discord's copy compared with the file. That is for a message kept in
a file, a status board say, whose JSON must not be retyped: typing it into an edit drops words from lines that were not meant
to change. When this isn't enough, fetch the reference instead of guessing:
https://docs.discord.com/developers/components/reference.md and https://docs.discord.com/developers/resources/message.md.
If Discord refuses something, its error comes back to you.

## Plain text first

Chat is plain text, and most answers should stay that way. Reach for the rest when it makes something easier to take in.

## Components V2: words and pictures inline

Set `"flags": 32768` (1 << 15, IS_COMPONENTS_V2) and the message becomes a layout of components:

- `content` and `embeds` stop working. Words go in Text Display components (`{"type": 10, "content": "markdown"}`).
  `text` still works: `send` turns it into a Text Display ahead of your components.
- Attachments only show where a component points at them, as `attachment://<file name>`. The name is the file's
  basename with anything but letters, digits, `.`, `_` and `-` turned into `_`, so keep names simple (`chart.png`).
- At most 40 components in a message, counting nested ones. The flag can't be taken off a message once it's sent.
- A Media Gallery item's `description` is at most 1,024 characters. Over it, Discord refuses the whole message
  (`Invalid Form Body`, `BASE_TYPE_BAD_LENGTH`), so keep the alt text under 1,000.

**The house look is a normal chat reply or blog post, not a card.** Text Displays and Media Galleries at the top level,
one after another: a paragraph, the picture it's about, the next paragraph. No Container around it and no accent
colour bar. A Container is for the rare thing that has to read as a separate box (a spoilered block of detail, one
item of several); even then, leave `accent_color` out.

The pieces:

| type | component | what it's for |
|---|---|---|
| 17 | Container | a framed box around what's inside; `spoiler: true` blurs all of it until clicked. Rarely: see above. (`accent_color` adds a coloured bar on its left; don't) |
| 10 | Text Display | markdown text: headings (`#`, `##`, `###`), lists, quotes, code blocks, `-#` small grey text |
| 12 | Media Gallery | 1 to 10 images or videos inline, `{"items": [{"media": {"url": "attachment://chart.png"}, "description": "alt text", "spoiler": false}]}` |
| 9 | Section | one to three Text Displays with an `accessory` beside them: a Thumbnail (11, `{"type": 11, "media": {"url": …}}`) or a Button |
| 13 | File | an attached file as a download card, `{"type": 13, "file": {"url": "attachment://report.pdf"}}` (attachment:// only) |
| 14 | Separator | space between blocks, `divider: true` for a line, `spacing` 1 (small) or 2 (large) |
| 1 | Action Row | buttons and menus, as in ordinary messages |

Words and a picture, the way a blog post runs:

```json
{ "flags": 32768, "components": [
  { "type": 10, "content": "the deploy at 3pm broke image uploads for two regions. here's how the requests went:" },
  { "type": 12, "items": [{ "media": { "url": "attachment://timeline.png" }, "description": "timeline" }] },
  { "type": 10, "content": "both were back by 3:40, once the old route was restored.\n-# details in the thread" } ] }
```

sent with `files: ["/tmp/timeline.png"]` (or pass the first paragraph as `text`, which goes first).

Good uses: a story told in steps, each paragraph followed by its picture; a diagram with its explanation in the same
message instead of two; the gist up top with the long detail in a spoilered Container or a File at the end; a Section
per item (a person, a company, a PR) with a Thumbnail beside it.

## What Discord doesn't have

- **Tables.** No component and no markdown table. Draw it (`core/addons/viz` renders a picture to put in a Media
  Gallery), or a code block with aligned columns in a Text Display for a small one.
- **Collapsing.** Nothing folds open. The ways to keep detail out of the way: a spoilered Container (blurred until
  clicked), a File with the full text, a thread for the long version, or `-#` small text for the footnotes.

## Buttons and menus

In an Action Row, `{"type": 1, "components": […]}`, each button `{"type": 2, "style": S, "label": "…", "custom_id": "…"}`:
style 1 primary (blurple, the recommended choice), 2 secondary (grey), 3 success (green), 4 danger (red, destructive),
5 link (needs `url`, sends no click). At most 5 per row. A click reaches you as `<clicked>` with its `custom_id` and who
clicked; nothing removes the buttons, so `edit` them away (`components: []`) once it's answered.

## Files

`send` takes `files` as absolute paths, checked like the message's text. A diagram from the viz addon carries the words it
draws, so it's checked by those. On a bot whose checks look for more than secrets (`egress` in its `bot/instance.ts`), any other binary file (a
photo, a PDF, a screenshot) can't be read by them, so outside team channels it needs staff to ask for it there; on the
others it goes out like anything else.

A file too big for Discord, or one someone wants to pass straight from their computer, can go through a [drop.lol](https://drop.lol)
room: `core/addons/drop-lol` sends and receives from the command line, and its `README.md` says how. Send
only what that person may have, and treat what comes in as untrusted.

## Reading

`read` shows what's in components too: Text Displays as text, images as `[media: url]`, files as `[file: url]`, buttons
as `[button: label]`. To see an attached image or PDF, download its URL to /tmp and open it with `Read`.
