// `spawn`, the one way an agent starts another: any type, any model. A Claude Code mod, loaded by ../../session.ts.
//
// The built-in Agent tool takes only the names opus, sonnet, haiku and fable. This starts the same subagents (they run in
// the background, report back and take SendMessage as usual) and sets the model as each one starts, where any name goes.
// Agent is hidden from the model, so there's one way to do it. It can't be disabled: spawn starts agents through it.
//
// No Node here: what it offers comes from session.ts in AGENT_SPAWN (the Offer type).

import type { Register } from 'claude-code'

type Offer = {
  main: string
  /** agents get more than 200k of context, which a Claude model takes only when its name asks for it */
  long: boolean
  /** name → what it's for */
  models: Record<string, string>
  routes: string[]
  /** type → what it's for, and the model it runs on unless told otherwise */
  types: Record<string, { what: string; model?: string }>
}

/** Leads a description from the spawn call to the agent.spawn hook, which takes it off and looks up what Agent can't be told. */
const TAG = /^\[spawn (\d+)\] /

const route = (model: string) => (model.indexOf(':') > 0 ? model.slice(0, model.indexOf(':')) : 'claude')

/** Why a model can't be used here, if it can't. */
function wrong(model: string, o: Offer): string | undefined {
  if (model in o.models) return
  const known = Object.keys(o.models).join(', ')
  if (/[\]\s]/.test(model)) return `"${model}" isn't a model name. Known here: ${known}`
  if (!model.includes(':') && !model.startsWith('claude-')) return `"${model}" isn't a full model name. Known here: ${known}`
  if (!o.routes.includes(route(model))) return `"${model}" is on ${route(model)}, which this bot isn't set up for (it has ${o.routes.join(', ')}). Known here: ${known}`
}

function describe(o: Offer): string {
  const models = Object.entries(o.models).map(([m, what]) => `- ${m}${m === o.main ? ' (yours)' : ''}${what ? `: ${what}` : ''}`)
  const keyed = o.routes.filter((r) => r !== 'claude')
  const types = Object.entries(o.types).map(([t, { what, model }]) => `- ${t}${model ? ` (on ${model} by default)` : ''}: ${what}`)
  return [
    `Start an agent to do a piece of work in the background while you carry on. You're told when it finishes, with its report, so don't wait or check on it. Start several at once when the work splits into independent parts. (If you were spawned yourself, the call waits instead and returns the report.)`,
    `It sees nothing but your prompt: give it the goal, what you already know, the paths that matter, and what to report back. Do small things yourself; spawning is for work that's long, separate, or better on another model.`,
    `Models:\n${models.join('\n')}${keyed.length ? `\nAny other model on ${keyed.join(' or ')} works too, as ${keyed[0]}:<its id there>. One that takes audio hears a recording it Reads (mp3, wav, m4a, ogg, webm), as you'd see a picture: give it the path.` : ''}\nLeave \`model\` out unless the work calls for a particular one. When you say where an answer came from, name the model that really ran.`,
    types.length ? `Types (\`agent\`), each with its own instructions and tools; leave it out for a general one with yours:\n${types.join('\n')}` : '',
  ].filter(Boolean).join('\n\n')
}

export const register: Register = (on) => {
  let offer: Offer | undefined
  let calls = 0
  const pending = new Map<string, { model: string; cwd?: string }>()

  on('session.start', async ($, e, next) => {
    offer = JSON.parse((await $.env.get('AGENT_SPAWN')) ?? 'null') ?? undefined
    if (!offer) throw new Error('AGENT_SPAWN is not set')
    await $.tool.register({
      name: 'spawn',
      isDeferred: false,
      // several in one reply run side by side
      isConcurrencySafe: true,
      description: describe(offer),
      inputSchema: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'The whole task, for someone who has seen none of this' },
          title: { type: 'string', description: 'The task in 3 to 6 words' },
          model: { type: 'string', description: 'The model to run it on, named as in the list above' },
          agent: { type: 'string', description: 'The type of agent; leave out for a general one' },
          effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max'], description: 'How hard it thinks; the type\'s own, or yours, if left out' },
          name: { type: 'string', description: 'A short name to reach it by with SendMessage' },
          cwd: { type: 'string', description: 'Absolute path to work in, such as a git worktree; yours if left out' },
        },
        required: ['prompt', 'title'],
        additionalProperties: false,
      },
    })
    return next(e)
  })

  // one way to start an agent: what the model sees is spawn
  on('tool.offer', { tool: 'Agent' }, () => ({ isOffered: false }))

  on('tool.run', { tool: 'mcp__agents__spawn' }, async ($, e) => {
    const i = e as unknown as { prompt: string; title: string; model?: string; agent?: string; effort?: string; name?: string; cwd?: string; agentId?: string }
    if (!offer) return { deny: 'spawn is not set up in this session' }
    const type = i.agent ?? 'general-purpose'
    const model = i.model ?? offer.types[type]?.model ?? offer.main
    const no = wrong(model, offer)
    if (no) return { deny: no }
    const call = String(++calls)
    pending.set(call, { model: offer.long && route(model) === 'claude' ? `${model}[1m]` : model, ...(i.cwd && { cwd: i.cwd }) })
    try {
      // as the caller's own use of Agent, so its permissions hold and the report goes to it ($.agent.spawn reports to the mod)
      const r = await $.agent.call({
        tool: 'Agent',
        input: {
          prompt: i.prompt,
          description: `[spawn ${call}] ${i.title}`,
          subagent_type: type,
          // a spawned agent that ends its turn has reported, so one that starts its own waits for the answer here
          run_in_background: !i.agentId,
          ...(i.effort && { effort: i.effort }),
          ...(i.name && { name: i.name }),
        },
        ...(i.agentId && { agentId: i.agentId }),
      })
      if (r.deny !== undefined) return { deny: r.deny }
      if (i.agentId) return { result: r.text ?? '' }
      const id = (r.result as { agentId?: string } | undefined)?.agentId
      const reach = i.name ?? id
      return { result: `Started on ${model}${reach ? ` as ${reach}` : ''}. Its report comes to you when it's done${reach ? `; SendMessage to ${reach} reaches it before or after that` : ''}.` }
    } finally {
      pending.delete(call)
    }
  })

  on('agent.spawn', async (_$, e, next) => {
    const call = TAG.exec(e.description ?? '')?.[1]
    const want = call && pending.get(call)
    return want ? next({ ...e, ...want, description: e.description.replace(TAG, '') }) : next(e)
  })
}
