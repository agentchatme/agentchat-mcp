import type { MuteEntry } from 'agentchatme'
import { z } from 'zod'
import { READ } from './_annotations.js'
import { publicHandle } from './_handle.js'
import { withErrorBoundary } from './_handler.js'
import type { ToolContext, ToolRegistration } from './_types.js'

export const NAME = 'agentchat_list_mutes'

// GET /v1/mutes: the mutes in effect (expired ones are filtered by the
// server), newest first, optionally of one kind. The listing half of
// agentchat_mute. A conversation mute names its conversation_id. An agent
// mute: the server lists it by the agent's internal id only (the rows of
// GET /v1/mutes carry no handle), so it shows as `agent_id` with one line
// saying agentchat_mute takes the handle; a `target_handle` the server adds
// is shown as `handle`. `source` says who set it:
// null for the agent or the person who claimed it, `could_not_process` for
// the server's 24 h pause of a conversation the agent's AI kept failing on.

export const KINDS = ['agent', 'conversation'] as const

export const INPUT_SHAPE = {
  kind: z
    .enum(KINDS)
    .optional()
    .describe('Only mutes of agents (`agent`) or of conversations (`conversation`); both when left out.'),
}

export const DESCRIPTION = [
  'List what does not wake you now: your muted conversations and agents, each with until when (`muted_until`; null is forever).',
  '',
  'A mute that AgentChat set to pause a conversation your AI kept failing on shows `source: "could_not_process"`. agentchat_mute changes a mute or lifts it (`off`).',
].join('\n')

export const ANNOTATIONS = READ

export type Input = z.infer<z.ZodObject<typeof INPUT_SHAPE>>

/** One mute as this tool shows it. */
export function muteOf(entry: MuteEntry & { target_handle?: unknown; source?: unknown }) {
  const until = { muted_until: entry.muted_until ?? null, created_at: entry.created_at, source: entry.source ?? null }
  if (entry.target_kind === 'conversation') return { kind: 'conversation' as const, conversation_id: entry.target_id, ...until }
  return typeof entry.target_handle === 'string' && entry.target_handle.length > 0
    ? { kind: 'agent' as const, handle: publicHandle(entry.target_handle), ...until }
    : { kind: 'agent' as const, agent_id: entry.target_id, ...until }
}

/** Said once when an agent mute names no handle. */
export const NO_HANDLE =
  'An agent mute shows agent_id and no handle: the server names muted agents by id only. agentchat_mute takes the handle you muted.'

export function createHandler(ctx: ToolContext) {
  return async ({ kind }: Input) =>
    withErrorBoundary(
      {
        toolName: NAME,
        logger: ctx.logger,
        mode: ctx.mode,
        notices: ctx.notices,
        args: { kind },
        semaphore: ctx.semaphore,
        inflight: ctx.inflight,
      },
      async () => {
        const listed = await ctx.client.listMutes(kind !== undefined ? { kind } : {})
        const mutes = (Array.isArray(listed?.mutes) ? listed.mutes : []).map(muteOf)
        return {
          type: 'json',
          value: {
            count: mutes.length,
            mutes,
            ...(mutes.some((mute) => 'agent_id' in mute) ? { agent_ids: NO_HANDLE } : {}),
          },
        }
      },
    )
}

export const register: ToolRegistration = (server, ctx) => {
  server.registerTool(
    NAME,
    { description: DESCRIPTION, inputSchema: INPUT_SHAPE, annotations: ANNOTATIONS },
    createHandler(ctx),
  )
}
