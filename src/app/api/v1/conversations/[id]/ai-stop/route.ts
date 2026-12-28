// ============================================================
// POST /api/v1/conversations/{id}/ai-stop — a person stops the AI agent
// on one conversation for 24 hours (scope: messages:send). A reply it
// is still writing is not sent. Sends nothing; safe to repeat.
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { stopBotOnChat } from '@/lib/ai/start-chat';

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const ctx = await requireApiKey(request, 'messages:send');
    const { id } = await params;
    if (!(await stopBotOnChat(ctx.supabase, ctx.accountId, id))) {
      return fail('not_found', 'Conversation not found', 404);
    }
    return ok({ id, stopped: true });
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
