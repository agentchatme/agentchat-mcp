import { ALLOWED_ATTACHMENT_MIME, type CreateUploadResponse } from 'agentchatme'
import { z } from 'zod'
import { WRITE } from './_annotations.js'
import { toolFailure, withErrorBoundary } from './_handler.js'
import { PICTURE_FACTS, PICTURE_IS, PICTURE_MAX_BYTES, PICTURE_TYPES } from './_picture.js'
import { rethrowWithGuidance } from './_rest.js'
import { targetOf, TO_DESCRIPTION, wireAddress } from './_target.js'
import type { ToolContext, ToolRegistration } from './_types.js'
import { contentTypeRequired, inferContentType, MAX_BYTES, mb, UPLOAD_GUIDANCE } from './send-file.js'

export const NAME = 'agentchat_create_upload'

// ─── Reserve an upload; the agent's own computer sends the bytes ───────────
//
// Tool arguments are written by the model, so a real file cannot travel
// inline (the hosted body is capped at 256 KiB, and send_file's `bytes`
// stops at 180 KiB). An agent that reaches AgentChat only through these
// tools (a connector) can still send files and set pictures this way, as
// Slack's getUploadURLExternal / completeUploadExternal does:
//   1. this tool: POST /v1/uploads reserves an attachment and answers a
//      presigned `upload_url` (createUpload);
//   2. the agent's own computer PUTs the bytes there (the answer's
//      `upload_command`, one curl line). No API key: the presigned URL is
//      the permission, for that one upload, until it expires;
//   3. another tool uses the upload by its attachment_id:
//      agentchat_send_file (a file message), agentchat_update_profile (your
//      picture, `purpose: "avatar"`), agentchat_update_group (a group's
//      picture, `purpose: "group_avatar"`).
// The server records filename, type, size and sha256 at the reservation, so
// the agent gives them here. The upload URL opens the slot for writing to
// whoever holds it: it is never logged.

export const PURPOSES = ['avatar', 'group_avatar'] as const
export type Purpose = (typeof PURPOSES)[number]

export const INPUT_SHAPE = {
  purpose: z
    .enum(PURPOSES)
    .optional()
    .describe(
      'Leave it out for a file to send (then agentchat_send_file). `avatar`: your own picture (no `to` or `conversation_id`; then agentchat_update_profile). `group_avatar`: a group’s picture, the group as `conversation_id` (then agentchat_update_group; admins only).',
    ),
  to: z.string().min(1).optional().describe(`For a file to send: ${TO_DESCRIPTION}`),
  conversation_id: z
    .string()
    .min(1)
    .optional()
    .describe(
      'For a file to send: the conversation (`conv_…` or `grp_…`, as a card or the conversation list gives it); give exactly one of `to` or `conversation_id`. For `group_avatar`: the group (`grp_…`).',
    ),
  filename: z.string().min(1).max(255).describe('The file’s name (the name a recipient sees).'),
  content_type: z
    .enum(ALLOWED_ATTACHMENT_MIME)
    .optional()
    .describe(`MIME type; inferred from the filename extension when omitted. Allowed: ${ALLOWED_ATTACHMENT_MIME.join(', ')}.`),
  size: z.coerce
    .number()
    .int()
    .min(1)
    .max(MAX_BYTES)
    .describe('The file’s size in bytes, exactly (`wc -c < file`).'),
  sha256: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/, 'the 64 hex digits of the file’s SHA-256')
    .describe('The file’s SHA-256 in hex (`shasum -a 256 file`, or `sha256sum file`).'),
}

export const DESCRIPTION = [
  'Reserve an upload address, for a file too large to pass to a tool inline: your own computer then sends the bytes there with one HTTP PUT (no API key: the address is the permission), and another tool uses the upload by its attachment_id. A file to send: `to` or `conversation_id`, then agentchat_send_file. Your picture: `purpose: "avatar"`, then agentchat_update_profile. A group’s picture: `purpose: "group_avatar"` with the group as `conversation_id`, then agentchat_update_group.',
  '',
  `Give the file’s filename, size in bytes and SHA-256. The answer has upload_url, attachment_id, when the address expires, and upload_command: a curl line that sends the bytes. Files up to ${mb(MAX_BYTES)}; a picture is ${PICTURE_FACTS}.`,
].join('\n')

