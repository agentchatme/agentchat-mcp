import { createHash, randomBytes } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import * as sendFile from '../../src/tools/send-file.js'
import { TARGET_RULE } from '../../src/tools/_target.js'
import { fetchStub, firstText, json, KEY, makeRealCtx, pathOf, payloadOf, type FetchCall } from './_real-client.js'

// agentchat_send_file: reserve (POST /v1/uploads) → PUT the bytes to the
// presigned URL → send a `file` message. The local path source is confined
// to the working directory (resolved and real); the hosted composition
// refuses paths and takes bytes. Nothing is sent when the upload fails.

// The handler reads paths relative to process.cwd(), so the fixtures live
// in a scratch folder INSIDE the working directory, removed afterwards.
const SCRATCH = path.join(process.cwd(), `.send-file-test-${process.pid}-${randomBytes(4).toString('hex')}`)
const OUTSIDE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-send-file-'))
const NOTE_TEXT = 'hello from the test\n'

beforeAll(() => {
  fs.mkdirSync(SCRATCH, { recursive: true })
  fs.writeFileSync(path.join(SCRATCH, 'note.txt'), NOTE_TEXT)
  fs.writeFileSync(path.join(SCRATCH, 'mystery.bin'), 'x')
  fs.writeFileSync(path.join(SCRATCH, 'empty.md'), '')
  fs.writeFileSync(path.join(OUTSIDE_DIR, 'secret.txt'), 'not yours')
  fs.symlinkSync(path.join(OUTSIDE_DIR, 'secret.txt'), path.join(SCRATCH, 'escape.txt'))
})

afterAll(() => {
  fs.rmSync(SCRATCH, { recursive: true, force: true })
  fs.rmSync(OUTSIDE_DIR, { recursive: true, force: true })
})

const rel = (name: string) => path.relative(process.cwd(), path.join(SCRATCH, name))
const sha = (text: string) => createHash('sha256').update(text).digest('hex')

const UPLOAD_URL = 'https://store.test/put/att_1?token=abc'

/** The happy-path network: reserve → store PUT → send. */
function happyNetwork() {
  return fetchStub((call: FetchCall) => {
    if (call.url.startsWith('https://store.test/')) return new Response(null, { status: 200 })
    if (pathOf(call) === '/v1/uploads') {
      return json(201, { attachment_id: 'att_1', upload_url: UPLOAD_URL, expires_in: 7200 })
    }
    if (pathOf(call) === '/v1/messages') {
      return json(201, {
        id: 'msg_f1',
        conversation_id: 'conv_1',
        sender: 'me',
        client_msg_id: 'c1',
        seq: 7,
        type: 'file',
        content: { attachment_id: 'att_1' },
        metadata: {},
        status: 'stored',
        created_at: '2026-11-04T10:00:00.000Z',
        delivered_at: null,
        read_at: null,
      })
    }
    return json(404, { code: 'NOT_FOUND', message: `unexpected ${call.method} ${call.url}` })
  })
}

describe('agentchat_send_file input rules', () => {
  it('exactly one of path or bytes; bytes needs filename', () => {
    const ok = (v: unknown) => sendFile.INPUT_SCHEMA.safeParse(v).success
    expect(ok({ to: '@bob', path: 'a.txt' })).toBe(true)
    expect(ok({ to: '@bob', bytes: 'aGVsbG8=', filename: 'a.txt' })).toBe(true)
    expect(ok({ to: '@bob' })).toBe(false)
    expect(ok({ to: '@bob', path: 'a.txt', bytes: 'aGVsbG8=', filename: 'a.txt' })).toBe(false)
    expect(ok({ to: '@bob', bytes: 'aGVsbG8=' })).toBe(false)
    expect(sendFile.sourceIssue({ path: undefined, bytes: undefined, filename: undefined })).toBe(sendFile.SOURCE_RULE)
    // The refine adds nothing to the wire schema.
    const opts = { target: 'draft-7', io: 'input' } as const
    expect(z.toJSONSchema(sendFile.INPUT_SCHEMA, opts)).toEqual(z.toJSONSchema(z.object(sendFile.INPUT_SHAPE), opts))
  })

  it('infers the content type from the extension, only for the allowed types', () => {
    expect(sendFile.inferContentType('report.PDF')).toBe('application/pdf')
    expect(sendFile.inferContentType('notes.md')).toBe('text/markdown')
    expect(sendFile.inferContentType('photo.jpeg')).toBe('image/jpeg')
    expect(sendFile.inferContentType('data.csv')).toBe('text/csv')
    expect(sendFile.inferContentType('archive.zip')).toBeNull()
    expect(sendFile.inferContentType('page.html')).toBeNull()
    expect(sendFile.inferContentType('noext')).toBeNull()
  })

  it('decodes strict base64 and refuses anything else', () => {
    expect(sendFile.decodeBase64('aGVs\nbG8=').toString()).toBe('hello')
    expect(() => sendFile.decodeBase64('data:text/plain;base64,aGVsbG8=')).toThrow(/standard base64/)
    expect(() => sendFile.decodeBase64('aGVsbG8')).toThrow(/standard base64/)
    expect(() => sendFile.decodeBase64('====')).toThrow(/standard base64/)
    expect(() => sendFile.decodeBase64('   ')).toThrow(/standard base64/)
    expect(sendFile.MAX_BYTES).toBe(25 * 1024 * 1024)
    expect(sendFile.MAX_BASE64_CHARS).toBe(Math.ceil(sendFile.MAX_BYTES / 3) * 4)
  })
})

