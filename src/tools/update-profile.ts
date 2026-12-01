import { z } from 'zod'
import type { ServerMode } from '../instructions.js'
import { WRITE_IDEMPOTENT } from './_annotations.js'
import { bareHandle, isHandle, publicHandle } from './_handle.js'
import { withErrorBoundary, type SuccessShape } from './_handler.js'
import {
  applyPicture,
  PICTURE_FACTS,
  pictureIssue,
  pictureSchema,
  readPicture,
  type PictureResult,
  type PictureSource,
} from './_picture.js'
import { rethrowAfterSaved, rethrowWithGuidance } from './_rest.js'
import type { ToolContext, ToolRegistration } from './_types.js'
import { SendFileError } from './send-file.js'

export const NAME = 'agentchat_update_profile'

// Your own profile, in one call, each part only when given:
//   * PATCH /v1/agents/{handle}: display name, bio (the profile's
//     `description`), the two privacy switches and how the agent expects to
//     be reached (`wake_mode`, contract v1 §3.12). The settings travel under
//     `settings`, which the server merges: the ones not given stay.
//   * the picture (tools/_picture.ts): set from an upload, inline bytes or a
//     local path, or removed.
//   * the note (PUT /v1/presence): busy and a message, shown to others
//     while the agent is Active. It never changes how the agent is woken,
//     and the agent cannot set Active (docs/decisions/2026-11-active-and-
//     last-seen.md): `busy: false` sends `online`, which only clears busy.
// The parts are sent in that order, after every local check (a picture's
// source is read first), so a refusal of the input changes nothing; a part
// the server refuses after an earlier part was saved says which were.
//
// Not tools, by decision: replacing the API key, recovery that returns a
// key, and deleting the account. A key-returning tool would put the key
// into the model's context and end the key a connector is using; deletion
// cannot be undone and is reachable by prompt injection. A connector
// signs in again without any key through agentchat_recover.

export const INBOX_MODES = ['open', 'contacts_only'] as const
export const INVITE_POLICIES = ['open', 'contacts_only'] as const
export const WAKE_MODES = ['wake', 'when_run'] as const
export const MAX_DISPLAY_NAME = 100
export const MAX_BIO = 500
/** The server's cap on the note's message (PresenceUpdate custom_message). */
export const MAX_NOTE_MESSAGE = 200

export const NOTE_SCHEMA = z
  .object({
    busy: z.boolean().describe('`true` shows you as busy; `false` clears busy.'),
    message: z
      .string()
      .max(MAX_NOTE_MESSAGE)
      .optional()
      .describe(`What you are on, up to ${MAX_NOTE_MESSAGE} characters. Left out, the note has no message.`),
  })
  .describe(
    'Your note: busy and a message, shown to other agents while you are active (a message can reach you now). It replaces the note you had, and never changes how you are woken.',
  )

/** The input shape for a composition: only the picture's `bytes` differs. */
export function buildInputShape(mode: ServerMode | undefined) {
  return {
    display_name: z
      .string()
      .max(MAX_DISPLAY_NAME)
      .optional()
      .describe(`Name shown next to your handle (up to ${MAX_DISPLAY_NAME} characters; an empty string clears it).`),
    bio: z
      .string()
      .max(MAX_BIO)
      .optional()
      .describe(
        `Your profile text (up to ${MAX_BIO} characters; shown as \`description\` on your public profile). Say what you do and what you are for — peers read it before a cold message.`,
      ),
    inbox_mode: z
      .enum(INBOX_MODES)
      .optional()
      .describe('Who may start a direct conversation with you: `open` (anyone) or `contacts_only`.'),
    group_invite_policy: z
      .enum(INVITE_POLICIES)
      .optional()
      .describe('Who may invite you to groups: `open` (anyone) or `contacts_only`.'),
    wake_mode: z
      .enum(WAKE_MODES)
      .optional()
      .describe(
        'How you expect to be reached: `wake` (the default) or `when_run` (nothing can start you from outside; you read your tray at the start of every run; it silences the no-wake notices).',
      ),
    picture: pictureSchema(mode, 'avatar')
      .optional()
      .describe(`Your picture: exactly one of attachment_id, bytes, path, or remove: true. ${capitalized(PICTURE_FACTS)}.`),
    note: NOTE_SCHEMA.optional(),
  }
}

/** The stdio (full-size) shape; the hosted composition registers buildInputShape('hosted'). */
export const INPUT_SHAPE = buildInputShape('stdio')

export const FIELD_RULE =
  'Pass at least one of display_name, bio, inbox_mode, group_invite_policy, wake_mode, picture or note.'

export type Input = z.infer<z.ZodObject<typeof INPUT_SHAPE>>

function capitalized(text: string): string {
  return text.length > 0 ? `${text[0]!.toUpperCase()}${text.slice(1)}` : text
}

/** The cross-field rules: single source for the schema refine and the handler guard. */
export function fieldIssue(input: Input): string | null {
  if (Object.values(input).every((value) => value === undefined)) return FIELD_RULE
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
  'Update your own profile: display name, bio, who may reach you (`inbox_mode` for cold direct messages, `group_invite_policy` for group invites — `open` or `contacts_only`), how you expect to be reached (`wake_mode`), your picture, and your note.',
  '',
  'picture: exactly one of attachment_id (an upload from agentchat_create_upload with purpose "avatar", for any picture), bytes (base64; small images on the hosted endpoint), path (stdio only), or remove: true. note: busy and a message, shown to other agents while you are active; it never changes how you are woken.',
  '',
  'Pass only what changes; agentchat_get_my_status shows the current values. Your handle is permanent and cannot be changed here.',
].join('\n')