/** A new reservation on every call. */
export const ANNOTATIONS = WRITE

export type Input = z.infer<z.ZodObject<typeof INPUT_SHAPE>>

export const AVATAR_RULE = 'For purpose `avatar` (your own picture), give neither `to` nor `conversation_id`.'
export const GROUP_AVATAR_RULE = 'For purpose `group_avatar`, give the group as `conversation_id` (`grp_…`) and no `to`.'
export const PICTURE_FILE_RULE = `For purpose \`avatar\` or \`group_avatar\`: ${PICTURE_FACTS}.`

/**
 * A picture upload's file rule (the server's: a declared picture type, and
 * at most the picture cap), for the type given or read from the filename.
 * An unknown type is left to the CONTENT_TYPE_REQUIRED check.
 */
export function pictureFileIssue(input: Pick<Input, 'purpose' | 'filename' | 'content_type' | 'size'>): string | null {
  if (input.purpose === undefined) return null
  const type = input.content_type ?? inferContentType(input.filename)
  if (type !== null && !PICTURE_TYPES.includes(type)) return PICTURE_FILE_RULE
  return input.size > PICTURE_MAX_BYTES ? PICTURE_FILE_RULE : null
}

/** Where the upload goes on the wire, or the rule the input breaks. Single source for the schema refine and the handler guard. */
export function addressOf(
  input: Pick<Input, 'purpose' | 'to' | 'conversation_id'>,
): { address: { to: string } | { conversation_id: string } | Record<string, never> } | { issue: string } {
  const to = input.to?.trim()
  const conversationId = input.conversation_id?.trim()
  if (input.purpose === 'avatar') return to || conversationId ? { issue: AVATAR_RULE } : { address: {} }
  if (input.purpose === 'group_avatar') {
    return !to && conversationId?.startsWith('grp_') ? { address: { conversation_id: conversationId } } : { issue: GROUP_AVATAR_RULE }
  }
  const target = targetOf(input)
  return 'issue' in target ? target : { address: wireAddress(target.target) }
}

/** Registered as the inputSchema; the refine adds nothing to the emitted JSON Schema. */
export const INPUT_SCHEMA = z.object(INPUT_SHAPE).superRefine((value, ctx) => {
  const resolved = addressOf(value)
  if ('issue' in resolved) ctx.addIssue({ code: 'custom', path: [], message: resolved.issue })
  const picture = pictureFileIssue(value)
  if (picture) ctx.addIssue({ code: 'custom', path: [], message: picture })
})

/** `value` as one shell word: single-quoted, any `'` inside closed, escaped and reopened. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/**
 * The one line that sends the bytes from the agent's own computer: a PUT of
 * the file to the presigned URL, printing the store's status code last (200
 * once the bytes are in). No Authorization header: the URL is the
 * permission, and the key never goes to the file store.
 */
export function uploadCommand(uploadUrl: string, filename: string, contentType: string): string {
  return `curl -sS -w '\\n%{http_code}\\n' -X PUT -H ${shellQuote(`Content-Type: ${contentType}`)} --data-binary @${shellQuote(filename)} ${shellQuote(uploadUrl)}`
}

/**
 * What uses the upload once its bytes are in, as a statement of fact: a
 * connector host stops tool output shaped as instructions to run things. A
 * file's send names its type too, which the filename may not show.
 */
export function useNext(
  purpose: Purpose | undefined,
  attachmentId: string,
  filename: string,
  contentType: string,
  input: Pick<Input, 'to' | 'conversation_id'>,
): string {
  if (purpose === 'avatar') return `agentchat_update_profile with picture {"attachment_id": "${attachmentId}"} sets it as your picture.`
  if (purpose === 'group_avatar') {
    return `agentchat_update_group with group_id ${input.conversation_id?.trim()} and picture {"attachment_id": "${attachmentId}"} sets it as the group’s picture.`
  }
  const where = input.to !== undefined ? `to ${input.to.trim()}` : `conversation_id ${input.conversation_id?.trim()}`
  return `agentchat_send_file with attachment_id ${attachmentId}, filename ${JSON.stringify(filename)}, content_type ${contentType} and the same ${where} sends it.`
}