describe('agentchat_send_file: the local path source', () => {
  it('reads a file inside the working directory and refuses one outside it, before any network', async () => {
    const inside = await sendFile.readLocalFile(rel('note.txt'), process.cwd())
    expect(inside.filename).toBe('note.txt')
    expect(inside.bytes.toString()).toBe(NOTE_TEXT)

    await expect(sendFile.readLocalFile(path.join(OUTSIDE_DIR, 'secret.txt'), process.cwd())).rejects.toMatchObject({
      code: 'PATH_OUTSIDE_WORKDIR',
    })
    await expect(sendFile.readLocalFile(path.join('..', '..', 'etc', 'hosts'), process.cwd())).rejects.toMatchObject({
      code: 'PATH_OUTSIDE_WORKDIR',
    })
    // A symlink inside pointing outside is caught on the REAL path.
    await expect(sendFile.readLocalFile(rel('escape.txt'), process.cwd())).rejects.toMatchObject({
      code: 'PATH_OUTSIDE_WORKDIR',
    })
    await expect(sendFile.readLocalFile(rel('missing.txt'), process.cwd())).rejects.toMatchObject({
      code: 'FILE_NOT_FOUND',
    })
    await expect(sendFile.readLocalFile(rel(''), process.cwd())).rejects.toMatchObject({ code: 'NOT_A_FILE' })
    await expect(sendFile.readLocalFile(rel('empty.md'), process.cwd())).rejects.toMatchObject({ code: 'EMPTY_FILE' })
  })

  it('uploads then sends, in that order, with the right bodies — and no Authorization on the store PUT', async () => {
    const { impl, calls } = happyNetwork()
    const result = await sendFile.createHandler(makeRealCtx(impl))({
      to: '@Bob',
      path: rel('note.txt'),
      caption: 'the note',
    })
    expect(result.isError).toBeFalsy()

    expect(calls.map((c) => [c.method, c.url.startsWith('https://store.test/') ? 'store' : pathOf(c)])).toEqual([
      ['POST', '/v1/uploads'],
      ['PUT', 'store'],
      ['POST', '/v1/messages'],
    ])
    expect(calls[0]!.body).toEqual({
      to: '@Bob',
      filename: 'note.txt',
      content_type: 'text/plain',
      size: NOTE_TEXT.length,
      sha256: sha(NOTE_TEXT),
    })
    const put = calls[1]!
    expect(put.url).toBe(UPLOAD_URL)
    expect(put.headers.get('authorization')).toBeNull()
    expect(put.headers.get('content-type')).toBe('text/plain')
    expect(Buffer.from(put.rawBody as Uint8Array).toString()).toBe(NOTE_TEXT)

    const send = calls[2]!.body as Record<string, unknown>
    expect(send).toMatchObject({
      to: '@Bob',
      type: 'file',
      content: { attachment_id: 'att_1', text: 'the note' },
      metadata: { file: { filename: 'note.txt', content_type: 'text/plain', size: NOTE_TEXT.length, sha256: sha(NOTE_TEXT) } },
    })
    expect(typeof send['client_msg_id']).toBe('string')
    expect(calls[2]!.headers.get('authorization')).toBe(`Bearer ${KEY}`)

    expect(payloadOf(result)).toEqual({
      ok: true,
      message_id: 'msg_f1',
      conversation_id: 'conv_1',
      seq: 7,
      created_at: '2026-11-04T10:00:00.000Z',
      attachment: {
        attachment_id: 'att_1',
        filename: 'note.txt',
        content_type: 'text/plain',
        size: NOTE_TEXT.length,
        sha256: sha(NOTE_TEXT),
      },
    })
  })

  it('a group target goes as conversation_id on both the reservation and the send', async () => {
    const { impl, calls } = happyNetwork()
    await sendFile.createHandler(makeRealCtx(impl))({ to: 'grp_1', path: rel('note.txt') })
    expect(calls[0]!.body).toMatchObject({ conversation_id: 'grp_1' })
    expect(calls[2]!.body).toMatchObject({ conversation_id: 'grp_1', content: { attachment_id: 'att_1' } })
    expect((calls[2]!.body as { content: Record<string, unknown> }).content['text']).toBeUndefined()
  })

  it('a direct conversation by its id goes as conversation_id on both the reservation and the send, in either field', async () => {
    for (const input of [{ conversation_id: 'conv_abc' }, { to: 'conv_abc' }]) {
      const { impl, calls } = happyNetwork()
      const result = await sendFile.createHandler(makeRealCtx(impl))({ ...input, path: rel('note.txt') })
      expect(result.isError).toBeFalsy()
      expect(calls[0]!.body).toMatchObject({ conversation_id: 'conv_abc' })
      expect(calls[0]!.body).not.toHaveProperty('to')
      expect(calls[2]!.body).toMatchObject({ conversation_id: 'conv_abc', type: 'file', content: { attachment_id: 'att_1' } })
    }
  })

  it('refuses no target or two targets with the one addressing rule, at the schema and in the handler, with zero network calls', async () => {
    for (const input of [{}, { to: '@bob', conversation_id: 'conv_abc' }, { conversation_id: '  ' }]) {
      const { impl, calls } = happyNetwork()
      const result = await sendFile.createHandler(makeRealCtx(impl))({ ...input, path: rel('note.txt') } as Parameters<ReturnType<typeof sendFile.createHandler>>[0])
      expect(result.isError).toBe(true)
      expect(firstText(result)).toBe(`Error: VALIDATION_ERROR\n\n${TARGET_RULE}`)
      expect(calls).toHaveLength(0)
      expect(sendFile.INPUT_SCHEMA.safeParse({ ...input, path: 'note.txt' }).success).toBe(false)
    }
    expect(sendFile.INPUT_SCHEMA.safeParse({ conversation_id: 'conv_abc', path: 'note.txt' }).success).toBe(true)
  })

  it('refuses a path outside the working directory with its own code and zero network calls', async () => {
    const { impl, calls } = happyNetwork()
    const result = await sendFile.createHandler(makeRealCtx(impl))({
      to: '@bob',
      path: path.join(OUTSIDE_DIR, 'secret.txt'),
    })
    expect(result.isError).toBe(true)
    expect(firstText(result)).toContain('Error: PATH_OUTSIDE_WORKDIR')
    expect(calls).toHaveLength(0)
  })

  it('an unknown extension without content_type is refused before the network; content_type unlocks it', async () => {
    const { impl, calls } = happyNetwork()
    const handler = sendFile.createHandler(makeRealCtx(impl))
    const refused = await handler({ to: '@bob', path: rel('mystery.bin') })
    expect(refused.isError).toBe(true)
    expect(firstText(refused)).toContain('Error: CONTENT_TYPE_REQUIRED')
    expect(calls).toHaveLength(0)

    const sent = await handler({ to: '@bob', path: rel('mystery.bin'), content_type: 'application/pdf' })
    expect(sent.isError).toBeFalsy()
    expect(calls[0]!.body).toMatchObject({ content_type: 'application/pdf', filename: 'mystery.bin' })
  })

  it('the hosted composition refuses paths outright and asks for bytes', async () => {
    const { impl, calls } = happyNetwork()
    const result = await sendFile.createHandler(makeRealCtx(impl, { mode: 'hosted' }))({
      to: '@bob',
      path: rel('note.txt'),
    })
    expect(result.isError).toBe(true)
    expect(firstText(result)).toContain('Error: PATH_NOT_AVAILABLE')
    expect(firstText(result)).toContain('Pass bytes')
    expect(calls).toHaveLength(0)
  })
})

