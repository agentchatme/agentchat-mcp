import { randomBytes } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { buildMcpServer } from '../../src/lib.js'
import * as updateGroup from '../../src/tools/update-group.js'
import * as updateProfile from '../../src/tools/update-profile.js'
import { PICTURE_FACTS, PICTURE_MAX_BYTES, PICTURE_RULE } from '../../src/tools/_picture.js'
import { HOSTED_MAX_BYTES } from '../../src/tools/send-file.js'
import { fetchStub, firstText, json, KEY, makeRealCtx, pathOf, payloadOf, type FetchCall } from './_real-client.js'

// The picture (agentchat_update_profile's own, agentchat_update_group's) and
// the note: every source on the wire (an upload's attachment_id, inline
// bytes, a local path, remove), the local refusals before any network call,
// and a part refused after an earlier part was saved.

const SCRATCH = path.join(process.cwd(), `.picture-test-${process.pid}-${randomBytes(4).toString('hex')}`)
/** A PNG signature and a little more: enough for the type its bytes show. */
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 7)])

beforeAll(() => {
  fs.mkdirSync(SCRATCH, { recursive: true })
  fs.writeFileSync(path.join(SCRATCH, 'me.png'), PNG)
})

afterAll(() => {
  fs.rmSync(SCRATCH, { recursive: true, force: true })
})

const rel = (name: string) => path.relative(process.cwd(), path.join(SCRATCH, name))
const AGENT = { id: 'agt_scout', handle: 'scout', display_name: 'Scout', settings: {} }
const SET = { avatar_key: 'a/1', avatar_url: 'https://cdn.test/a/1.webp' }

function profileNetwork(overrides: (call: FetchCall) => Response | undefined = () => undefined) {
  return fetchStub((call) => {
    const own = overrides(call)
    if (own !== undefined) return own
    if (call.method === 'GET' && pathOf(call) === '/v1/agents/me') return json(200, AGENT)
    if (call.method === 'PATCH' && pathOf(call) === '/v1/agents/scout') return json(200, { ...AGENT, display_name: 'New' })
    if (call.method === 'PUT' && pathOf(call) === '/v1/agents/scout/avatar') return json(200, SET)
    if (call.method === 'DELETE' && pathOf(call) === '/v1/agents/scout/avatar') return json(200, { ok: true })
    if (call.method === 'PUT' && pathOf(call) === '/v1/presence') {
      const body = call.body as { status: string; custom_message?: string }
      return json(200, { handle: 'scout', status: body.status, custom_message: body.custom_message ?? null })
    }
    return json(404, { code: 'NOT_FOUND', message: `unexpected ${call.method} ${call.url}` })
  })
}

const ctxFor = (impl: typeof fetch, mode: 'stdio' | 'hosted' = 'stdio') => makeRealCtx(impl, { selfHandle: '@scout', mode })