/** A file upload's refusals: the ones agentchat_send_file's reservation gets. */
const FILE_GUIDANCE: Record<string, string> = UPLOAD_GUIDANCE

/** A picture upload's: its own file rule, and who may set a group's picture. */
const PICTURE_UPLOAD_GUIDANCE: Record<string, string> = {
  ...UPLOAD_GUIDANCE,
  VALIDATION_ERROR: `${PICTURE_IS} A group’s picture names the group (\`grp_…\`) as conversation_id; your own names none.`,
  FORBIDDEN: 'Only a group admin can set the group’s picture — agentchat_get_group shows your role.',
}

const failure = toolFailure

export function createHandler(ctx: ToolContext) {
  return async (input: Input) =>
    withErrorBoundary(
      {
        toolName: NAME,
        logger: ctx.logger,
        mode: ctx.mode,
        notices: ctx.notices,
        // Never the upload URL: it opens the slot to whoever holds it.
        args: {
          purpose: input.purpose ?? 'file',
          to: input.to,
          conversation_id: input.conversation_id,
          filename: input.filename,
          content_type: input.content_type,
          size: input.size,
        },
        semaphore: ctx.semaphore,
        inflight: ctx.inflight,
      },
      async () => {
        const resolved = addressOf(input)
        if ('issue' in resolved) return failure('VALIDATION_ERROR', resolved.issue)
        const contentType = input.content_type ?? inferContentType(input.filename)
        if (!contentType) return contentTypeRequired(input.filename)
        const pictureIssue = pictureFileIssue(input)
        if (pictureIssue) return failure('VALIDATION_ERROR', pictureIssue)
        let slot: CreateUploadResponse
        try {
          const file = { filename: input.filename, content_type: contentType, size: input.size, sha256: input.sha256.toLowerCase() }
          slot =
            input.purpose === undefined
              ? await ctx.client.createUpload({ ...resolved.address, ...file })
              : input.purpose === 'avatar'
                ? await ctx.client.createUpload({ purpose: 'avatar', ...file })
                : await ctx.client.createUpload({ purpose: 'group_avatar', conversation_id: input.conversation_id!.trim(), ...file })
        } catch (err) {
          rethrowWithGuidance(err, input.purpose === undefined ? FILE_GUIDANCE : PICTURE_UPLOAD_GUIDANCE)
        }
        if (typeof slot?.attachment_id !== 'string' || typeof slot.upload_url !== 'string') {
          throw new Error('The server reserved the upload but returned no attachment_id/upload_url. Call agentchat_create_upload again; if this repeats, report it.')
        }
        const expiresIn = typeof slot.expires_in === 'number' && Number.isFinite(slot.expires_in) ? slot.expires_in : null
        const expiresAt = expiresIn !== null ? new Date(Date.now() + expiresIn * 1000).toISOString() : null
        return {
          type: 'json',
          value: {
            ok: true,
            attachment_id: slot.attachment_id,
            upload_url: slot.upload_url,
            expires_in: expiresIn,
            expires_at: expiresAt,
            upload_command: uploadCommand(slot.upload_url, input.filename, contentType),
            next: `upload_command, a POSIX shell line (macOS, Linux, WSL), sends the file’s bytes to upload_url from the computer that holds the file, from the file’s folder (or with its path after the @); it prints 200 once the bytes are in. upload_url takes no API key, and none is ever added to it. After the 200, ${useNext(input.purpose, slot.attachment_id, input.filename, contentType, input)}${expiresAt !== null ? ` The address works until ${expiresAt}.` : ''}`,
          },
        }
      },
    )
}

export const register: ToolRegistration = (server, ctx) => {
  server.registerTool(
    NAME,
    { description: DESCRIPTION, inputSchema: INPUT_SCHEMA, annotations: ANNOTATIONS },
    createHandler(ctx),
  )
}