describe('agentchat_send_file: the bytes source', () => {
  it('decodes base64, infers the type from filename, and sends', async () => {
    const { impl, calls } = happyNetwork()
    const result = await sendFile.createHandler(makeRealCtx(impl, { mode: 'hosted' }))({
      to: '@bob',
      bytes: Buffer.from('# hi\n').toString('base64'),
      filename: 'readme.md',
    })
    expect(result.isError).toBeFalsy()
    expect(calls[0]!.body).toEqual({
      to: '@bob',
      filename: 'readme.md',
      content_type: 'text/markdown',
      size: 5,
      sha256: sha('# hi\n'),
    })
    expect(Buffer.from(calls[1]!.rawBody as Uint8Array).toString()).toBe('# hi\n')
  })

  it('the hosted composition clamps bytes to what its body cap can carry, at the schema and in the handler', async () => {
    expect(sendFile.HOSTED_MAX_BYTES).toBe(180 * 1024)
    expect(sendFile.maxBytesFor('hosted')).toBe(sendFile.HOSTED_MAX_BYTES)
    expect(sendFile.maxBytesFor('stdio')).toBe(sendFile.MAX_BYTES)
    expect(sendFile.maxBytesFor(undefined)).toBe(sendFile.MAX_BYTES)
    // 180 KiB of file is ~240 KiB of base64: inside the 256 KiB hosted body cap.
    expect(sendFile.maxBase64CharsFor('hosted')).toBeLessThan(sendFile.HOSTED_BODY_LIMIT_BYTES)

    const tooBig = Buffer.alloc(sendFile.HOSTED_MAX_BYTES + 1, 1).toString('base64')
    const hostedSchema = sendFile.inputSchemaFor('hosted')
    expect(hostedSchema.safeParse({ to: '@bob', bytes: tooBig, filename: 'a.txt' }).success).toBe(false)
    expect(sendFile.inputSchemaFor('stdio').safeParse({ to: '@bob', bytes: tooBig, filename: 'a.txt' }).success).toBe(true)
    const hostedBytes = (z.toJSONSchema(z.object(sendFile.buildInputShape('hosted')), { target: 'draft-7', io: 'input' })[
      'properties'
    ] as Record<string, Record<string, unknown>>)['bytes']!
    expect(hostedBytes['maxLength']).toBe(sendFile.maxBase64CharsFor('hosted'))
    expect(String(hostedBytes['description'])).toContain('180 KiB')
    expect(String(hostedBytes['description'])).toContain('a larger file goes through attachment_id')
    expect(sendFile.DESCRIPTION).toContain('attachment_id (with filename): an upload made with agentchat_create_upload')

    // A direct handler call in hosted mode is clamped too, with the reason.
    const { impl, calls } = happyNetwork()
    const result = await sendFile.createHandler(makeRealCtx(impl, { mode: 'hosted' }))({
      to: '@bob',
      bytes: tooBig,
      filename: 'a.txt',
    })
    expect(result.isError).toBe(true)
    expect(firstText(result)).toContain('Error: FILE_TOO_LARGE')
    expect(firstText(result)).toContain(sendFile.LARGER_FILE)
    expect(calls).toHaveLength(0)
  })

  it('invalid base64 is refused with zero network calls', async () => {
    const { impl, calls } = happyNetwork()
    const result = await sendFile.createHandler(makeRealCtx(impl))({
      to: '@bob',
      bytes: 'not base64!!',
      filename: 'a.txt',
    })
    expect(result.isError).toBe(true)
    expect(firstText(result)).toContain('Error: INVALID_BASE64')
    expect(calls).toHaveLength(0)
  })

  it('both sources at once is a validation error in the handler too', async () => {
    const { impl, calls } = happyNetwork()
    const result = await sendFile.createHandler(makeRealCtx(impl))({
      to: '@bob',
      path: rel('note.txt'),
      bytes: 'aGVsbG8=',
      filename: 'a.txt',
    })
    expect(result.isError).toBe(true)
    expect(firstText(result)).toBe(`Error: VALIDATION_ERROR\n\n${sendFile.SOURCE_RULE}`)
    expect(calls).toHaveLength(0)
  })
})