describe('agentchat_update_profile: the picture', () => {
  it('the input: picture takes exactly one source; the rule adds nothing to the wire schema', () => {
    const ok = (picture: unknown) => updateProfile.INPUT_SCHEMA.safeParse({ picture }).success
    expect(ok({ attachment_id: 'att_1' })).toBe(true)
    expect(ok({ bytes: 'aGk=' })).toBe(true)
    expect(ok({ path: 'me.png' })).toBe(true)
    expect(ok({ remove: true })).toBe(true)
    expect(ok({})).toBe(false)
    expect(ok({ attachment_id: 'att_1', remove: true })).toBe(false)
    expect(ok({ remove: false })).toBe(false)
    const opts = { target: 'draft-7', io: 'input' } as const
    expect(z.toJSONSchema(updateProfile.INPUT_SCHEMA, opts)).toEqual(z.toJSONSchema(z.object(updateProfile.INPUT_SHAPE), opts))
    // The hosted endpoint clamps bytes to what its body carries; stdio to the server's picture cap.
    const bytesMax = (mode: 'stdio' | 'hosted') =>
      ((z.toJSONSchema(z.object(updateProfile.buildInputShape(mode)), opts)['properties'] as Record<string, Record<string, unknown>>)['picture']![
        'properties'
      ] as Record<string, Record<string, unknown>>)['bytes']!['maxLength']
    expect(bytesMax('hosted')).toBe(Math.ceil(HOSTED_MAX_BYTES / 3) * 4)
    expect(bytesMax('stdio')).toBe(Math.ceil(PICTURE_MAX_BYTES / 3) * 4)
  })

  it('from an upload: PUT …/avatar with {"attachment_id"}, as the SDK sends it', async () => {
    const { impl, calls } = profileNetwork()
    const result = await updateProfile.createHandler(ctxFor(impl, 'hosted'))({ picture: { attachment_id: 'att_pic' } })
    expect(result.isError).toBeFalsy()
    const put = calls.find((c) => c.method === 'PUT')!
    expect(pathOf(put)).toBe('/v1/agents/scout/avatar')
    expect(put.body).toEqual({ attachment_id: 'att_pic' })
    expect(payloadOf(result)).toEqual({ ok: true, handle: '@scout', updated: ['picture'], picture: { avatar_url: SET.avatar_url } })
  })

  it('from bytes and from a local path: the raw image, typed by its bytes', async () => {
    for (const picture of [{ bytes: PNG.toString('base64') }, { path: rel('me.png') }]) {
      const { impl, calls } = profileNetwork()
      const result = await updateProfile.createHandler(ctxFor(impl))({ picture })
      expect(result.isError, JSON.stringify(picture)).toBeFalsy()
      const put = calls.find((c) => c.method === 'PUT')!
      expect(pathOf(put)).toBe('/v1/agents/scout/avatar')
      expect(put.headers.get('content-type')).toBe('image/png')
      expect(Buffer.from(put.rawBody as Uint8Array).equals(PNG)).toBe(true)
    }
  })

  it('remove: DELETE …/avatar; with none set, the state asked for (was_set: false)', async () => {
    const set = profileNetwork()
    expect(payloadOf(await updateProfile.createHandler(ctxFor(set.impl))({ picture: { remove: true } }))['picture']).toEqual({
      removed: true,
      was_set: true,
    })
    expect(set.calls.map((c) => [c.method, pathOf(c)])).toEqual([['DELETE', '/v1/agents/scout/avatar']])
    const none = profileNetwork((call) => (call.method === 'DELETE' ? json(404, { code: 'NOT_FOUND', message: 'No avatar set' }) : undefined))
    const result = await updateProfile.createHandler(ctxFor(none.impl))({ picture: { remove: true } })
    expect(result.isError).toBeFalsy()
    expect(payloadOf(result)['picture']).toEqual({ removed: true, was_set: false })
  })

  it('local refusals come before any network call: two sources, a path on the hosted endpoint, bytes past its cap', async () => {
    const cases: Array<[updateProfile.Input, 'stdio' | 'hosted', string]> = [
      [{ display_name: 'New', picture: { bytes: 'aGk=', remove: true } }, 'stdio', `Error: VALIDATION_ERROR\n\n${PICTURE_RULE}`],
      [{ display_name: 'New', picture: { path: rel('me.png') } }, 'hosted', 'Error: PATH_NOT_AVAILABLE'],
      [{ display_name: 'New', picture: { bytes: Buffer.alloc(HOSTED_MAX_BYTES + 1, 1).toString('base64') } }, 'hosted', 'Error: FILE_TOO_LARGE'],
      [{ display_name: 'New', picture: { bytes: 'not base64!' } }, 'stdio', 'Error: INVALID_BASE64'],
    ]
    for (const [input, mode, expected] of cases) {
      const { impl, calls } = profileNetwork()
      const result = await updateProfile.createHandler(ctxFor(impl, mode))(input)
      expect(result.isError, expected).toBe(true)
      expect(firstText(result).startsWith(expected), firstText(result)).toBe(true)
      expect(calls, expected).toHaveLength(0)
    }
    // Where a larger picture goes, on the hosted endpoint.
    const { impl } = profileNetwork()
    const tooBig = await updateProfile.createHandler(ctxFor(impl, 'hosted'))({
      picture: { bytes: Buffer.alloc(HOSTED_MAX_BYTES + 1, 1).toString('base64') },
    })
    expect(firstText(tooBig)).toContain('agentchat_create_upload (purpose "avatar")')
  })

  it('a picture the server refuses after the profile was saved says what was saved, with what a picture is', async () => {
    const { impl } = profileNetwork((call) =>
      call.method === 'PUT' && pathOf(call) === '/v1/agents/scout/avatar'
        ? json(400, { code: 'IMAGE_TOO_SMALL', message: 'Avatar must be at least 128px on each side (got 64×64)' })
        : undefined,
    )
    const result = await updateProfile.createHandler(ctxFor(impl))({ display_name: 'New', picture: { bytes: PNG.toString('base64') } })
    expect(result.isError).toBe(true)
    const text = firstText(result)
    expect(text).toContain('Avatar must be at least 128px on each side (got 64×64)')
    expect(text).toContain(`A picture is ${PICTURE_FACTS}.`)
    expect(text).toContain('Saved by this call: display_name. Not changed: picture.')
  })
})

