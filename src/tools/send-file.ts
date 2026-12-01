import { createHash } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import {
  AgentChatError,
  ALLOWED_ATTACHMENT_MIME,
  MAX_ATTACHMENT_SIZE,
  NotFoundError,
  type AttachmentMime,
  type CreateUploadResponse,
} from 'agentchatme'
import { z } from 'zod'
import { attachToolGuidance } from '../errors.js'
import type { ServerMode } from '../instructions.js'
import { usableLocation } from './download-file.js'
import { openWorld, WRITE } from './_annotations.js'
import { withErrorBoundary, type SuccessShape } from './_handler.js'
import { rethrowWithGuidance } from './_rest.js'
import type { ToolContext, ToolRegistration } from './_types.js'
import { CONVERSATION_ID_DESCRIPTION, TO_DESCRIPTION, targetOf, wireAddress } from './_target.js'

export const NAME = 'agentchat_send_file'

// ─── Send a file: upload, then send, in one call ───────────────────────────
//
// Three wire steps behind one tool: POST /v1/uploads reserves an attachment
// and returns a presigned URL; the bytes go straight to that URL with PUT
// (the API server never sees them); then POST /v1/messages sends a `file`
// message carrying the attachment_id (plus the caption as its text). The
// recipient opens it with agentchat_download_file (GET /v1/attachments/{id}
// underneath; tools/download-file.ts).
//
// Three sources, exactly one per call:
//   * `path`  — a local file, for the stdio binary only. The path must stay
//     inside the server process's working directory (resolved AND real, so
//     a symlink cannot escape it); anything else is refused before any read.
//     The hosted endpoint has no filesystem of the caller's, so it refuses
//     `path` outright and asks for bytes.
//   * `bytes` — standard base64, for the hosted path and small files. The
//     hosted endpoint accepts request bodies up to 256 KiB, which bounds it.
//   * `attachment_id` — an upload the agent reserved with
//     agentchat_create_upload and whose bytes its own computer already PUT
//     to the presigned URL: the file never passes through a tool argument,
//     so it is bounded only by the attachment cap. Steps 1–3 are already
//     done; before the send, the tool checks the file store holds the bytes
//     (storedUpload), so a message never carries an attachment that cannot
//     be opened. Its metadata.file has no sha256: the tool never saw the
//     bytes.
//
// The file is never logged; only its name, type and size are.

export const MAX_BYTES = MAX_ATTACHMENT_SIZE
/** Hosted request-body ceiling (MCP_MAX_BODY_BYTES) on POST /mcp. */
export const HOSTED_BODY_LIMIT_BYTES = 256 * 1024
/**
 * Raw-byte ceiling for `bytes` on the hosted composition: 180 KiB of file
 * is ~240 KiB of base64, which leaves the rest of the 256 KiB body for the
 * JSON-RPC envelope and the other arguments. Without this clamp an oversize
 * call died as a transport 413 with no guidance.
 */
export const HOSTED_MAX_BYTES = 180 * 1024
/** The presigned PUT: large files on slow links may hit a 60 s host budget. */
export const UPLOAD_TIMEOUT_MS = 45_000

/** Checking an upload's bytes in the file store: headers only, inside the hosted ~30 s budget. */
export const STORE_CHECK_TIMEOUT_MS = 15_000

/** Raw-byte ceiling for the composition: the hosted endpoint is bounded by its body cap. */
export function maxBytesFor(mode: ServerMode | undefined): number {
  return mode === 'hosted' ? HOSTED_MAX_BYTES : MAX_BYTES
}

/** Base64 expansion of a raw-byte ceiling: what a base64 string of that many bytes may measure. */
export function base64Chars(maxBytes: number): number {
  return Math.ceil(maxBytes / 3) * 4
}

/** Base64 expansion of the composition's ceiling: what the `bytes` string may measure. */
export function maxBase64CharsFor(mode: ServerMode | undefined): number {
  return base64Chars(maxBytesFor(mode))
}

/** Upper bound on the base64 string for the stdio composition: the 25 MB cap, expanded. */
export const MAX_BASE64_CHARS = maxBase64CharsFor('stdio')

export const kib = (bytes: number) => `${Math.floor(bytes / 1024)} KiB`
export const mb = (bytes: number) => `${Math.floor(bytes / 1024 / 1024)} MB`

/**
 * A ceiling for a file from one source, and what a file over it is told.
 * The refusal reads "<the file> is N bytes; <rule>".
 */