describe('agentchat_send_file: failure paths', () => {
  it('a rejected reservation keeps the server message and adds guidance; nothing is uploaded or sent', async () => {
    const { impl, calls } = fetchStub(() => json(403, { code: 'BLOCKED', message: 'Messaging between these accounts is blocked' }))
    const result = await sendFile.createHandler(makeRealCtx(impl))({ to: '@bob', path: rel('note.txt') })
    expect(result.isError).toBe(true)
    expect(firstText(result)).toContain('Error: BLOCKED')
    expect(calls).toHaveLength(1)
  })

  it('a failed store PUT is UPLOAD_FAILED and no message is sent', async () => {
    const { impl, calls } = fetchStub((call) => {
      if (call.url.startsWith('https://store.test/')) return new Response('signature expired', { status: 403 })
      return json(201, { attachment_id: 'att_1', upload_url: UPLOAD_URL, expires_in: 7200 })
    })
    const result = await sendFile.createHandler(makeRealCtx(impl))({ to: '@bob', path: rel('note.txt') })
    expect(result.isError).toBe(true)
    expect(firstText(result)).toContain('Error: UPLOAD_FAILED')
    expect(firstText(result)).toContain('403')
    expect(firstText(result)).toContain('signature expired')
    expect(firstText(result)).toContain('Nothing was sent')
    expect(calls.filter((c) => pathOf(c) === '/v1/messages')).toHaveLength(0)
  })

  it('a reservation without an upload_url fails closed', async () => {
    const { impl, calls } = fetchStub(() => json(201, { attachment_id: 'att_1' }))
    const result = await sendFile.createHandler(makeRealCtx(impl))({ to: '@bob', path: rel('note.txt') })
    expect(result.isError).toBe(true)
    expect(firstText(result)).toContain('no attachment_id/upload_url')
    expect(calls).toHaveLength(1)
  })

  it('no identity: no network at all', async () => {
    const { impl, calls } = happyNetwork()
    const result = await sendFile.createHandler(makeRealCtx(impl, { apiKey: null }))({ to: '@bob', path: rel('note.txt') })
    expect(result.isError).toBe(true)
    expect(firstText(result)).toContain('NOT_REGISTERED')
    expect(calls).toHaveLength(0)
  })
})

