// What an agent is told. Its system prompt is whole files, concatenated in this order:
//   1. prompt.md   who it is and how it works; its own to edit
//   2. AGENTS.md   the instance's shared core: credentials, access, where things are
//   3. memory/*.md its notes, if it keeps any
//   4. common.md   common sense: the same for every agent of every bot
//   5. gpt.md how to write, when its main model is a GPT
//   6. changing.md how to change its own instructions, its code and this core: the same for every agent of every bot
// Each file says its facts once; anything big stays in files the agent reads or greps on demand.
// No include syntax: a file that needs another names it, and the agent reads it.

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";

export type Paths = { prompt: string; memory: string; agents: string };
export type Part = { path: string; text: string; hash: string };

/** bot/agent/... in a file means wherever this instance keeps it (a test can use copies of its own) */
const localize = (text: string, p: Paths) =>
  text.replaceAll(/(?<![\w./-])bot\/agent\/memory\//g, `${p.memory}/`).replaceAll(/(?<![\w./-])bot\/agent\/prompt\.md/g, p.prompt);

export function mainParts(p: Paths): Part[] {
  const memory = existsSync(p.memory)
    ? readdirSync(p.memory)
        .filter((f) => f.endsWith(".md"))
        .sort()
        .map((f) => `${p.memory}/${f}`)
    : [];
  return [p.prompt, p.agents, ...memory].filter(existsSync).map((path) => {
    const text = localize(readFileSync(path, "utf8"), p).trim();
    return { path, text, hash: createHash("sha256").update(text).digest("hex").slice(0, 16) };
  });
}

/** The core's own part, which every agent gets last whatever else its profile gives it (session.ts adds it). */
export const changing = (): Part => own("changing.md");

/** Common sense every agent gets, after its own parts (session.ts adds it). */
export const common = (): Part => own("common.md");

/** How to write, for GPT models: they qualify everything, and what they write teaches the agents that read it. */
export const gptStyle = (): Part => own("gpt.md");

function own(file: string): Part {
  const path = `${import.meta.dirname}/${file}`;
  const text = readFileSync(path, "utf8").trim();
  return { path, text, hash: createHash("sha256").update(text).digest("hex").slice(0, 16) };
}

export const block = (part: Part) => `<file path="${part.path}">\n${part.text}\n</file>`;
export const assemble = (parts: Part[]) => parts.map(block).join("\n\n");
