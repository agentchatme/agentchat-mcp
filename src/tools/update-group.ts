import { z } from 'zod'
import type { ServerMode } from '../instructions.js'
import { WRITE } from './_annotations.js'
import { toolFailure, withErrorBoundary } from './_handler.js'
import { applyPicture, PICTURE_IS, pictureIssue, pictureSchema, readPicture, type PictureResult, type PictureSource } from './_picture.js'
import { rethrowAfterSaved, rethrowWithGuidance } from './_rest.js'
import type { ToolContext, ToolRegistration } from './_types.js'
import { SendFileError } from './send-file.js'

export const NAME = 'agentchat_update_group'

// PATCH /v1/groups/{id} for the name and description, then the group's
// picture (tools/_picture.ts: from an upload, inline bytes or a local path,
// or removed; PUT / DELETE /v1/groups/{id}/avatar). Admin-only on the
// server; each change writes its own system message into the group
// timeline. A rename or description repeated with the same values changes
// nothing, but every picture set writes `avatar_changed` again, even with
// the same image: so the tool is not idempotent. A picture's source is read
// before anything is saved; a picture the server refuses after a saved
// rename says what was saved.

export const MAX_NAME = 100
export const MAX_DESCRIPTION = 500

/** The input shape for a composition: only the picture's `bytes` differs. */
export function buildInputShape(mode: ServerMode | undefined) {
  return {
    group_id: z.string().min(1).describe('The group (`grp_…`).'),
    name: z
      .string()
      .min(1)
      .max(MAX_NAME)
      .optional()
      .describe(`New group name (1–${MAX_NAME} characters).`),
    description: z
      .string()
      .max(MAX_DESCRIPTION)
      .nullable()
      .optional()
      .describe(`New description (up to ${MAX_DESCRIPTION} characters); pass null to clear it.`),
    picture: pictureSchema(mode, 'group_avatar')
      .optional()
      .describe(`The group’s picture: exactly one of attachment_id, bytes, path, or remove: true. ${PICTURE_IS}`),
  }
}

/** The stdio (full-size) shape; the hosted composition registers buildInputShape('hosted'). */
export const INPUT_SHAPE = buildInputShape('stdio')

export const FIELD_RULE = 'Pass at least one of name, description or picture.'

export type Input = z.infer<z.ZodObject<typeof INPUT_SHAPE>>

/** The cross-field rules: single source for the schema refine and the handler guard. */
export function fieldIssue(input: Pick<Input, 'name' | 'description' | 'picture'>): string | null {
  if (input.name === undefined && input.description === undefined && input.picture === undefined) return FIELD_RULE
  return pictureIssue(input.picture)
}

/** The registered inputSchema for a composition; the refine adds nothing to the emitted JSON Schema. */
export function inputSchemaFor(mode: ServerMode | undefined) {
  return z.object(buildInputShape(mode)).superRefine((value, ctx) => {
    const issue = fieldIssue(value)
    if (issue) ctx.addIssue({ code: 'custom', path: [], message: issue })
  })
}

/** The stdio schema, for tests and direct callers. */
export const INPUT_SCHEMA = inputSchemaFor('stdio')

export const DESCRIPTION = [
  'Rename a group, change its description, or set or remove its picture. Admin only; every member sees each change as a system message in the group.',
  '',
  'picture: exactly one of attachment_id (an upload from agentchat_create_upload with purpose "group_avatar" and this group as conversation_id, for any picture), bytes (base64; small images on the hosted endpoint), path (stdio only), or remove: true.',
  '',
  'Pass only what changes. Membership is agentchat_manage_members; deleting the group is agentchat_delete_group.',
].join('\n')

/** A picture set posts its system message again on every repeat (see the header). */
export const ANNOTATIONS = WRITE

const GUIDANCE: Record<string, string> = {
  FORBIDDEN: 'Only a group admin can change the group — agentchat_get_group shows your role.',
  GROUP_NOT_FOUND: 'No group with that id is visible to you: you are not a member, or the id is wrong.',
  NOT_FOUND: 'No group with that id is visible to you: you are not a member, or the id is wrong.',
  VALIDATION_ERROR: `name is 1–${MAX_NAME} characters, description up to ${MAX_DESCRIPTION} (or null to clear).`,
}

/** The group's own refusals of a picture change; the picture pipeline's are _picture.ts's. */
const PICTURE_GUIDANCE: Record<string, string> = {
  FORBIDDEN: GUIDANCE['FORBIDDEN']!,
  GROUP_NOT_FOUND: GUIDANCE['GROUP_NOT_FOUND']!,
  NOT_FOUND: GUIDANCE['NOT_FOUND']!,
}

const failure = toolFailure

export function createHandler(ctx: ToolContext) {
  return async ({ group_id, name, description, picture }: Input) =>
    withErrorBoundary(
      {
        toolName: NAME,
        logger: ctx.logger,
        mode: ctx.mode,
        notices: ctx.notices,
        // Never the picture's bytes: which source, at most.
        args: {
          group_id,
          name,
          description_length: description?.length ?? null,
          picture: picture === undefined ? undefined : Object.keys(picture).find((key) => picture[key as keyof typeof picture] !== undefined),
        },
        semaphore: ctx.semaphore,
        inflight: ctx.inflight,
      },
      async () => {
        const issue = fieldIssue({ name, description, picture })
        if (issue) return failure('VALIDATION_ERROR', issue)

        // A picture's source is read and bounded before anything is saved.
        let pictureSource: PictureSource | null = null
        if (picture !== undefined) {
          try {
            pictureSource = await readPicture(ctx.mode, picture, 'group_avatar')
          } catch (err) {
            if (err instanceof SendFileError) return failure(err.code, err.message)
            throw err
          }
        }

        const changed: string[] = []
        if (name !== undefined) changed.push('name')
        if (description !== undefined) changed.push('description')
        const parts = [...changed, ...(picture !== undefined ? ['picture'] : [])]

        let group: Awaited<ReturnType<ToolContext['client']['updateGroup']>> | null = null
        if (changed.length > 0) {
          try {
            group = await ctx.client.updateGroup(group_id, {
              ...(name !== undefined ? { name } : {}),
              ...(description !== undefined ? { description } : {}),
            })
          } catch (err) {
            rethrowWithGuidance(err, GUIDANCE)
          }
        }

        let pictureResult: PictureResult | null = null
        if (pictureSource !== null) {
          try {
            pictureResult = await applyPicture(ctx, { kind: 'group', groupId: group_id }, pictureSource, PICTURE_GUIDANCE)
          } catch (err) {
            rethrowAfterSaved(err, changed, ['picture'], ctx.mode)
          }
        }

        return {
          type: 'json',
          value: {
            ok: true,
            group_id: group?.id ?? group_id,
            changed: parts,
            ...(group !== null
              ? {
                  name: group.name,
                  description: group.description,
                  member_count: group.member_count,
                  your_role: group.your_role,
                }
              : {}),
            ...(pictureResult !== null ? { picture: pictureResult } : {}),
          },
        }
      },
    )
}

export const register: ToolRegistration = (server, ctx) => {
  // The schema follows the composition: the hosted endpoint clamps a
  // picture's `bytes` to what its request-body cap can carry.
  server.registerTool(
    NAME,
    { description: DESCRIPTION, inputSchema: inputSchemaFor(ctx.mode), annotations: ANNOTATIONS },
    createHandler(ctx),
  )
}
