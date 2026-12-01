import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import * as createUpload from '../../src/tools/create-upload.js'
import { TARGET_RULE } from '../../src/tools/_target.js'
import { fetchStub, firstText, json, makeRealCtx, pathOf, payloadOf } from './_real-client.js'

// agentchat_create_upload: POST /v1/uploads reserves an upload; the agent's
// own computer PUTs the bytes to the presigned URL (the answer's
// upload_command); another tool uses the attachment_id. The purpose decides
// the target: a file to send (`to` or `conversation_id`), the agent's own
// picture (none), a group's picture (the group as conversation_id).

const SHA = 'AB'.repeat(32)
const UPLOAD_URL = "https://store.test/storage/v1/object/upload/sign/att_9?token=x'y&z=1"

function reserved() {
  return fetchStub(() => json(201, { attachment_id: 'att_9', upload_url: UPLOAD_URL, expires_in: 7200 }))
}

describe('agentchat_create_upload: what it takes', () => {
  it('a file needs exactly one target; your picture none; a group picture the group as conversation_id', () => {
    const ok = (v: Record<string, unknown>) =>
      createUpload.INPUT_SCHEMA.safeParse({ filename: 'a.png', size: 10, sha256: SHA, ...v }).success
    expect(ok({ to: '@bob' })).toBe(true)
    expect(ok({ conversation_id: 'conv_1' })).toBe(true)
    expect(ok({})).toBe(false)
    expect(ok({ to: '@bob', conversation_id: 'conv_1' })).toBe(false)
    expect(ok({ purpose: 'avatar' })).toBe(true)
    expect(ok({ purpose: 'avatar', to: '@bob' })).toBe(false)
    expect(ok({ purpose: 'group_avatar', conversation_id: 'grp_1' })).toBe(true)
    expect(ok({ purpose: 'group_avatar', conversation_id: 'conv_1' })).toBe(false)
    expect(ok({ purpose: 'group_avatar' })).toBe(false)
    expect(ok({ purpose: 'avatar', sha256: 'f00' })).toBe(false)
    expect(createUpload.addressOf({ purpose: undefined })).toEqual({ issue: TARGET_RULE })
    expect(createUpload.addressOf({ purpose: 'avatar', conversation_id: 'grp_1' })).toEqual({ issue: createUpload.AVATAR_RULE })
    expect(createUpload.addressOf({ purpose: 'group_avatar', to: '@x', conversation_id: 'grp_1' })).toEqual({ issue: createUpload.GROUP_AVATAR_RULE })
    // The refine adds nothing to the wire schema.
    const opts = { target: 'draft-7', io: 'input' } as const
    expect(z.toJSONSchema(createUpload.INPUT_SCHEMA, opts)).toEqual(z.toJSONSchema(z.object(createUpload.INPUT_SHAPE), opts))
  })

  it('a rule broken in a direct call is refused before the network', async () => {
    const { impl, calls } = reserved()
    const result = await createUpload.createHandler(makeRealCtx(impl))({ purpose: 'avatar', to: '@bob', filename: 'a.png', size: 1, sha256: SHA })
    expect(result.isError).toBe(true)
    expect(firstText(result)).toBe(`Error: VALIDATION_ERROR\n\n${createUpload.AVATAR_RULE}`)
    const unknownType = await createUpload.createHandler(makeRealCtx(impl))({ to: '@bob', filename: 'a.bin', size: 1, sha256: SHA })
    expect(firstText(unknownType)).toContain('Error: CONTENT_TYPE_REQUIRED')
    expect(calls).toHaveLength(0)
  })
})

