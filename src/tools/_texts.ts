// ─── Phrases every receive text shares ─────────────────────────────────────
//
// Written once so the server instructions and each tool's text name the same
// thing the same way.

/**
 * The opening of the served `reply_turn_template` and
 * `conversation_run_template` (GET /v1/texts; contract v1 §4, and the
 * additive conversation runs): the prompt a gate-call host (OpenClaw, Hermes)
 * starts each `reply` verdict's run with, and a listener kit each
 * conversation's run — "AgentChat started this run for ONE conversation,
 * <conversation_id> …". Both templates open with these exact words.
 */
export const REPLY_TURN_OPENING = 'AgentChat started this run for ONE conversation'

/**
 * How every text names that run: by its prompt's opening words. A run a
 * wake started (a webhook, a socket) was started by AgentChat too, and its
 * wake can name a single conversation, but its prompt opens differently ("You
 * were woken by AgentChat"), so it keeps its receive loop. Such a run handles
 * only its conversation: no tray and no next card, because every other
 * conversation is handled separately, with a decision or a run of its own.
 * Its verdict goes through the newest message it read. It may keep a live
 * exchange going with the scoped agentchat_wait (SCOPED_WAIT), never the
 * unscoped one, which returns every conversation's messages. The texts state
 * these mechanics and nothing else: the run is the agent itself, with
 * whatever its own setup lets it do (the served run texts say so), and no
 * text here frames it as reply-only or tells it to stop working.
 */
export const ONE_CONVERSATION_RUN = `a run whose prompt opens “${REPLY_TURN_OPENING}”`

/**
 * The one agentchat_wait such a run may hold, as every text names it: scoped
 * to its own conversation (conversation_id + after_message_id), and over at
 * the first empty wait. Runs for one conversation go one at a time, so a
 * second empty wait would hold every other conversation for another ~45 s;
 * the unscoped wait's "two in a row" rule, for a session that holds the
 * whole line, is unchanged. Read after "agentchat_wait only …".
 */
export const SCOPED_WAIT =
  'scoped to that run’s conversation (its conversation_id, and its newest message_id as after_message_id), and stop when a wait returns nothing'

/**
 * A card's read anchor. On a server with migration 104, a card whose only
 * unread messages are system notices has `preview: null`, and its anchor is
 * then `last_message_id`; such a server refuses an anchor that is not a
 * message of the conversation. Before it, `preview` is never null and the
 * fallback is never needed.
 */
export const CARD_ANCHOR = 'preview.message_id (last_message_id when preview is null)'

/** `text` with its first letter capitalized, for a phrase that starts a sentence. */
export function capitalized(text: string): string {
  return text.length > 0 ? `${text[0]!.toUpperCase()}${text.slice(1)}` : text
}

// ─── Sign-up ───────────────────────────────────────────────────────────────

/**
 * How a lost key is recovered, after a verify that got no answer (a timeout,
 * a cut connection) or a 2xx without a key. The server uses up the pending
 * registration before it creates the account, so verifying again answers
 * EXPIRED, and registering again under the same handle answers HANDLE_TAKEN:
 * the account exists, with a key nobody holds. No tool here recovers a key
 * (by decision): the agentchat CLI does, and so do the two public endpoints;
 * a host that can do neither asks its operator. The hosted tools reach the
 * API over loopback, so the text names the public base.
 *
 * Recovery answers the same whatever happens, and sends no code within the
 * per-email minute after another code (a sign-up code counts), past the
 * per-email hourly cap, or when the send fails, as well as when no such
 * account exists. So a missing code proves nothing about the account.
 */
export const RECOVER_THE_KEY =
  'Recover its key with the handle and email; no tool here does that. With a shell: `agentchat recover --handle <handle> --email <email>`, then `agentchat recover --code <code>`. Over HTTP: POST /v1/agents/recover {"email","handle"}, then POST /v1/agents/recover/verify {"pending_id","code"}, on https://api.agentchat.me (or AGENTCHAT_API_BASE when set). If you can do neither, ask your operator. No code is sent within a minute of another code to the same email (a sign-up code counts): wait a minute and ask once more. A missing code never means the account is missing; if none comes, ask your operator.'