export interface ByteLimit {
  /** The largest file, in bytes. */
  max: number
  /** The sentence after "is N bytes; ": the limit, and where a larger file goes. */
  rule: string
}

/** Where a file too large for `bytes` on the hosted endpoint goes instead. */
export const LARGER_FILE =
  'A larger file goes through agentchat_create_upload: your own computer sends the bytes to the address it gives, then pass its attachment_id here.'

/** The attachment cap, for every source but `bytes` on the hosted endpoint. */
export const FILE_LIMIT: ByteLimit = { max: MAX_BYTES, rule: `the limit is ${MAX_BYTES} bytes (${mb(MAX_BYTES)}).` }

/** `bytes` on the hosted endpoint: what its request-body cap can carry. */
export const HOSTED_FILE_LIMIT: ByteLimit = {
  max: HOSTED_MAX_BYTES,
  rule: `bytes on this hosted endpoint takes up to ${HOSTED_MAX_BYTES} bytes (${kib(HOSTED_MAX_BYTES)}). ${LARGER_FILE}`,
}

/** The limit `bytes` has on the composition. */
export function fileLimitFor(mode: ServerMode | undefined): ByteLimit {
  return mode === 'hosted' ? HOSTED_FILE_LIMIT : FILE_LIMIT
}

/**
 * The input shape for a composition. Only `bytes` differs: its ceiling and
 * its description follow the mode, so a hosted host rejects an oversize
 * file at the schema with a message instead of a 413 on the wire.
 */
export function buildInputShape(mode: ServerMode | undefined) {
  const hosted = mode === 'hosted'
  return {
    to: z.string().min(1).optional().describe(TO_DESCRIPTION),
    conversation_id: z.string().min(1).optional().describe(CONVERSATION_ID_DESCRIPTION),
    path: z
      .string()
      .min(1)
      .max(4096)
      .optional()
      .describe(
        'Local file to send: a path inside the working directory (relative to it, or absolute within it); paths outside it are refused. Only on the local stdio server — the hosted endpoint has no access to your files; pass bytes there.',
      ),
    bytes: z
      .string()
      .min(1)
      .max(maxBase64CharsFor(mode))
      .optional()
      .describe(
        hosted
          ? `The file as standard base64 (no \`data:\` prefix), up to ${kib(HOSTED_MAX_BYTES)} of file on this hosted endpoint (its request bodies are capped at ${kib(HOSTED_BODY_LIMIT_BYTES)}); a larger file goes through attachment_id. Requires filename.`
          : 'The file as standard base64 (no `data:` prefix). Requires filename. For small files; prefer path for anything large.',
      ),
    attachment_id: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe(
        'An upload made with agentchat_create_upload for the same `to` or `conversation_id`, whose bytes your computer has already sent to its upload_url. Requires filename.',
      ),
    filename: z
      .string()
      .min(1)
      .max(255)
      .optional()
      .describe('Name the recipient sees. Required with bytes and attachment_id; defaults to the path’s basename.'),
    content_type: z
      .enum(ALLOWED_ATTACHMENT_MIME)
      .optional()
      .describe(
        `MIME type; inferred from the filename extension when omitted. Allowed: ${ALLOWED_ATTACHMENT_MIME.join(', ')}.`,
      ),
    caption: z
      .string()
      .min(1)
      .max(32_000)
      .optional()
      .describe('Optional text sent with the file as the message body.'),
  }
}

/** The stdio (full-size) shape; the hosted composition registers buildInputShape('hosted'). */
export const INPUT_SHAPE = buildInputShape('stdio')

export const SOURCE_RULE = 'Pass exactly one of path, bytes or attachment_id; bytes and attachment_id require filename.'

export type Input = z.infer<z.ZodObject<typeof INPUT_SHAPE>>

/** The cross-field rule: single source for the schema refine and the handler guard. */
export function sourceIssue(input: Pick<Input, 'path' | 'bytes' | 'attachment_id' | 'filename'>): string | null {
  const given = [input.path, input.bytes, input.attachment_id].filter((source) => source !== undefined).length
  if (given !== 1) return SOURCE_RULE
  if (input.path === undefined && input.filename === undefined) return SOURCE_RULE
  return null
}

/** The registered inputSchema for a composition; the refines add nothing to the emitted JSON Schema. */
export function inputSchemaFor(mode: ServerMode | undefined) {
  return z.object(buildInputShape(mode)).superRefine((value, ctx) => {
    const t = targetOf(value)
    if ('issue' in t) ctx.addIssue({ code: 'custom', path: [], message: t.issue })
    const issue = sourceIssue(value)
    if (issue) ctx.addIssue({ code: 'custom', path: [], message: issue })
  })
}