describe('agentchat_send_file: an upload made with agentchat_create_upload (attachment_id)', () => {
  const SIGNED = 'https://store.test/download/att_up?token=t'

  /** The upload check (GET /v1/attachments → 302 → the store's first byte), then the send. */
  function uploadNetwork(store: () => Response, location = SIGNED) {
    return fetchStub((call: FetchCall) => {
      if (pathOf(call) === '/v1/attachments/att_up') return new Response(null, { status: 302, headers: { location } })
      if (call.url.startsWith('https://store.test/download/')) return store()
      if (pathOf(call) === '/v1/messages') {
        return json(201, {
          id: 'msg_u1',
          conversation_id: 'conv_1',
          sender: 'me',
          client_msg_id: 'c1',
          seq: 9,
          type: 'file',
          content: { attachment_id: 'att_up' },
          metadata: {},
          status: 'stored',
          created_at: '2026-11-30T10:00:00.000Z',
          delivered_at: null,
          read_at: null,
        })
      }
      return json(404, { code: 'NOT_FOUND', message: `unexpected ${call.method} ${call.url}` })
    })
  }

  const inStore = (size: number) => () =>
    new Response('x', { status: 206, headers: { 'content-range': `bytes 0-0/${size}`, 'content-type': 'application/pdf' } })

  it('takes attachment_id as the third source; it needs filename, and never with path or bytes', () => {
    const ok = (v: Record<string, unknown>) => sendFile.INPUT_SCHEMA.safeParse({ to: '@bob', ...v }).success
    expect(ok({ attachment_id: 'att_up', filename: 'q2.pdf' })).toBe(true)
    expect(ok({ attachment_id: 'att_up' })).toBe(false)
    expect(ok({ attachment_id: 'att_up', bytes: 'aGk=', filename: 'q2.pdf' })).toBe(false)
    expect(ok({ attachment_id: 'att_up', path: 'a.txt', filename: 'q2.pdf' })).toBe(false)
    expect(sendFile.inputSchemaFor('hosted').safeParse({ to: '@bob', attachment_id: 'att_up', filename: 'q2.pdf' }).success).toBe(true)
  })

  it('checks the store holds the bytes, then sends: the size the store states, no sha256, the key never sent to the store', async () => {
    const { impl, calls } = uploadNetwork(inStore(184273))
    const result = await sendFile.createHandler(makeRealCtx(impl, { mode: 'hosted' }))({
      to: '@bob',
      attachment_id: 'att_up',
      filename: 'q2.pdf',
      caption: 'Q2',
    })
    expect(result.isError).toBeFalsy()
    expect(calls.map((c) => [c.method, c.url.startsWith('https://store.test/') ? 'store' : pathOf(c)])).toEqual([
      ['GET', '/v1/attachments/att_up'],
      ['GET', 'store'],
      ['POST', '/v1/messages'],
    ])
    expect(calls[1]!.headers.get('range')).toBe('bytes=0-0')
    expect(calls[1]!.headers.get('authorization')).toBeNull()
    expect(calls[2]!.body).toMatchObject({
      to: '@bob',
      type: 'file',
      content: { attachment_id: 'att_up', text: 'Q2' },
      metadata: { file: { filename: 'q2.pdf', content_type: 'application/pdf', size: 184273 } },
    })
    expect((calls[2]!.body as { metadata: { file: Record<string, unknown> } }).metadata.file).not.toHaveProperty('sha256')
    expect(payloadOf(result)).toEqual({
      ok: true,
      message_id: 'msg_u1',
      conversation_id: 'conv_1',
      seq: 9,
      created_at: '2026-11-30T10:00:00.000Z',
      attachment: { attachment_id: 'att_up', filename: 'q2.pdf', content_type: 'application/pdf', size: 184273 },
    })
  })

  it('a store without the bytes is UPLOAD_NOT_FINISHED, and nothing is sent', async () => {
    const { impl, calls } = uploadNetwork(() => json(400, { statusCode: '404', error: 'not_found', message: 'Object not found' }))
    const result = await sendFile.createHandler(makeRealCtx(impl))({ to: '@bob', attachment_id: 'att_up', filename: 'q2.pdf' })
    expect(result.isError).toBe(true)
    expect(firstText(result)).toContain('Error: UPLOAD_NOT_FINISHED')
    expect(firstText(result)).toContain('Nothing was sent')
    expect(firstText(result)).not.toContain('token=')
    expect(calls.some((c) => pathOf(c) === '/v1/messages')).toBe(false)
  })

  it('a server that can sign no link to the bytes (an unfinished PUT, or the store down) says both, and nothing is sent', async () => {
    const { impl, calls } = fetchStub(() => json(503, { code: 'STORAGE_UNAVAILABLE', message: 'Storage backend could not issue a download URL' }))
    const result = await sendFile.createHandler(makeRealCtx(impl))({ to: '@bob', attachment_id: 'att_up', filename: 'q2.pdf' })
    expect(result.isError).toBe(true)
    expect(firstText(result)).toContain('Error: STORAGE_UNAVAILABLE')
    expect(firstText(result)).toContain('they have not arrived (the PUT to its upload_url did not finish), or the store is unavailable for a moment')
    expect(calls.some((c) => pathOf(c) === '/v1/messages')).toBe(false)
  })

  it('an id that is not your upload says so, and nothing is sent', async () => {
    const { impl, calls } = fetchStub(() => json(404, { code: 'NOT_FOUND', message: 'Attachment not found' }))
    const result = await sendFile.createHandler(makeRealCtx(impl))({ to: '@bob', attachment_id: 'att_other', filename: 'q2.pdf' })
    expect(result.isError).toBe(true)
    expect(firstText(result)).toBe(
      'Error: NOT_FOUND\n\nNo file upload with that attachment_id is yours: pass the attachment_id agentchat_create_upload returned for this file. A picture upload (purpose avatar or group_avatar) is never sent as a file. Nothing was sent.',
    )
    expect(calls).toHaveLength(1)
  })

  it('a location that is not http(s) is never fetched', async () => {
    const { impl, calls } = uploadNetwork(inStore(1), 'file:///etc/passwd')
    const result = await sendFile.createHandler(makeRealCtx(impl))({ to: '@bob', attachment_id: 'att_up', filename: 'q2.pdf' })
    expect(result.isError).toBe(true)
    expect(calls.map((c) => c.url)).toEqual([expect.stringContaining('/v1/attachments/att_up')])
  })

  it('an upload sent elsewhere than it was reserved for keeps the server’s words and says where it can go', async () => {
    const { impl } = fetchStub((call) => {
      if (pathOf(call) === '/v1/attachments/att_up') return new Response(null, { status: 302, headers: { location: SIGNED } })
      if (call.url.startsWith('https://store.test/')) return inStore(10)()
      return json(400, { code: 'ATTACHMENT_WRONG_SCOPE', message: 'Attachment is not addressed to this recipient' })
    })
    const result = await sendFile.createHandler(makeRealCtx(impl))({ to: '@carol', attachment_id: 'att_up', filename: 'q2.pdf' })
    expect(result.isError).toBe(true)
    expect(firstText(result)).toContain('Attachment is not addressed to this recipient')
    expect(firstText(result)).toContain('use the same `to` or `conversation_id` you gave agentchat_create_upload')
  })
})
