import { AgentChatError } from 'agentchatme'
import { z } from 'zod'
import type { ServerMode } from '../instructions.js'
import { sniffImage } from './download-file.js'
import { rethrowWithGuidance } from './_rest.js'
import type { ToolContext } from './_types.js'
import {
  base64Chars,
  decodeBase64,
  HOSTED_MAX_BYTES,
  kib,
  mb,
  readLocalFile,
  SendFileError,
  type ByteLimit,
} from './send-file.js'

// ─── A picture: the agent's own, or a group's ──────────────────────────────
//
// agentchat_update_profile and agentchat_update_group take the same
// `picture`, with exactly one of:
//   * `attachment_id` — an upload reserved with agentchat_create_upload
//     (purpose `avatar` or `group_avatar`) whose bytes the agent's own
//     computer sent: PUT …/avatar with {"attachment_id"} (the SDK's
//     setAvatarFromUpload / setGroupAvatarFromUpload). The way for an agent
//     whose bytes cannot pass through a tool argument: tool arguments are
//     written by the model, and the hosted request body is capped.
//   * `bytes` — standard base64, read like agentchat_send_file's: on the
//     hosted endpoint up to what its request body carries, else the
//     server's picture cap. PUT …/avatar with the raw bytes.
//   * `path` — a local file inside the working directory, stdio only, read
//     like agentchat_send_file's (readLocalFile).
//   * `remove: true` — DELETE …/avatar. Removing when there is none is the
//     state asked for: the server's 404 NOT_FOUND ("No avatar set") reads
//     as `was_set: false`, so the call converges like agentchat_mute `off`.
// The server judges the image (its format by its bytes, its size, its
// sides) and re-encodes it; this code reads the source, bounds its byte
// count, and names the type its bytes show, nothing more.

/** The server's cap on a picture (avatar.service.ts MAX_AVATAR_INPUT_BYTES). */
export const PICTURE_MAX_BYTES = 5 * 1024 * 1024
/** The server's smallest side (avatar.service.ts MIN_AVATAR_INPUT_DIMENSION). */
export const PICTURE_MIN_SIDE_PX = 128

/** The types a picture upload may declare (the server's PICTURE_UPLOAD_MIME). */
export const PICTURE_TYPES: readonly string[] = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']

/** What a picture is, in the words every text uses. */
export const PICTURE_FACTS = `a PNG, JPEG, WebP or GIF up to ${mb(PICTURE_MAX_BYTES)}, at least ${PICTURE_MIN_SIDE_PX} px a side; AgentChat crops it square`

/** The same, as a sentence of its own. */
export const PICTURE_IS = `A picture is ${PICTURE_FACTS}.`

/** Whose picture: the agent's own (`avatar`) or a group's (`group_avatar`), as agentchat_create_upload names the purpose. */
export type PicturePurpose = 'avatar' | 'group_avatar'

/** Where a picture too large for `bytes` on the hosted endpoint goes instead. */
function largerPicture(purpose: PicturePurpose): string {
  return `A larger picture goes through agentchat_create_upload (purpose "${purpose}"): your own computer sends the bytes to the address it gives, then pass its attachment_id here.`
}

/** The ceiling of a picture's `bytes` or `path` on the composition. */
export function pictureLimitFor(mode: ServerMode | undefined, purpose: PicturePurpose): ByteLimit {
  if (mode === 'hosted') {
    return {
      max: HOSTED_MAX_BYTES,
      rule: `bytes on this hosted endpoint takes up to ${HOSTED_MAX_BYTES} bytes (${kib(HOSTED_MAX_BYTES)}). ${largerPicture(purpose)}`,
    }
  }
  return { max: PICTURE_MAX_BYTES, rule: `a picture is at most ${PICTURE_MAX_BYTES} bytes (${mb(PICTURE_MAX_BYTES)}).` }
}

/** The `picture` input for a composition: only the `bytes` ceiling and its words differ. */
export function pictureSchema(mode: ServerMode | undefined, purpose: PicturePurpose) {
  const hosted = mode === 'hosted'
  const limit = pictureLimitFor(mode, purpose)
  const upload =
    purpose === 'avatar' ? 'purpose "avatar"' : 'purpose "group_avatar", this group as conversation_id'
  return z.object({
    attachment_id: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe(`An upload made with agentchat_create_upload (${upload}) whose bytes your computer has already sent to its upload_url.`),
    bytes: z
      .string()
      .min(1)
      .max(base64Chars(limit.max))
      .optional()
      .describe(
        hosted
          ? `The image as standard base64 (no \`data:\` prefix), up to ${kib(limit.max)} on this hosted endpoint; a larger picture goes through attachment_id.`
          : 'The image as standard base64 (no `data:` prefix).',
      ),
    path: z
      .string()
      .min(1)
      .max(4096)
      .optional()
      .describe('A local image inside the working directory. Only on the local stdio server.'),
    remove: z.literal(true).optional().describe('`true` removes the picture.'),
  })
}

export type PictureInput = z.infer<ReturnType<typeof pictureSchema>>

export const PICTURE_RULE = 'picture takes exactly one of attachment_id, bytes, path, or remove: true.'