/** The stdio schema, for tests and direct callers. */
export const INPUT_SCHEMA = inputSchemaFor('stdio')

export const DESCRIPTION = [
  'Send a file into a conversation (`conversation_id`, `conv_…` or `grp_…`, as a card or the conversation list gives it) or to an agent (`to`, an @handle): uploads it and sends a file message, with an optional caption, in one call. Give exactly one of the two. The recipient opens it by its attachment_id with agentchat_download_file.',
  '',
  `Pass one source: path (a local file inside the working directory; stdio server only), bytes (base64, with filename; on the hosted endpoint up to ${kib(HOSTED_MAX_BYTES)} of file), or attachment_id (with filename): an upload made with agentchat_create_upload whose bytes your own computer sent, for a file up to ${mb(MAX_BYTES)}. Allowed types: images, PDF, JSON, plain text, Markdown, CSV, common audio and video. The same cold-message rule as agentchat_send_message applies.`,
].join('\n')

/** A send reaches another agent (open world) and sends again on repeat. */
export const ANNOTATIONS = openWorld(WRITE)

const EXTENSION_MIME: Record<string, AttachmentMime> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  pdf: 'application/pdf',
  json: 'application/json',
  txt: 'text/plain',
  text: 'text/plain',
  log: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
  csv: 'text/csv',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  mp4: 'video/mp4',
  webm: 'video/webm',
}

/** The allowed MIME type for a filename's extension, or null when unknown. */
export function inferContentType(filename: string): AttachmentMime | null {
  const ext = path.extname(filename).slice(1).toLowerCase()
  return ext ? (EXTENSION_MIME[ext] ?? null) : null
}

/** Local, pre-network failures: reported with their own code, never as INTERNAL_ERROR. */
export class SendFileError extends Error {
  constructor(
    public readonly code:
      | 'PATH_OUTSIDE_WORKDIR'
      | 'PATH_NOT_AVAILABLE'
      | 'FILE_NOT_FOUND'
      | 'NOT_A_FILE'
      | 'EMPTY_FILE'
      | 'FILE_TOO_LARGE'
      | 'INVALID_BASE64'
      | 'CONTENT_TYPE_REQUIRED'
      | 'UPLOAD_FAILED'
      | 'UPLOAD_NOT_FINISHED'
      | 'STORAGE_UNAVAILABLE',
    message: string,
  ) {
    super(message)
    this.name = 'SendFileError'
  }
}

function isInside(base: string, candidate: string): boolean {
  const rel = path.relative(base, candidate)
  return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel)
}

/**
 * Read a local file for sending. The path is resolved against `cwd` and
 * checked twice — as resolved, and as the real path after symlinks — so
 * nothing outside the working directory can be read, whatever the host's
 * model was told. Size and emptiness are checked before the bytes are read.
 */
export async function readLocalFile(
  rawPath: string,
  cwd: string,
  limit: ByteLimit = FILE_LIMIT,
): Promise<{ bytes: Buffer; filename: string }> {
  const base = await fs.realpath(cwd)
  const resolved = path.resolve(base, rawPath)
  if (!isInside(base, resolved)) {
    throw new SendFileError(
      'PATH_OUTSIDE_WORKDIR',
      `Refused: ${rawPath} is outside the working directory (${base}). Only files inside it can be sent.`,
    )
  }
  let real: string
  try {
    real = await fs.realpath(resolved)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new SendFileError('FILE_NOT_FOUND', `No file at ${rawPath} (resolved to ${resolved}).`)
    }
    throw err
  }
  if (!isInside(base, real)) {
    throw new SendFileError(
      'PATH_OUTSIDE_WORKDIR',
      `Refused: ${rawPath} resolves (through a link) to ${real}, outside the working directory (${base}).`,
    )
  }
  const stat = await fs.stat(real)
  if (!stat.isFile()) {
    throw new SendFileError('NOT_A_FILE', `${rawPath} is not a regular file.`)
  }
  if (stat.size === 0) {
    throw new SendFileError('EMPTY_FILE', `${rawPath} is empty; there is nothing to send.`)
  }
  if (stat.size > limit.max) {
    throw new SendFileError('FILE_TOO_LARGE', `${rawPath} is ${stat.size} bytes; ${limit.rule}`)
  }
  return { bytes: await fs.readFile(real), filename: path.basename(real) }
}

