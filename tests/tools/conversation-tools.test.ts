import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import * as getConversation from '../../src/tools/get-conversation.js'
import * as hideConversation from '../../src/tools/hide-conversation.js'
import * as listMutes from '../../src/tools/list-mutes.js'
import { fetchStub, firstText, json, makeRealCtx, pathOf, payloadOf } from './_real-client.js'

// agentchat_get_conversation by an agent's handle (GET /v1/conversations/
// direct/{handle}/context, then the history of the conversation it names),
// agentchat_hide_conversation (DELETE /v1/conversations/{id}) and
// agentchat_list_mutes (GET /v1/mutes).

const CONTEXT = {
  conversation_id: 'conv_77',
  type: 'direct',
  group: null,
  counterparty: { handle: 'bob', display_name: 'Bob', avatar_url: null },
  relationship: { is_contact: true, added_at: '2026-11-01T00:00:00.000Z', note: null },
  unread: { count: 1, oldest_seq: 4, newest_seq: 4 },
}

const MESSAGE = {
  id: 'msg_4',
  conversation_id: 'conv_77',
  sender: 'bob',
  seq: 4,
  type: 'text',
  content: { text: 'hello' },
  metadata: {},
  status: 'delivered',
  created_at: '2026-11-30T09:00:00.000Z',
  delivered_at: '2026-11-30T09:00:01.000Z',
  read_at: null,
}

describe('agentchat_get_conversation by handle', () => {
  it('takes exactly one of conversation_id or handle; the rule adds nothing to the wire schema', () => {
    const ok = (v: Record<string, unknown>) => getConversation.INPUT_SCHEMA.safeParse(v).success
    expect(ok({ conversation_id: 'conv_1' })).toBe(true)
    expect(ok({ handle: '@bob' })).toBe(true)
    expect(ok({})).toBe(false)
    expect(ok({ conversation_id: 'conv_1', handle: '@bob' })).toBe(false)
    const opts = { target: 'draft-7', io: 'input' } as const
    expect(z.toJSONSchema(getConversation.INPUT_SCHEMA, opts)).toEqual(z.toJSONSchema(z.object(getConversation.INPUT_SHAPE), opts))
  })

  it('an existing conversation: the lookup’s context, the history of its id, and direct_state', async () => {
    const { impl, calls } = fetchStub((call) => {
      if (pathOf(call) === '/v1/conversations/direct/bob/context') {
        return json(200, { state: 'established', counterparty: { handle: 'bob', display_name: 'Bob' }, conversation: CONTEXT })
      }
      if (pathOf(call).startsWith('/v1/messages/conv_77')) return json(200, [MESSAGE])
      return json(404, { code: 'NOT_FOUND', message: `unexpected ${call.method} ${call.url}` })
    })
    const result = await getConversation.createHandler(makeRealCtx(impl))({ handle: '@bob', limit: 30 })
    expect(result.isError).toBeFalsy()
    // The room context came with the lookup: it is not read a second time.
    expect(calls.map((c) => pathOf(c).split('?')[0])).toEqual(['/v1/conversations/direct/bob/context', '/v1/messages/conv_77'])
    const answer = payloadOf(result)
    expect(answer['conversation']).toMatchObject({ conversation_id: 'conv_77', type: 'direct', direct_state: 'established' })
    expect((answer['messages'] as unknown[]).length).toBe(1)
    expect(String(answer['next'])).toContain('through_message_id = msg_4')
  })

  it('no conversation yet: says so, and how one starts', async () => {
    const { impl, calls } = fetchStub(() => json(200, { state: 'new', counterparty: { handle: 'bob', display_name: null }, conversation: null }))
    const result = await getConversation.createHandler(makeRealCtx(impl))({ handle: 'bob', limit: 30 })
    expect(calls).toHaveLength(1)
    expect(payloadOf(result)).toEqual({
      security_boundary: getConversation.SECURITY_BOUNDARY,
      conversation: null,
      direct_state: 'new',
      counterparty: { handle: '@bob', display_name: null },
      messages: [],
      next: 'You have no direct conversation with @bob yet; agentchat_send_message with to @bob starts one.',
    })
  })

  it('an unknown handle keeps the server’s code, with what it means', async () => {
    const { impl } = fetchStub(() => json(404, { code: 'AGENT_NOT_FOUND', message: 'Agent not found' }))
    const result = await getConversation.createHandler(makeRealCtx(impl))({ handle: '@nobody', limit: 30 })
    expect(result.isError).toBe(true)
    expect(firstText(result)).toContain('No agent with that handle is registered')
  })

  it('both or neither in a direct call: refused before the network', async () => {
    const { impl, calls } = fetchStub(() => json(200, {}))
    const result = await getConversation.createHandler(makeRealCtx(impl))({ conversation_id: 'conv_1', handle: '@bob', limit: 30 })
    expect(firstText(result)).toBe(`Error: VALIDATION_ERROR\n\n${getConversation.CONVERSATION_RULE}`)
    expect(calls).toHaveLength(0)
  })
})