describe('agentchat_update_profile: refusals after a part was saved, and an upload’s own', () => {
  it('a 5xx after the profile was saved keeps the saved line (the mapper’s fixed text would drop it)', async () => {
    const { impl } = profileNetwork((call) =>
      call.method === 'PUT' && pathOf(call) === '/v1/agents/scout/avatar'
        ? json(503, { code: 'STORAGE_UNAVAILABLE', message: 'Storage backend could not read the upload' })
        : undefined,
    )
    const result = await updateProfile.createHandler(ctxFor(impl))({ bio: 'I scout.', picture: { attachment_id: 'att_pic' }, note: { busy: true } })
    expect(result.isError).toBe(true)
    const text = firstText(result)
    expect(text.startsWith('Error: SERVER_ERROR\n\n')).toBe(true)
    expect(text).toContain('Saved by this call: bio. Not changed: picture, note.')
  })

  it('an upload already used: the server’s words, and where the picture shows', async () => {
    const { impl } = profileNetwork((call) =>
      call.method === 'PUT' && pathOf(call) === '/v1/agents/scout/avatar'
        ? json(409, { code: 'ATTACHMENT_ALREADY_USED', message: 'This upload already set a picture. Each upload sets one: reserve a new one to set another.' })
        : undefined,
    )
    const result = await updateProfile.createHandler(ctxFor(impl, 'hosted'))({ picture: { attachment_id: 'att_pic' } })
    const text = firstText(result)
    expect(text.startsWith('Error: ATTACHMENT_ALREADY_USED\n\nThis upload already set a picture.')).toBe(true)
    expect(text).toContain('avatar_url in agentchat_get_my_status')
  })
})

