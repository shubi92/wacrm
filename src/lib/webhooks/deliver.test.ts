import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (s: string) => s,
  encrypt: (s: string) => s,
}));

// Control the SSRF guard per-test.
vi.mock('@/lib/webhooks/ssrf', () => ({
  isDeliverableUrl: vi.fn(async () => true),
}));

import { dispatchWebhookEvent, MAX_CONSECUTIVE_FAILURES } from './deliver';
import { WEBHOOK_EVENTS, type WebhookEvent } from './events';
import { isDeliverableUrl } from './ssrf';

interface Row {
  id: string;
  url: string;
  secret: string;
}
interface Calls {
  updates: { id: string; payload: Record<string, unknown> }[];
  rpcs: { name: string; args: Record<string, unknown> }[];
}

function makeDb(rows: Row[], calls: Calls) {
  const from = () => {
    let mode: 'select' | 'update' = 'select';
    let payload: Record<string, unknown> = {};
    let id: string | null = null;
    const b: Record<string, unknown> = {
      select: () => b,
      eq: (col: string, val: string) => {
        if (col === 'id') id = val;
        return b;
      },
      update: (p: Record<string, unknown>) => {
        mode = 'update';
        payload = p;
        return b;
      },
      contains: () => Promise.resolve({ data: rows, error: null }),
      then: (resolve: (v: unknown) => unknown) => {
        if (mode === 'update' && id) calls.updates.push({ id, payload });
        return resolve({ data: null, error: null });
      },
    };
    return b;
  };
  const rpc = (name: string, args: Record<string, unknown>) => {
    calls.rpcs.push({ name, args });
    return Promise.resolve({ data: null, error: null });
  };
  return { from, rpc } as unknown as SupabaseClient;
}

const emptyCalls = (): Calls => ({ updates: [], rpcs: [] });

beforeEach(() => {
  vi.mocked(isDeliverableUrl).mockResolvedValue(true);
  vi.stubGlobal('fetch', vi.fn());
});
afterEach(() => vi.unstubAllGlobals());

describe('dispatchWebhookEvent', () => {
  it('signs + POSTs (no redirect follow) and resets failure_count on success', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 } as Response);
    vi.stubGlobal('fetch', fetchMock);
    const calls = emptyCalls();

    await dispatchWebhookEvent(
      makeDb([{ id: 'a', url: 'https://a.test/hook', secret: 's1' }], calls),
      'acct-1',
      'message.received',
      { x: 1 }
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, opts] = fetchMock.mock.calls[0];
    expect(url).toBe('https://a.test/hook');
    expect(opts.redirect).toBe('manual');
    expect(opts.headers['X-Wacrm-Event']).toBe('message.received');
    expect(opts.headers['X-Wacrm-Signature']).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
    // Payload carries a dedupe id.
    expect(JSON.parse(opts.body).id).toMatch(/[0-9a-f-]{36}/);
    expect(calls.updates[0]).toMatchObject({ id: 'a', payload: { failure_count: 0 } });
    expect(calls.rpcs).toHaveLength(0);
  });

  it('stamps the time it is given, so a message sent on after the bot answered keeps its place', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 } as Response);
    vi.stubGlobal('fetch', fetchMock);
    const arrived = new Date('2026-12-28T21:30:18.250Z');

    await dispatchWebhookEvent(
      makeDb([{ id: 'a', url: 'https://a.test/hook', secret: 's1' }], emptyCalls()),
      'acct-1',
      'message.received',
      { x: 1 },
      arrived
    );

    expect(JSON.parse(fetchMock.mock.calls[0][1].body).occurred_at).toBe(arrived.toISOString());
  });

  it('records an atomic failure (RPC) when the endpoint errors', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 500 } as Response));
    const calls = emptyCalls();

    await dispatchWebhookEvent(
      makeDb([{ id: 'b', url: 'https://b.test/hook', secret: 's2' }], calls),
      'acct-1',
      'message.received',
      {}
    );

    expect(calls.rpcs[0]).toEqual({
      name: 'record_webhook_failure',
      args: { endpoint_id: 'b', max_failures: MAX_CONSECUTIVE_FAILURES },
    });
    expect(calls.updates).toHaveLength(0);
  });

  it('blocks a non-public target (SSRF guard) without fetching', async () => {
    vi.mocked(isDeliverableUrl).mockResolvedValue(false);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const calls = emptyCalls();

    await dispatchWebhookEvent(
      makeDb([{ id: 'c', url: 'https://127.0.0.1/hook', secret: 's3' }], calls),
      'acct-1',
      'message.received',
      {}
    );

    expect(fetchMock).not.toHaveBeenCalled();
    expect(calls.rpcs[0].name).toBe('record_webhook_failure');
  });

  describe('a hand-off is tried up to 3 times', () => {
    const handOff = async (fetchMock: ReturnType<typeof vi.fn>, event: WebhookEvent = 'conversation.handed_off') => {
      vi.useFakeTimers();
      try {
        vi.stubGlobal('fetch', fetchMock);
        const calls = emptyCalls();
        const started = Date.now();
        const done = dispatchWebhookEvent(
          makeDb([{ id: 'd', url: 'https://d.test/hook', secret: 's4' }], calls),
          'acct-1',
          event,
          { x: 1 }
        );
        await vi.runAllTimersAsync();
        await done;
        return { calls, waited: Date.now() - started };
      } finally {
        vi.useRealTimers();
      }
    };
    const down = { ok: false, status: 503 } as Response;
    const ok = { ok: true, status: 200 } as Response;

    it('fails twice, then succeeds: same body and id each time, counted as a success', async () => {
      const fetchMock = vi.fn().mockResolvedValueOnce(down).mockRejectedValueOnce(new Error('timeout')).mockResolvedValue(ok);
      const { calls, waited } = await handOff(fetchMock);
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(new Set(fetchMock.mock.calls.map(([, opts]) => opts.body)).size).toBe(1);
      expect(waited).toBe(4000);
      expect(calls.rpcs).toHaveLength(0);
      expect(calls.updates).toMatchObject([{ id: 'd', payload: { failure_count: 0 } }]);
    });

    it('fails three times: gives up and counts one failure', async () => {
      const fetchMock = vi.fn().mockResolvedValue(down);
      const { calls } = await handOff(fetchMock);
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(calls.rpcs.map((r) => r.name)).toEqual(['record_webhook_failure']);
      expect(calls.updates).toHaveLength(0);
    });

    it('checks the target again before every attempt', async () => {
      vi.mocked(isDeliverableUrl).mockResolvedValueOnce(true).mockResolvedValue(false);
      const fetchMock = vi.fn().mockResolvedValue(down);
      const { calls } = await handOff(fetchMock);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(calls.rpcs).toHaveLength(1);
    });

    it.each(WEBHOOK_EVENTS.filter((e) => e !== 'conversation.handed_off'))('%s stays a single attempt', async (event) => {
      const fetchMock = vi.fn().mockResolvedValue(down);
      const { calls, waited } = await handOff(fetchMock, event);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(waited).toBe(0);
      expect(calls.rpcs).toHaveLength(1);
    });
  });

  it('does nothing when no endpoints are subscribed', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const calls = emptyCalls();
    await dispatchWebhookEvent(makeDb([], calls), 'acct-1', 'message.received', {});
    expect(fetchMock).not.toHaveBeenCalled();
    expect(calls.rpcs).toHaveLength(0);
    expect(calls.updates).toHaveLength(0);
  });
});