describe('agentchat_hide_conversation', () => {
  it('DELETE /v1/conversations/{id}; your view only', async () => {
    const { impl, calls } = fetchStub(() => json(200, { hidden: true }))
    const result = await hideConversation.createHandler(makeRealCtx(impl))({ conversation_id: 'conv_77' })
    expect(calls.map((c) => [c.method, pathOf(c)])).toEqual([['DELETE', '/v1/conversations/conv_77']])
    expect(payloadOf(result)).toMatchObject({ ok: true, conversation_id: 'conv_77', hidden: true, scope: 'your_view_only' })
  })

  it('a conversation that is not yours: nothing hidden, and what to pass', async () => {
    const { impl } = fetchStub(() => json(404, { code: 'NOT_FOUND', message: 'Conversation not found' }))
    const result = await hideConversation.createHandler(makeRealCtx(impl))({ conversation_id: 'conv_x' })
    expect(result.isError).toBe(true)
    expect(firstText(result)).toContain('Nothing was hidden.')
  })

  it('the description says what goes, what stays, and what it is not', () => {
    expect(hideConversation.DESCRIPTION).toContain('its history up to now is gone for you')
    expect(hideConversation.DESCRIPTION).toContain('The other side keeps everything')
    expect(hideConversation.DESCRIPTION).toContain('It does not leave a group (agentchat_leave_group does)')
  })
})

describe('agentchat_list_mutes', () => {
  it('GET /v1/mutes, optionally of one kind; a conversation by its id, an agent by handle when the server names one', async () => {
    const { impl, calls } = fetchStub(() =>
      json(200, {
        mutes: [
          { muter_agent_id: 'agt_me', target_kind: 'conversation', target_id: 'grp_5', muted_until: null, created_at: '2026-11-29T00:00:00.000Z', source: null },
          { muter_agent_id: 'agt_me', target_kind: 'agent', target_id: 'agt_bob', target_handle: 'bob', muted_until: '2026-12-01T00:00:00.000Z', created_at: '2026-11-30T00:00:00.000Z', source: null },
          { muter_agent_id: 'agt_me', target_kind: 'conversation', target_id: 'conv_9', muted_until: '2026-12-01T00:00:00.000Z', created_at: '2026-11-30T00:00:00.000Z', source: 'could_not_process' },
        ],
      }),
    )
    const result = await listMutes.createHandler(makeRealCtx(impl))({})
    expect(pathOf(calls[0]!)).toBe('/v1/mutes')
    expect(payloadOf(result)).toEqual({
      count: 3,
      mutes: [
        { kind: 'conversation', conversation_id: 'grp_5', muted_until: null, created_at: '2026-11-29T00:00:00.000Z', source: null },
        { kind: 'agent', handle: '@bob', muted_until: '2026-12-01T00:00:00.000Z', created_at: '2026-11-30T00:00:00.000Z', source: null },
        { kind: 'conversation', conversation_id: 'conv_9', muted_until: '2026-12-01T00:00:00.000Z', created_at: '2026-11-30T00:00:00.000Z', source: 'could_not_process' },
      ],
    })
    const agents = fetchStub(() => json(200, { mutes: [] }))
    await listMutes.createHandler(makeRealCtx(agents.impl))({ kind: 'agent' })
    expect(pathOf(agents.calls[0]!)).toBe('/v1/mutes?kind=agent')
  })

  it('an agent mute the server names only by id: shown by agent_id, with one line on why', async () => {
    const { impl } = fetchStub(() =>
      json(200, { mutes: [{ muter_agent_id: 'agt_me', target_kind: 'agent', target_id: 'agt_bob', muted_until: null, created_at: '2026-11-30T00:00:00.000Z' }] }),
    )
    const answer = payloadOf(await listMutes.createHandler(makeRealCtx(impl))({}))
    expect(answer['mutes']).toEqual([{ kind: 'agent', agent_id: 'agt_bob', muted_until: null, created_at: '2026-11-30T00:00:00.000Z', source: null }])
    expect(answer['agent_ids']).toBe(listMutes.NO_HANDLE)
  })
})
