/**
 * History loaders must return the newest transcript window, not the oldest.
 *
 * The Chippi bar has no 50-message cap, so a live conversation routinely
 * grows past the window. `order(createdAt asc).limit(50)` then hid every
 * recent turn on reload and locked the composer on a stale batch.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const messageStore = {
  rows: [] as Array<{ id: string; role: string; content: string; blocks: null; createdAt: string }>,
  ascending: true as boolean,
  limit: null as number | null,
};

function applyPostgrestWindow() {
  const sorted = [...messageStore.rows].sort((a, b) =>
    messageStore.ascending === false
      ? b.createdAt.localeCompare(a.createdAt)
      : a.createdAt.localeCompare(b.createdAt),
  );
  return messageStore.limit == null ? sorted : sorted.slice(0, messageStore.limit);
}

function makeChain() {
  const chain: Record<string, unknown> = {};
  chain.select = vi.fn(() => chain);
  chain.eq = vi.fn(() => chain);
  chain.order = vi.fn((_column: string, opts?: { ascending?: boolean }) => {
    messageStore.ascending = opts?.ascending ?? true;
    return chain;
  });
  chain.limit = vi.fn((n: number) => {
    messageStore.limit = n;
    return chain;
  });
  chain.then = (resolve: (value: { data: unknown; error: null }) => unknown, reject?: (error: unknown) => unknown) =>
    Promise.resolve({ data: applyPostgrestWindow(), error: null }).then(resolve, reject);
  return chain;
}

vi.mock('@clerk/nextjs/server', () => ({
  auth: vi.fn(async () => ({ userId: 'user_1' })),
}));

vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: vi.fn(async () => ({ allowed: true, remaining: 99 })),
}));

vi.mock('@/lib/chat/realtor-conversation-auth', () => ({
  getAuthorizedRealtorConversation: vi.fn(async () => ({
    conversation: { id: 'conv_1', spaceId: 'space_1', title: 'Follow up' },
    space: { id: 'space_1', ownerId: 'owner_1' },
    dbUser: { id: 'db_user_1' },
  })),
}));

const BROKER_CTX = {
  brokerage: { id: 'bk_own', ownerId: 'u_owner', name: 'Own Brokerage' },
  membership: { id: 'mem_1', brokerageId: 'bk_own', userId: 'u_1', role: 'broker_owner' },
  dbUserId: 'u_1',
  brokerRole: 'broker_owner',
};

vi.mock('@/lib/agent/broker-context', () => ({
  resolveBrokerContext: vi.fn(async () => BROKER_CTX),
}));

vi.mock('@/lib/chat/broker-conversation-auth', () => ({
  getAuthorizedBrokerConversation: vi.fn(async () => ({
    brokerCtx: BROKER_CTX,
    conversation: { id: 'conv_1', brokerageId: 'bk_own', title: 'Broker chat' },
  })),
}));

vi.mock('@/lib/tenant-db', () => ({
  tenantTable: vi.fn(() => makeChain()),
}));

vi.mock('@/lib/supabase', () => ({
  supabase: { from: vi.fn(() => makeChain()) },
}));

import { GET as getRealtorMessages } from '@/app/api/ai/messages/route';
import { GET as getBrokerMessages } from '@/app/api/ai/broker-messages/route';
import { CONVERSATION_TRANSCRIPT_WINDOW } from '@/lib/chat/recent-message-window';

function seedLongThread() {
  messageStore.rows = Array.from({ length: CONVERSATION_TRANSCRIPT_WINDOW + 10 }, (_, i) => {
    const n = i + 1;
    return {
      id: `m_${String(n).padStart(2, '0')}`,
      role: n % 2 === 1 ? 'user' : 'assistant',
      content: n === CONVERSATION_TRANSCRIPT_WINDOW + 10 ? 'latest answer' : `msg ${n}`,
      blocks: null,
      createdAt: `2026-01-01T00:${String(n).padStart(2, '0')}:00.000Z`,
    };
  });
  messageStore.ascending = true;
  messageStore.limit = null;
}

function req(path: string) {
  return new NextRequest(`http://localhost${path}?conversationId=conv_1`);
}

beforeEach(() => {
  seedLongThread();
});

describe('GET /api/ai/messages — newest transcript window', () => {
  it('returns the most recent 50 messages in chronological order', async () => {
    const res = await getRealtorMessages(req('/api/ai/messages'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Array<{ id: string; content: string }>;

    expect(body).toHaveLength(CONVERSATION_TRANSCRIPT_WINDOW);
    expect(body[0]?.id).toBe('m_11');
    expect(body.at(-1)?.id).toBe('m_60');
    expect(body.at(-1)?.content).toBe('latest answer');
    expect(body.map((row) => row.id)).not.toContain('m_01');
    expect(messageStore.ascending).toBe(false);
    expect(messageStore.limit).toBe(CONVERSATION_TRANSCRIPT_WINDOW);
  });
});

describe('GET /api/ai/broker-messages — newest transcript window', () => {
  it('returns the most recent 50 messages in chronological order', async () => {
    const res = await getBrokerMessages(req('/api/ai/broker-messages'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Array<{ id: string; content: string }>;

    expect(body).toHaveLength(CONVERSATION_TRANSCRIPT_WINDOW);
    expect(body[0]?.id).toBe('m_11');
    expect(body.at(-1)?.id).toBe('m_60');
    expect(body.at(-1)?.content).toBe('latest answer');
    expect(body.map((row) => row.id)).not.toContain('m_01');
    expect(messageStore.ascending).toBe(false);
    expect(messageStore.limit).toBe(CONVERSATION_TRANSCRIPT_WINDOW);
  });
});