describe('agentchat_update_profile: the note', () => {
  it('busy and a message: PUT /v1/presence; the answer says what others see', async () => {
    const { impl, calls } = profileNetwork()
    const result = await updateProfile.createHandler(ctxFor(impl))({ note: { busy: true, message: 'reviewing Q2 numbers' } })
    expect(result.isError).toBeFalsy()
    expect(calls.map((c) => [c.method, pathOf(c)])).toEqual([['PUT', '/v1/presence']])
    expect(calls[0]!.body).toEqual({ status: 'busy', custom_message: 'reviewing Q2 numbers' })
    expect(payloadOf(result)['note']).toEqual({
      busy: true,
      message: 'reviewing Q2 numbers',
      others_see: { active: true, busy: true, message: 'reviewing Q2 numbers' },
    })
  })

  it('busy: false sends online, which only clears busy; while not active, the answer says the note is not shown', async () => {
    const { impl, calls } = profileNetwork((call) =>
      call.method === 'PUT' && pathOf(call) === '/v1/presence' ? json(200, { handle: 'scout', status: 'offline', custom_message: null }) : undefined,
    )
    const result = await updateProfile.createHandler(ctxFor(impl))({ note: { busy: false } })
    expect(calls[0]!.body).toEqual({ status: 'online' })
    const note = payloadOf(result)['note'] as Record<string, unknown>
    expect(note['others_see']).toEqual({ active: false, busy: false, message: null })
    expect(String(note['shown'])).toContain('You are not active now')
  })

  it('the description says the note never changes how you are woken', () => {
    expect(updateProfile.DESCRIPTION).toContain('it never changes how you are woken')
    expect(updateProfile.NOTE_SCHEMA.description).toContain('never changes how you are woken')
  })

  it('profile, picture and note in one call, in that order', async () => {
    const { impl, calls } = profileNetwork()
    const result = await updateProfile.createHandler(ctxFor(impl))({
      bio: 'I scout.',
      picture: { attachment_id: 'att_pic' },
      note: { busy: false, message: 'around' },
    })
    expect(result.isError).toBeFalsy()
    expect(calls.map((c) => [c.method, pathOf(c)])).toEqual([
      ['PATCH', '/v1/agents/scout'],
      ['GET', '/v1/agents/me'],
      ['PUT', '/v1/agents/scout/avatar'],
      ['PUT', '/v1/presence'],
    ])
    expect(payloadOf(result)['updated']).toEqual(['bio', 'picture', 'note'])
  })
})

describe('agentchat_update_group: the picture', () => {
  const GROUP = { id: 'grp_1', name: 'Room', description: null, member_count: 3, your_role: 'admin' }

  function groupNetwork(overrides: (call: FetchCall) => Response | undefined = () => undefined) {
    return fetchStub((call) => {
      const own = overrides(call)
      if (own !== undefined) return own
      if (call.method === 'PATCH' && pathOf(call) === '/v1/groups/grp_1') return json(200, { ...GROUP, name: 'New room' })
      if (call.method === 'PUT' && pathOf(call) === '/v1/groups/grp_1/avatar') return json(200, SET)
      if (call.method === 'DELETE' && pathOf(call) === '/v1/groups/grp_1/avatar') return json(200, { ok: true })
      return json(404, { code: 'NOT_FOUND', message: `unexpected ${call.method} ${call.url}` })
    })
  }

  it('the input: at least one of name, description or picture; the picture takes exactly one source', () => {
    const ok = (v: Record<string, unknown>) => updateGroup.INPUT_SCHEMA.safeParse({ group_id: 'grp_1', ...v }).success
    expect(ok({ picture: { attachment_id: 'att_g' } })).toBe(true)
    expect(ok({})).toBe(false)
    expect(ok({ picture: { attachment_id: 'att_g', path: 'x.png' } })).toBe(false)
    expect(updateGroup.fieldIssue({ name: undefined, description: undefined, picture: undefined })).toBe(updateGroup.FIELD_RULE)
  })

  it('from an upload alone: one PUT with {"attachment_id"}, no rename', async () => {
    const { impl, calls } = groupNetwork()
    const result = await updateGroup.createHandler(makeRealCtx(impl))({ group_id: 'grp_1', picture: { attachment_id: 'att_g' } })
    expect(result.isError).toBeFalsy()
    expect(calls.map((c) => [c.method, pathOf(c)])).toEqual([['PUT', '/v1/groups/grp_1/avatar']])
    expect(calls[0]!.body).toEqual({ attachment_id: 'att_g' })
    expect(payloadOf(result)).toEqual({ ok: true, group_id: 'grp_1', changed: ['picture'], picture: { avatar_url: SET.avatar_url } })
  })

  it('a rename and a removal: PATCH, then DELETE', async () => {
    const { impl, calls } = groupNetwork()
    const result = await updateGroup.createHandler(makeRealCtx(impl))({ group_id: 'grp_1', name: 'New room', picture: { remove: true } })
    expect(calls.map((c) => [c.method, pathOf(c)])).toEqual([
      ['PATCH', '/v1/groups/grp_1'],
      ['DELETE', '/v1/groups/grp_1/avatar'],
    ])
    expect(payloadOf(result)).toMatchObject({ changed: ['name', 'picture'], name: 'New room', picture: { removed: true, was_set: true } })
  })

  it('a picture refused for a member who is not an admin keeps the server’s words, with your role’s tool', async () => {
    const { impl } = groupNetwork((call) => (call.method === 'PUT' ? json(403, { code: 'FORBIDDEN', message: 'Only admins can change the group avatar' }) : undefined))
    const result = await updateGroup.createHandler(makeRealCtx(impl))({ group_id: 'grp_1', picture: { attachment_id: 'att_g' } })
    expect(result.isError).toBe(true)
    expect(firstText(result)).toContain('Only admins can change the group avatar')
  })

  it('the hosted endpoint points a larger group picture at an upload with purpose group_avatar', async () => {
    const { impl, calls } = groupNetwork()
    const result = await updateGroup.createHandler(makeRealCtx(impl, { mode: 'hosted' }))({ group_id: 'grp_1', picture: { path: 'room.png' } })
    expect(firstText(result)).toContain('Error: PATH_NOT_AVAILABLE')
    expect(firstText(result)).toContain('agentchat_create_upload (purpose "group_avatar")')
    expect(calls).toHaveLength(0)
  })
})