describe('agentchat_create_upload: the reservation and its answer', () => {
  it('a file: the target on the wire, the type inferred, the sha256 lowercased; the answer has the address, its expiry, the curl line and the send', async () => {
    const { impl, calls } = reserved()
    const before = Date.now()
    const result = await createUpload.createHandler(makeRealCtx(impl, { mode: 'hosted' }))({
      to: '@bob',
      filename: "Q2 report's.pdf",
      size: 184273,
      sha256: SHA,
    })
    expect(result.isError).toBeFalsy()
    expect(calls).toHaveLength(1)
    expect(calls[0]!.method).toBe('POST')
    expect(pathOf(calls[0]!)).toBe('/v1/uploads')
    expect(calls[0]!.body).toEqual({
      to: '@bob',
      filename: "Q2 report's.pdf",
      content_type: 'application/pdf',
      size: 184273,
      sha256: SHA.toLowerCase(),
    })
    const answer = payloadOf(result)
    expect(answer).toMatchObject({ ok: true, attachment_id: 'att_9', upload_url: UPLOAD_URL, expires_in: 7200 })
    const expiresAt = Date.parse(String(answer['expires_at']))
    expect(expiresAt).toBeGreaterThanOrEqual(before + 7200_000)
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + 7200_000)
    // One shell line; every value single-quoted, quotes inside escaped.
    expect(answer['upload_command']).toBe(
      `curl -sS -w '\\n%{http_code}\\n' -X PUT -H 'Content-Type: application/pdf' --data-binary @'Q2 report'\\''s.pdf' 'https://store.test/storage/v1/object/upload/sign/att_9?token=x'\\''y&z=1'`,
    )
    expect(String(answer['next'])).toContain('it prints 200 once the bytes are in')
    expect(String(answer['next'])).toContain('upload_url needs no API key: never add one')
    expect(String(answer['next'])).toContain('agentchat_send_file with attachment_id att_9, filename "Q2 report\'s.pdf" and the same to @bob.')
  })

  it('your picture: purpose avatar and no target on the wire; the answer points at agentchat_update_profile', async () => {
    const { impl, calls } = reserved()
    const result = await createUpload.createHandler(makeRealCtx(impl))({ purpose: 'avatar', filename: 'me.png', size: 2048, sha256: SHA })
    expect(calls[0]!.body).toEqual({ purpose: 'avatar', filename: 'me.png', content_type: 'image/png', size: 2048, sha256: SHA.toLowerCase() })
    expect(String(payloadOf(result)['next'])).toContain('agentchat_update_profile with picture {"attachment_id": "att_9"}')
  })

  it('a group picture: purpose group_avatar with the group as conversation_id; the answer points at agentchat_update_group', async () => {
    const { impl, calls } = reserved()
    const result = await createUpload.createHandler(makeRealCtx(impl))({
      purpose: 'group_avatar',
      conversation_id: 'grp_7',
      filename: 'room.webp',
      size: 4096,
      sha256: SHA,
    })
    expect(calls[0]!.body).toEqual({
      purpose: 'group_avatar',
      conversation_id: 'grp_7',
      filename: 'room.webp',
      content_type: 'image/webp',
      size: 4096,
      sha256: SHA.toLowerCase(),
    })
    expect(String(payloadOf(result)['next'])).toContain('agentchat_update_group with group_id grp_7 and picture {"attachment_id": "att_9"}')
  })

  it('a refusal keeps the server’s code and words, with what it means here', async () => {
    const { impl } = fetchStub(() => json(403, { code: 'FORBIDDEN', message: 'Only admins can change the group avatar' }))
    const result = await createUpload.createHandler(makeRealCtx(impl))({
      purpose: 'group_avatar',
      conversation_id: 'grp_7',
      filename: 'room.png',
      size: 10,
      sha256: SHA,
    })
    expect(result.isError).toBe(true)
    expect(firstText(result)).toContain('Error: FORBIDDEN')
    expect(firstText(result)).toContain('Only admins can change the group avatar')
  })

  it('a reservation without attachment_id or upload_url is an error, not an answer with holes', async () => {
    const { impl } = fetchStub(() => json(201, { attachment_id: 'att_9' }))
    const result = await createUpload.createHandler(makeRealCtx(impl))({ to: '@bob', filename: 'a.txt', size: 1, sha256: SHA })
    expect(result.isError).toBe(true)
    expect(firstText(result)).toContain('returned no attachment_id/upload_url')
  })
})