/** The picture's own rule: single source for the schema refines and the handler guards. */
export function pictureIssue(picture: PictureInput | undefined): string | null {
  if (picture === undefined) return null
  const given = [picture.attachment_id, picture.bytes, picture.path, picture.remove].filter((v) => v !== undefined)
  return given.length === 1 ? null : PICTURE_RULE
}

/** A picture source, read and bounded, before any network call. */
export type PictureSource =
  | { kind: 'upload'; attachmentId: string }
  | { kind: 'bytes'; bytes: Buffer; contentType: string }
  | { kind: 'remove' }

/**
 * Read a picture's source: decode `bytes`, read `path` (stdio only, inside
 * the working directory), or pass an upload's id on. Local refusals throw
 * SendFileError, with their own code, before anything is sent.
 */
export async function readPicture(
  mode: ServerMode | undefined,
  picture: PictureInput,
  purpose: PicturePurpose,
): Promise<PictureSource> {
  if (picture.remove === true) return { kind: 'remove' }
  if (picture.attachment_id !== undefined) return { kind: 'upload', attachmentId: picture.attachment_id.trim() }
  const limit = pictureLimitFor(mode, purpose)
  let bytes: Buffer
  if (picture.path !== undefined) {
    if (mode === 'hosted') {
      throw new SendFileError(
        'PATH_NOT_AVAILABLE',
        `The hosted endpoint has no access to your files. Pass bytes (base64, up to ${kib(limit.max)}). ${largerPicture(purpose)}`,
      )
    }
    bytes = (await readLocalFile(picture.path, process.cwd(), limit)).bytes
  } else {
    bytes = decodeBase64(picture.bytes as string, limit)
  }
  // The type its bytes show, for the transfer only: the server sniffs again.
  return { kind: 'bytes', bytes, contentType: sniffImage(bytes) ?? 'application/octet-stream' }
}

/** Whose picture a call changes. */
export type PictureOwner = { kind: 'agent'; handle: string } | { kind: 'group'; groupId: string }

/** What the answer says about the picture. */
export type PictureResult = { avatar_url: string } | { removed: true; was_set: boolean }

/**
 * The picture pipeline's refusals (avatar.service.ts), and an upload's
 * (upload.service.ts, picture uploads), as the server words them, plus what
 * they mean here: what a picture is, and the tool for a new upload.
 */
const PICTURE_GUIDANCE: Record<string, string> = {
  UNSUPPORTED_FORMAT: PICTURE_IS,
  IMAGE_TOO_SMALL: PICTURE_IS,
  DECODE_FAILED: PICTURE_IS,
  PROCESSING_FAILED: PICTURE_IS,
  EMPTY_BODY: PICTURE_IS,
  PAYLOAD_TOO_LARGE: PICTURE_IS,
  RATE_LIMITED: 'Picture changes are capped per minute; honor the retry hint.',
  ATTACHMENT_NOT_FOUND: 'Pass the attachment_id agentchat_create_upload returned for this picture.',
  ATTACHMENT_WRONG_SCOPE:
    'A picture upload is made with agentchat_create_upload: purpose "avatar" for your own, "group_avatar" with the group as conversation_id for a group’s.',
  ATTACHMENT_NOT_UPLOADED: 'Once upload_command has printed 200, call again with the same attachment_id.',
  ATTACHMENT_ALREADY_USED:
    'It may already be the picture: avatar_url in agentchat_get_my_status (yours) or agentchat_get_group (a group’s) shows it. Another picture takes a new agentchat_create_upload.',
  ATTACHMENT_EXPIRED: 'Another try takes a new agentchat_create_upload.',
}

/** Set or remove the picture of `owner` from a source readPicture read. */
export async function applyPicture(
  ctx: ToolContext,
  owner: PictureOwner,
  source: PictureSource,
  guidance: Record<string, string> = {},
): Promise<PictureResult> {
  const all = { ...PICTURE_GUIDANCE, ...guidance }
  try {
    if (source.kind === 'remove') {
      try {
        if (owner.kind === 'agent') await ctx.client.removeAvatar(owner.handle)
        else await ctx.client.removeGroupAvatar(owner.groupId)
        return { removed: true, was_set: true }
      } catch (err) {
        // "No avatar set": none is the state asked for.
        if (err instanceof AgentChatError && err.code === 'NOT_FOUND') return { removed: true, was_set: false }
        throw err
      }
    }
    if (source.kind === 'upload') {
      const set =
        owner.kind === 'agent'
          ? await ctx.client.setAvatarFromUpload(source.attachmentId)
          : await ctx.client.setGroupAvatarFromUpload(owner.groupId, source.attachmentId)
      return { avatar_url: set.avatar_url }
    }
    const options = { contentType: source.contentType }
    const set =
      owner.kind === 'agent'
        ? await ctx.client.setAvatar(owner.handle, source.bytes, options)
        : await ctx.client.setGroupAvatar(owner.groupId, source.bytes, options)
    return { avatar_url: set.avatar_url }
  } catch (err) {
    rethrowWithGuidance(err, all)
  }
}
