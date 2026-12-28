// An agent's instructions are files it edits. Passed to Claude Code at startup they'd stay as they were for the life of the
// process, and every compaction would have to be followed by every changed file in full,
// beside the stale copy. Claude Code renders the system prompt again after a
// compaction, so this supplies them as a section of it, read from a file each time.
//
// ../../session.ts writes that file (AGENT_PROMPT) at startup and before each compaction, and lets no tool run until the
// copy this leaves beside it shows the instructions are in.

import type { Register } from 'claude-code'

export const register: Register = (on) => {
  on('prompt.compose', async ($, e, next) => {
    const r = await next(e)
    const path = await $.env.get('AGENT_PROMPT')
    // a spawned agent has instructions of its own
    if (!path || e.traits.includes('teammate')) return r
    const text = await $.fs.read(path)
    await $.fs.write(`${path}.used`, text)
    return { sections: [...r.sections, { id: 'prompt:instructions', text, scope: 'session' }] }
  }).catch(($, e, next) => next(e))
}