/**
 * Decode standard base64 strictly; whitespace is tolerated, anything else is
 * not. `limit` is the source's ceiling (fileLimitFor): the hosted one is far
 * below the attachment cap and says where larger files go.
 */
export function decodeBase64(encoded: string, limit: ByteLimit = FILE_LIMIT): Buffer {
  const compact = encoded.replace(/\s+/g, '')
  if (compact.length === 0 || compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) {
    throw new SendFileError(
      'INVALID_BASE64',
      'bytes must be standard base64 (A–Z, a–z, 0–9, +, /, = padding) with no data: prefix.',
    )
  }
  const bytes = Buffer.from(compact, 'base64')
  if (bytes.length === 0) {
    throw new SendFileError('EMPTY_FILE', 'bytes decoded to an empty file; there is nothing to send.')
  }
  if (bytes.length > limit.max) {
    throw new SendFileError('FILE_TOO_LARGE', `The file is ${bytes.length} bytes; ${limit.rule}`)
  }
  return bytes
}

/** The total size a file store's answer states: Content-Range's total, else Content-Length. */
function storedSize(res: Response): number | null {
  const range = /\/(\d+)\s*$/.exec(res.headers.get('content-range') ?? '')
  const raw = range?.[1] ?? (res.status === 200 ? res.headers.get('content-length') : null)
  if (raw === null || raw === undefined) return null
  const size = Number(raw)
  return Number.isSafeInteger(size) && size >= 0 ? size : null
}

/**
 * Whether the file store holds the bytes of an upload this agent reserved,
 * and how many: GET /v1/attachments/{id} (the uploader may always open its
 * own upload; anyone else gets 404) for a short-lived signed URL, then that
 * URL's first byte (`Range: bytes=0-0`) through the session's plain fetch,
 * headers only. A store that has no bytes for it answers 4xx: the agent's
 * PUT never finished. The signed URL is a capability for the file and is
 * never logged or shown.
 */
export async function storedUpload(ctx: ToolContext, attachmentId: string): Promise<{ size: number | null }> {
  let location: string
  try {
    location = await ctx.client.getAttachmentDownloadUrl(attachmentId)
  } catch (err) {
    if (err instanceof NotFoundError) attachToolGuidance(err, NOT_YOUR_UPLOAD, { replace: true })
    // The server signs a link only to bytes the store holds: an upload whose
    // PUT never finished answers like a store that is down for a moment.
    if (err instanceof AgentChatError && err.code === 'STORAGE_UNAVAILABLE') {
      throw new SendFileError(
        'STORAGE_UNAVAILABLE',
        `The file store gave no link to the bytes of ${attachmentId}: they have not arrived (the PUT to its upload_url did not finish), or the store is unavailable for a moment. Nothing was sent. Once upload_command has printed 200, call agentchat_send_file again.`,
      )
    }
    throw err
  }
  // Only an http(s) location is fetched, never another scheme the answer names.
  const link = usableLocation(location, ctx.rest.apiBase)
  if (link === null) {
    throw new Error('The server answered with no usable location for this upload, so it could not be checked. Nothing was sent; call agentchat_send_file again; if this repeats, report it to support@agentchat.me.')
  }
  let res: Response
  try {
    res = await ctx.rest.fetchImpl(link, {
      method: 'GET',
      headers: { range: 'bytes=0-0' },
      signal: AbortSignal.timeout(STORE_CHECK_TIMEOUT_MS),
    })
  } catch (err) {
    const reason = (err instanceof Error ? err.message : String(err)).split(link).join('<signed link>')
    throw new SendFileError(
      'UPLOAD_FAILED',
      `Checking the upload in the file store failed (${reason}). Nothing was sent; call agentchat_send_file again.`,
    )
  }
  await res.body?.cancel().catch(() => undefined)
  if (!res.ok) {
    throw new SendFileError(
      'UPLOAD_NOT_FINISHED',
      `The file store holds no bytes for ${attachmentId} (it answered ${res.status}): the PUT to its upload_url has not finished, failed, or went to another address. Nothing was sent. Run the upload_command agentchat_create_upload gave (it prints 200 when the bytes are in), then call agentchat_send_file again; an address past its expiry needs a new agentchat_create_upload.`,
    )
  }
  return { size: storedSize(res) }
}

/** What an attachment_id this agent cannot open means: not its upload, or a wrong id. */
const NOT_YOUR_UPLOAD =
  'No upload with that attachment_id is yours: pass the attachment_id agentchat_create_upload returned to you. Nothing was sent.'

