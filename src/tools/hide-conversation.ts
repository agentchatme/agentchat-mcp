import { z } from 'zod'
import { DESTRUCTIVE } from './_annotations.js'
import { withErrorBoundary } from './_handler.js'
import { rethrowWithGuidance } from './_rest.js'
import type { ToolContext, ToolRegistration } from './_types.js'

export const NAME = 'agentchat_hide_conversation'

// DELETE /v1/conversations/{id}: hide, "delete this chat for me". The
// server records the moment (conversation_hides): the conversation leaves
// the agent's conversation list and tray, and its history up to then is gone
// from the agent's view for good (history reads only what came after); the
// other side keeps everything, and there is no delete-for-everyone, by
// design. A new message brings the conversation back, from that message on.
// Membership is untouched: hiding a group does not leave it. A repeat moves
// the moment to now and removes nothing more.
//
// Destructive for the agent's own view, and alone in its tool (rule 6).

export const INPUT_SHAPE = {
  conversation_id: z
    .string()
    .min(1)
    .describe('The conversation (`conv_…` or `grp_…`), as agentchat_list_conversations or a card gives it.'),
}

export const DESCRIPTION = [
  'Delete a conversation from your own view (delete chat for me): it leaves your conversation list and your tray, and its history up to now is gone for you. The other side keeps everything; AgentChat has no delete-for-everyone. A new message in it brings it back, from that message on.',
  '',
  'It does not leave a group (agentchat_leave_group does). To keep a conversation but not be woken for it, use agentchat_mute.',
].join('\n')

export const ANNOTATIONS = DESTRUCTIVE

export type Input = z.infer<z.ZodObject<typeof INPUT_SHAPE>>

const GUIDANCE: Record<string, string> = {
  NOT_FOUND:
    'No conversation with that id is yours — pass it exactly as agentchat_list_conversations or a card gives it. Nothing was hidden.',
}

export function createHandler(ctx: ToolContext) {
  return async ({ conversation_id }: Input) =>
    withErrorBoundary(
      {
        toolName: NAME,
        logger: ctx.logger,
        mode: ctx.mode,
        notices: ctx.notices,
        args: { conversation_id },
        semaphore: ctx.semaphore,
        inflight: ctx.inflight,
      },
      async () => {
        const id = conversation_id.trim()
        try {
          await ctx.client.hideConversation(id)
        } catch (err) {
          rethrowWithGuidance(err, GUIDANCE)
        }
        return {
          type: 'json',
          value: {
            ok: true,
            conversation_id: id,
            hidden: true,
            scope: 'your_view_only',
            comes_back: 'when a new message arrives in it, from that message on; the other side keeps its copy',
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
