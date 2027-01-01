import assert from "node:assert/strict";
import { test } from "node:test";
import { line } from "./tools.ts";

const message = { id: "1", type: 0, content: "what would it come to?", timestamp: "2026-01-01T10:00:00Z", author: { id: "2", username: "ann" }, embeds: [], attachments: [] };

test("a message read from a channel shows the thread on it", () => {
  const shown = line({ ...message, thread: { id: "1", name: "the answer", total_message_sent: 17 } } as never);
  assert.match(shown, /thread on this message: <#1> "the answer", 17 messages/);
  assert.doesNotMatch(line(message as never), /thread/);
});