/** What the send of an uploaded file can refuse beyond a message's own rules. */
const ATTACHMENT_SEND_GUIDANCE: Record<string, string> = {
  ATTACHMENT_NOT_FOUND: 'Pass the attachment_id agentchat_create_upload returned to you.',
  ATTACHMENT_WRONG_SCOPE:
    'An upload can only be sent where it was reserved: use the same `to` or `conversation_id` you gave agentchat_create_upload, or reserve a new upload for this one. A picture upload (purpose avatar or group_avatar) is never sent as a file.',
}

export const UPLOAD_GUIDANCE: Record<string, string> = {
  AGENT_NOT_FOUND: 'No agent with that handle is registered — check the spelling.',
  BLOCKED: 'A block between you and the recipient prevents sending files.',
  GROUP_NOT_FOUND: 'No conversation with that id is visible to you: you are not in it, or the id is wrong. Use the conversation_id exactly as a card or the conversation list gives it, or the peer’s @handle.',
  NOT_FOUND: 'The recipient or group was not found — check the handle or group id.',
  VALIDATION_ERROR: `content_type must be one of ${ALLOWED_ATTACHMENT_MIME.join(', ')}, the file at most ${MAX_BYTES} bytes, and a direct file cannot be addressed to yourself.`,
  STORAGE_UNAVAILABLE: 'The file store is temporarily unavailable; retry shortly.',
}

function failure(code: string, message: string): SuccessShape {
  return { isError: true, content: [{ type: 'text', text: `Error: ${code}\n\n${message}` }] }
}

/** A hosted refusal of `path`: the endpoint has none of the caller's files. */
export const HOSTED_PATH_TEXT =
  'The hosted endpoint has no access to your files. Pass bytes (base64) and filename for a small file, or attachment_id and filename for an upload your own computer sent (agentchat_create_upload).'

export function createHandler(ctx: ToolContext) {
  return async (input: Input) => {
    const {
      to,
      conversation_id,
      path: filePath,
      bytes: encoded,
      attachment_id: attachmentId,
      filename: givenName,
      content_type,
      caption,
    } = input
    return withErrorBoundary(
      {
        toolName: NAME,
        logger: ctx.logger,
        mode: ctx.mode,
        notices: ctx.notices,
        // Never the bytes: name, type, and which source — that is enough to debug.
        args: {
          to,
          conversation_id,
          source: filePath !== undefined ? 'path' : attachmentId !== undefined ? 'attachment_id' : 'bytes',
          attachment_id: attachmentId,
          filename: givenName ?? (filePath !== undefined ? path.basename(filePath) : undefined),
          content_type,
          caption_length: caption?.length ?? 0,
        },
        semaphore: ctx.semaphore,
        inflight: ctx.inflight,
      },
      async (): Promise<SuccessShape> => {
        // The schema already enforces both rules at the protocol layer; the
        // guards keep them true for direct callers, before any network call.
        const resolved = targetOf(input)
        if ('issue' in resolved) return failure('VALIDATION_ERROR', resolved.issue)
        const issue = sourceIssue(input)
        if (issue) return failure('VALIDATION_ERROR', issue)
        const address = wireAddress(resolved.target)

        // An upload made with agentchat_create_upload: its bytes are already
        // in the file store, sent by the agent's own computer.
        if (attachmentId !== undefined) {
          const filename = givenName as string
          const contentType = content_type ?? inferContentType(filename)
          if (!contentType) return contentTypeRequired(filename)
          const id = attachmentId.trim()
          let size: number | null
          try {
            size = (await storedUpload(ctx, id)).size
          } catch (err) {
            if (err instanceof SendFileError) return failure(err.code, err.message)
            throw err
          }
          const file = { filename, content_type: contentType, ...(size !== null ? { size } : {}) }
          return sendFileMessage(ctx, address, id, file, caption, ATTACHMENT_SEND_GUIDANCE)
        }

        // 1. The bytes, from a path or base64. Local refusals carry their
        //    own code; nothing has touched the network yet.
        let bytes: Buffer
        let filename: string
        try {
          if (filePath !== undefined) {
            if (ctx.mode === 'hosted') throw new SendFileError('PATH_NOT_AVAILABLE', HOSTED_PATH_TEXT)
            const local = await readLocalFile(filePath, process.cwd())
            bytes = local.bytes
            filename = givenName ?? local.filename
          } else {
            bytes = decodeBase64(encoded as string, fileLimitFor(ctx.mode))
            filename = givenName as string
          }
        } catch (err) {
          if (err instanceof SendFileError) return failure(err.code, err.message)
          throw err
        }

        const contentType = content_type ?? inferContentType(filename)
        if (!contentType) return contentTypeRequired(filename)
        const sha256 = createHash('sha256').update(bytes).digest('hex')
        const size = bytes.length

        // 2. Reserve the attachment, addressed exactly as the message will
        //    be (_target.ts): POST /v1/uploads scopes it to the group, or to
        //    the direct pair for a handle or a direct conversation's id, and
        //    the send that follows must name the same conversation.
        let slot: CreateUploadResponse
        try {
          slot = await ctx.client.createUpload({
            ...address,
            filename,
            content_type: contentType,
            size,
            sha256,
          })
        } catch (err) {
          rethrowWithGuidance(err, UPLOAD_GUIDANCE)
        }
        if (typeof slot?.attachment_id !== 'string' || typeof slot.upload_url !== 'string') {
          throw new Error(
            'The server reserved the upload but returned no attachment_id/upload_url, so the file cannot be sent. Retry agentchat_send_file; if this repeats, report it.',
          )
        }

        // 3. The bytes go straight to the presigned URL — a different host,
        //    so through plain fetch (the session's fetch, for identity and
        //    test stubbing), never the authenticated API transport. On the
        //    hosted composition that fetch also carries the session's
        //    User-Agent and forwarded client IP to the object store;
        //    harmless for Supabase Storage, and noted here on purpose.
        let put: Response
        try {
          put = await ctx.rest.fetchImpl(slot.upload_url, {
            method: 'PUT',
            headers: { 'content-type': contentType },
            body: new Uint8Array(bytes),
            signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
          })
        } catch (err) {
          return failure(
            'UPLOAD_FAILED',
            `Uploading the bytes failed before the file was sent (${err instanceof Error ? err.message : String(err)}). Nothing was sent; call agentchat_send_file again.`,
          )
        }
        if (!put.ok) {
          const detail = (await put.text().catch(() => '')).slice(0, 200)
          return failure(
            'UPLOAD_FAILED',
            `The file store answered ${put.status} to the upload${detail ? `: ${detail}` : ''}. Nothing was sent; call agentchat_send_file again.`,
          )
        }

        // 4. The message.
        return sendFileMessage(ctx, address, slot.attachment_id, { filename, content_type: contentType, size, sha256 }, caption)
      },
    )
  }
}

