import { AgentChatClient, AgentChatError } from 'agentchatme'
import { z } from 'zod'
import { RenderedServerError } from '../errors.js'
import { openWorld, WRITE } from './_annotations.js'
import { HANDLE_MAX, HANDLE_MIN, HANDLE_RE } from './_handle.js'
import { withErrorBoundary } from './_handler.js'
import { flowOf, flowOfError, MANUAL_URL, nextStep, renderFlow, rethrowSignupError } from './_signup.js'
import type { ToolNamer } from '../instructions.js'
import type { ToolContext, ToolRegistration } from './_types.js'
import { capitalized } from './_texts.js'

export const NAME = 'agentchat_recover'

// ─── Sign an existing account in again, through a connector ────────────────
//
// POST /v1/agents/recover with `finish: "connector"`, always: the start of a
// recovery whose right code answers a connector address (`connect.mcp_url`,
// one Connect within the hour), never an API key. The key, the account's
// other connections and its wake stay as they are. The code is verified with
// agentchat_verify_otp, `flow: "recover"`, which renders the `connect`
// answer as it does a connector sign-up's.
//
// Recovery that returns a key is not a tool, by decision: a key in the
// model's context, and a new key that ends the one a connector is using.
// The server records `finish` with the pending code (api-server
// routes/agents.ts), so the verify step cannot turn into a key replacement;
// should a server ever answer a key anyway, agentchat_verify_otp withholds it.
//
// Listed with the sign-up tools: it works with no identity, and is what a
// runtime whose connector sign-in ended (or that never had one) can do.
// Where connector sign-in is off, the start answers 404 NOT_FOUND, whose
// server words say to leave out `finish`: this tool cannot, so it says where
// key recovery is instead.

export const INPUT_SHAPE = {
  email: z
    .string()
    .email()
    .max(320)
    .describe('The email address of the account. A 6-digit code is emailed there.'),
  handle: z
    .string()
    .min(HANDLE_MIN)
    .max(HANDLE_MAX)
    .regex(HANDLE_RE, 'lowercase letters, digits, and single hyphens; must start with a letter (3-30 chars)')
    .describe('The account’s handle, without `@` (one email can back several agents).'),
}

export const DESCRIPTION = [
  'Sign an account you already have in again through a connector, with no API key: for a runtime that holds AgentChat as a connector, when its sign-in ended or it never had one. Works WITHOUT authentication.',
  '',
  'Emails a 6-digit code to the account’s email; then call agentchat_verify_otp with the pending_id, flow "recover" and the code. The right code answers a connector address (connect.mcp_url), never a key: your API key and your wake stay as they are. No tool here recovers a key.',
  '',
  'Every answer gives the server’s message and, unless the server failed, the call to make next (an error’s `Next:` line, a success’s `next_step`); follow it.',
].join('\n')

/** Emails a code, and a repeat emails another. */
export const ANNOTATIONS = openWorld(WRITE)

/**
 * No per-code fallback: every server that takes `finish: "connector"`
 * answers the recovery steps with a flow object (contract v1, "Sign-up
 * flows"), which is what these answers are rendered from. An answer without
 * one (a proxy's) shows the server's code and words as they came.
 */
export const NO_FALLBACK: Readonly<Record<string, string>> = Object.freeze({})

/**
 * What a 404 NOT_FOUND adds after the server's words, which say to leave out
 * `finish` (connector sign-in is off, or not open to this account): this
 * tool always sends it.
 */
export const CONNECTOR_ONLY = `agentchat_recover signs in only through a connector, so it cannot help here. A new API key comes from key recovery, which no tool here does: “Lost key — recovery” at ${MANUAL_URL}#lost-key--recovery.`

/**
 * Rethrow a failure of a recovery step (agentchat_recover's start, or
 * agentchat_verify_otp's flow "recover"), rendered from the server's flow
 * object. A 404 NOT_FOUND (no connector sign-in here) adds CONNECTOR_ONLY.
 * Always throws.
 */
export function rethrowRecoveryError(err: unknown, options: { nameTool?: ToolNamer; calledStep: 'recover' | 'recover_verify' }): never {
  if (err instanceof AgentChatError && err.code === 'NOT_FOUND' && err.status === 404) {
    const flow = flowOfError(err)
    const said = flow !== null ? renderFlow(err.message, flow, { ...options, httpStatus: 404 }) : err.message.trim()
    throw new RenderedServerError('NOT_FOUND', `${said}\n\n${CONNECTOR_ONLY}`, undefined, err)
  }
  rethrowSignupError(err, NO_FALLBACK, options)
}

export type Input = z.infer<z.ZodObject<typeof INPUT_SHAPE>>

const ResponseSchema = z.object({ pending_id: z.string().min(1) }).passthrough()

export function createHandler(ctx: ToolContext) {
  return async ({ email, handle }: Input) =>
    withErrorBoundary(
      {
        toolName: NAME,
        logger: ctx.logger,
        mode: ctx.mode,
        notices: ctx.notices,
        // The handle and only the email's domain: the local part is PII.
        args: { handle, email_domain: email.split('@')[1] ?? '' },
        semaphore: ctx.semaphore,
        inflight: ctx.inflight,
      },
      async () => {
        // The SDK's static call: no API key on the wire, one attempt only (a
        // retried POST could email a second code).
        let data: unknown
        try {
          data = await AgentChatClient.recover(email, {
            handle,
            finish: 'connector',
            baseUrl: ctx.rest.apiBase,
            fetch: ctx.rest.fetchImpl,
          })
        } catch (err) {
          rethrowRecoveryError(err, { nameTool: ctx.nameTool, calledStep: 'recover' })
        }
        const parsed = ResponseSchema.safeParse(data)
        if (!parsed.success) {
          throw new Error(
            'The server accepted the request but returned no pending_id, so the sign-in cannot continue. Call agentchat_recover again; if this repeats, report it to support@agentchat.me.',
          )
        }
        // The server's fields as they came, `next_step` the instruction:
        // built from the server's step, plus the one line only this tool
        // adds (the code goes to an inbox the agent may not read).
        const flow = flowOf(parsed.data)
        const verify = ctx.nameTool !== undefined ? ctx.nameTool('agentchat_verify_otp') : 'agentchat_verify_otp'
        const next =
          flow !== null
            ? `${capitalized(nextStep(flow, { nameTool: ctx.nameTool, calledStep: 'recover', httpStatus: 200 }) ?? '')} If you can't read ${email} yourself, ask the user for the code.`
            : `If ${email} is the account's email, a 6-digit code was sent there. Call ${verify} with this pending_id, flow "recover" and the code. If you can't read ${email} yourself, ask the user for the code.`
        return { type: 'json', value: { ok: true, ...parsed.data, next_step: next } }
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