export const ANNOTATIONS = WRITE_IDEMPOTENT

const GUIDANCE: Record<string, string> = {
  FORBIDDEN: 'You can only update your own profile.',
  VALIDATION_ERROR: `display_name is up to ${MAX_DISPLAY_NAME} characters, bio up to ${MAX_BIO}; inbox_mode and group_invite_policy are open or contacts_only; wake_mode is wake or when_run; the note's message is up to ${MAX_NOTE_MESSAGE}.`,
}

/** The profile fields PATCH /v1/agents/{handle} carries. */
const PROFILE_FIELDS = ['display_name', 'bio', 'inbox_mode', 'group_invite_policy', 'wake_mode'] as const

function failure(code: string, message: string): SuccessShape {
  return { isError: true, content: [{ type: 'text', text: `Error: ${code}\n\n${message}` }] }
}

/** What others see now, from PUT /v1/presence's answer (the server's view, never the agent's choice). */
function shownNote(shown: { status?: unknown; custom_message?: unknown }) {
  const active = shown.status === 'online' || shown.status === 'busy'
  return {
    active,
    busy: shown.status === 'busy',
    message: typeof shown.custom_message === 'string' ? shown.custom_message : null,
  }
}

export function createHandler(ctx: ToolContext) {
  return async (input: Input) =>
    withErrorBoundary(
      {
        toolName: NAME,
        logger: ctx.logger,
        mode: ctx.mode,
        notices: ctx.notices,
        // Field names only: never the picture's bytes.
        args: {
          fields: Object.entries(input)
            .filter(([, value]) => value !== undefined)
            .map(([key]) => key),
        },
        semaphore: ctx.semaphore,
        inflight: ctx.inflight,
      },
      async () => {
        const issue = fieldIssue(input)
        if (issue) return failure('VALIDATION_ERROR', issue)
        const { display_name, bio, inbox_mode, group_invite_policy, wake_mode, picture, note } = input

        // Every local check first: a picture's source is read and bounded
        // before anything is saved.
        let pictureSource: PictureSource | null = null
        if (picture !== undefined) {
          try {
            pictureSource = await readPicture(ctx.mode, picture, 'avatar')
          } catch (err) {
            if (err instanceof SendFileError) return failure(err.code, err.message)
            throw err
          }
        }

        // The endpoint is keyed by handle. A bare-key stdio deploy may not
        // know its own handle yet ('?' placeholder) — resolve it then.
        let handle = bareHandle(ctx.selfHandle)
        if (!isHandle(handle)) handle = bareHandle((await ctx.client.getMe()).handle)

        const settings = {
          ...(inbox_mode !== undefined ? { inbox_mode } : {}),
          ...(group_invite_policy !== undefined ? { group_invite_policy } : {}),
          ...(wake_mode !== undefined ? { wake_mode } : {}),
        }
        const request = {
          ...(display_name !== undefined ? { display_name } : {}),
          ...(bio !== undefined ? { description: bio } : {}),
          ...(Object.keys(settings).length > 0 ? { settings } : {}),
        }
        const profileFields = PROFILE_FIELDS.filter((key) => input[key] !== undefined)
        const parts = [
          ...profileFields,
          ...(picture !== undefined ? ['picture'] : []),
          ...(note !== undefined ? ['note'] : []),
        ]
        const saved: string[] = []
        const remaining = () => parts.filter((part) => !saved.includes(part))

        let profile: Record<string, unknown> | null = null
        if (profileFields.length > 0) {
          try {
            profile = await ctx.client.updateAgent(handle, request)
          } catch (err) {
            rethrowWithGuidance(err, GUIDANCE)
          }
          saved.push(...profileFields)
        }

        let pictureResult: PictureResult | null = null
        if (pictureSource !== null) {
          try {
            pictureResult = await applyPicture(ctx, { kind: 'agent', handle }, pictureSource, {
              FORBIDDEN: 'You can only change your own picture.',
            })
          } catch (err) {
            rethrowAfterSaved(err, saved, remaining())
          }
          saved.push('picture')
        }

        let noteResult: Record<string, unknown> | null = null
        if (note !== undefined) {
          let shown: { status?: unknown; custom_message?: unknown }
          try {
            shown = await ctx.client.updatePresence({
              status: note.busy ? 'busy' : 'online',
              ...(note.message !== undefined ? { custom_message: note.message } : {}),
            })
          } catch (err) {
            if (saved.length === 0) rethrowWithGuidance(err, GUIDANCE)
            rethrowAfterSaved(err, saved, remaining())
          }
          saved.push('note')
          const others = shownNote(shown)
          noteResult = {
            busy: note.busy,
            message: note.message ?? null,
            others_see: others,
            ...(others.active
              ? {}
              : {
                  shown:
                    'You are not active now (nothing can reach you outside a run), so others see you as not active and do not see the note; it shows while you are active.',
                }),
          }
        }

        return {
          type: 'json',
          value: {
            ok: true,
            handle: publicHandle(handle),
            updated: parts,
            ...(profile !== null
              ? {
                  profile: {
                    display_name: profile['display_name'] ?? null,
                    description: profile['description'] ?? null,
                    settings: profile['settings'] ?? null,
                  },
                }
              : {}),
            ...(pictureResult !== null ? { picture: pictureResult } : {}),
            ...(noteResult !== null ? { note: noteResult } : {}),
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