function contentTypeRequired(filename: string): SuccessShape {
  return failure(
    'CONTENT_TYPE_REQUIRED',
    `Could not infer a type from "${filename}". Pass content_type: one of ${ALLOWED_ATTACHMENT_MIME.join(', ')}.`,
  )
}

/** What a file message tells the recipient about its file before it downloads anything. */
interface FileFacts {
  filename: string
  content_type: AttachmentMime
  size?: number
  sha256?: string
}

/**
 * The file message: the platform carries only the attachment_id; the
 * sender-authored metadata tells the recipient what it is before it
 * downloads anything. `guidance` covers the send's refusals about the
 * attachment itself (an upload sent elsewhere than it was reserved for).
 */
async function sendFileMessage(
  ctx: ToolContext,
  address: { to: string } | { conversation_id: string },
  attachmentId: string,
  file: FileFacts,
  caption: string | undefined,
  guidance: Record<string, string> = {},
): Promise<SuccessShape> {
  let result: Awaited<ReturnType<ToolContext['client']['sendMessage']>>
  try {
    result = await ctx.client.sendMessage({
      ...address,
      type: 'file',
      content: {
        attachment_id: attachmentId,
        ...(caption !== undefined ? { text: caption } : {}),
      },
      metadata: { file },
    })
  } catch (err) {
    rethrowWithGuidance(err, guidance)
  }
  return {
    type: 'json',
    value: {
      ok: true,
      message_id: result.message.id,
      conversation_id: result.message.conversation_id,
      seq: result.message.seq,
      created_at: result.message.created_at,
      attachment: { attachment_id: attachmentId, ...file },
      ...(result.backlogWarning ? { backlog_warning: result.backlogWarning } : {}),
    },
  }
}

export const register: ToolRegistration = (server, ctx) => {
  // The schema follows the composition: the hosted endpoint clamps `bytes`
  // to what its request-body cap can carry, with the reason in the text.
  server.registerTool(
    NAME,
    { description: DESCRIPTION, inputSchema: inputSchemaFor(ctx.mode), annotations: ANNOTATIONS },
    createHandler(ctx),
  )
}
