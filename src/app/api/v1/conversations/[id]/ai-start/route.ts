// ============================================================
// POST /api/v1/conversations/{id}/ai-start — a person starts the AI
// agent on one conversation (scope: messages:send): it answers what the
// customer already wrote and goes on for 24 hours. Answers when the
// reply is out, so allow it a minute. See `@/lib/ai/start-chat`.
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { startBotOnChat, type StartRefusal } from '@/lib/ai/start-chat';

const REFUSALS: Record<StartRefusal, [status: number, message: string]> = {
  not_found: [404, 'Conversation not found'],
  bot_off: [409, 'The AI agent is switched off, or WhatsApp is not connected'],
  window_closed: [409, "More than 24 hours since the customer's last message"],
  already_answered: [409, "Someone answered after the customer's last message"],
  nothing_to_answer: [409, 'The customer sent nothing the AI agent can read'],
  stopped: [409, 'Stopped before a reply was sent'],
  no_answer: [409, 'The AI agent sent no reply'],
};

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const ctx = await requireApiKey(request, 'messages:send');
    const { id } = await params;
    const result = await startBotOnChat(ctx.supabase, ctx.accountId, id);
    if (result.ok) return ok({ id, outcome: result.outcome });
    const [status, message] = REFUSALS[result.reason];
    return fail(result.reason, message, status);
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