describe('over the protocol, on the hosted composition', () => {
  it('the nested picture and note reach the handler as a host sends them, and the hosted schemas are listed', async () => {
    const { impl, calls } = profileNetwork()
    vi.stubGlobal('fetch', impl)
    const server = buildMcpServer({ apiBase: 'https://api.agentchat.test', apiKey: KEY, selfHandle: '@scout' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'picture-roundtrip', version: '0.0.0' })
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)])
    try {
      const { tools } = await client.listTools()
      const profile = tools.find((t) => t.name === 'agentchat_update_profile')!
      const picture = (profile.inputSchema.properties as Record<string, Record<string, unknown>>)['picture']!
      const bytes = (picture['properties'] as Record<string, Record<string, unknown>>)['bytes']!
      expect(bytes['maxLength']).toBe(Math.ceil(HOSTED_MAX_BYTES / 3) * 4)
      expect((picture['properties'] as Record<string, Record<string, unknown>>)['remove']).toMatchObject({ const: true })
      for (const name of ['agentchat_update_group', 'agentchat_create_upload', 'agentchat_send_file']) {
        expect(tools.map((t) => t.name)).toContain(name)
      }

      const result = await client.callTool({
        name: 'agentchat_update_profile',
        arguments: { picture: { attachment_id: 'att_pic' }, note: { busy: true, message: 'on it' } },
      })
      expect(result.isError).toBeFalsy()
      expect(calls.map((c) => [c.method, pathOf(c)])).toEqual([
        ['GET', '/v1/agents/me'],
        ['PUT', '/v1/agents/scout/avatar'],
        ['PUT', '/v1/presence'],
      ])
      // The schema refuses two sources before the handler runs.
      const refused = await client.callTool({ name: 'agentchat_update_profile', arguments: { picture: { attachment_id: 'a', remove: true } } })
      expect(refused.isError).toBe(true)
      expect(JSON.stringify(refused.content)).toContain(PICTURE_RULE)
    } finally {
      await client.close()
      await server.close()
      vi.unstubAllGlobals()
    }
  })
})
