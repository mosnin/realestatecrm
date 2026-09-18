/**
 * Behavioral tests for POST /api/broker/join — the shareable join-code path.
 *
 * This is the anonymous-code admission surface. A regression here silently
 * re-admits a fired agent, walks past the paid seat cap, or steals another
 * brokerage's intake workspace. The data layer is mocked; these assert the
 * route's gates, scoping, and write side-effects.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

const {
  requireAuthMock,
  checkRateLimitMock,
  checkSeatCapacityMock,
  syncBrokerageSeatBillingMock,
  notifyBrokerMock,
  auditMock,
} = vi.hoisted(() => ({
  requireAuthMock: vi.fn(async () => ({ userId: 'clerk_joiner' })),
  checkRateLimitMock: vi.fn(async () => ({ allowed: true })),
  checkSeatCapacityMock: vi.fn(async () => ({
    ok: true,
    usage: { plan: 'team' as const, seatLimit: 5, used: 1, members: 1, pendingInvites: 0 },
  })),
  syncBrokerageSeatBillingMock: vi.fn(() => undefined),
  notifyBrokerMock: vi.fn(async () => undefined),
  auditMock: vi.fn(async () => undefined),
}));

vi.mock('@/lib/api-auth', () => ({ requireAuth: requireAuthMock }));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: checkRateLimitMock }));
vi.mock('@/lib/brokerage-seats', () => ({ checkSeatCapacity: checkSeatCapacityMock }));
vi.mock('@/lib/billing/brokerage-seat-billing', () => ({
  syncBrokerageSeatBilling: syncBrokerageSeatBillingMock,
}));
vi.mock('@/lib/broker-notify', () => ({ notifyBroker: notifyBrokerMock }));
vi.mock('@/lib/audit', () => ({ audit: auditMock }));

type Terminal = {
  data?: unknown;
  error?: { message?: string; code?: string } | null;
  count?: number | null;
};

const queues: Record<string, Terminal[]> = {};
const fromCalls: string[] = [];
const insertCalls: Array<{ table: string; values: unknown }> = [];
const updateCalls: Array<{ table: string; payload: unknown }> = [];
const eqCalls: Array<{ table: string; column: string; value: unknown }> = [];
const isCalls: Array<{ table: string; column: string; value: unknown }> = [];

function queueFor(table: string): Terminal[] {
  if (!queues[table]) queues[table] = [];
  return queues[table];
}

function nextTerminal(table: string): Terminal {
  return queueFor(table).shift() ?? { data: null, error: null };
}

vi.mock('@/lib/supabase', () => {
  function makeChain(table: string): Record<string, unknown> {
    const chain: Record<string, unknown> = {};
    chain.select = vi.fn(() => chain);
    chain.in = vi.fn(() => chain);
    chain.gt = vi.fn(() => chain);
    chain.eq = vi.fn((column: string, value: unknown) => {
      eqCalls.push({ table, column, value });
      return chain;
    });
    chain.is = vi.fn((column: string, value: unknown) => {
      isCalls.push({ table, column, value });
      return chain;
    });
    chain.insert = vi.fn((values: unknown) => {
      insertCalls.push({ table, values });
      return chain;
    });
    chain.update = vi.fn((payload: unknown) => {
      updateCalls.push({ table, payload });
      return chain;
    });
    chain.maybeSingle = vi.fn(() => Promise.resolve(nextTerminal(table)));
    chain.single = vi.fn(() => Promise.resolve(nextTerminal(table)));
    chain.then = (resolve: (v: Terminal) => unknown, reject?: (e: unknown) => unknown) =>
      Promise.resolve(nextTerminal(table)).then(resolve, reject);
    return chain;
  }
  return {
    supabase: {
      from: vi.fn((table: string) => {
        fromCalls.push(table);
        return makeChain(table);
      }),
    },
  };
});

import { POST } from '@/app/api/broker/join/route';

function req(body: unknown, headers: Record<string, string> = {}): NextRequest {
  const init: { method: string; headers: Record<string, string>; body?: string } = {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
  };
  if (body !== undefined) {
    init.body = typeof body === 'string' ? body : JSON.stringify(body);
  }
  return new NextRequest('http://localhost/api/broker/join', init);
}

function queueOnboardedUser(id = 'u_joiner'): void {
  queueFor('User').push({ data: { id, onboard: true } });
}

function queueBrokerage(overrides: { id?: string; name?: string; status?: string } = {}): void {
  queueFor('Brokerage').push({
    data: {
      id: overrides.id ?? 'brk_1',
      name: overrides.name ?? 'Acme Realty',
      status: overrides.status ?? 'active',
    },
  });
}

/** Membership miss + deny-list miss + insert + optional Space adopt + email lookup. */
function queueJoinWritePath(space: { id: string; brokerageId: string | null } | null): void {
  queueFor('BrokerageMembership').push({ data: null });
  queueFor('BrokerageRemoval').push({ data: null });
  queueFor('BrokerageMembership').push({ data: null, error: null });
  queueFor('Space').push({ data: space });
  if (space && !space.brokerageId) {
    queueFor('Space').push({ data: null, error: null });
  }
  queueFor('User').push({ data: { email: 'joiner@example.com' } });
}

beforeEach(() => {
  for (const key of Object.keys(queues)) delete queues[key];
  fromCalls.length = 0;
  insertCalls.length = 0;
  updateCalls.length = 0;
  eqCalls.length = 0;
  isCalls.length = 0;
  requireAuthMock.mockReset();
  requireAuthMock.mockResolvedValue({ userId: 'clerk_joiner' });
  checkRateLimitMock.mockReset();
  checkRateLimitMock.mockResolvedValue({ allowed: true });
  checkSeatCapacityMock.mockReset();
  checkSeatCapacityMock.mockResolvedValue({
    ok: true,
    usage: { plan: 'team', seatLimit: 5, used: 1, members: 1, pendingInvites: 0 },
  });
  syncBrokerageSeatBillingMock.mockReset();
  notifyBrokerMock.mockReset();
  auditMock.mockReset();
});

describe('POST /api/broker/join — auth and rate limit', () => {
  it('returns requireAuth 401 before rate-limit or brokerage lookup', async () => {
    requireAuthMock.mockResolvedValue(NextResponse.json({ error: 'Unauthorized' }, { status: 401 }));

    const res = await POST(req({ code: 'ACME-1' }));
    expect(res.status).toBe(401);
    expect(checkRateLimitMock).not.toHaveBeenCalled();
    expect(fromCalls).not.toContain('Brokerage');
    expect(insertCalls).toEqual([]);
  });

  it('returns requireAuth 403 before rate-limit so a blocked session cannot reach join-code lookup', async () => {
    requireAuthMock.mockResolvedValue(
      NextResponse.json(
        { error: 'Your access has been revoked by your brokerage.', code: 'offboarded' },
        { status: 403 },
      ),
    );

    const res = await POST(req({ code: 'ACME-1' }));
    expect(res.status).toBe(403);
    expect(checkRateLimitMock).not.toHaveBeenCalled();
    expect(fromCalls).not.toContain('Brokerage');
    expect(insertCalls.find((c) => c.table === 'BrokerageMembership')).toBeUndefined();
  });

  it('rate-limits by clerk user before any User or Brokerage lookup', async () => {
    checkRateLimitMock.mockResolvedValue({ allowed: false });

    const res = await POST(req({ code: 'ACME-1' }));
    expect(res.status).toBe(429);
    expect(checkRateLimitMock).toHaveBeenCalledWith('broker:join:clerk_joiner', 10, 3600);
    expect(fromCalls).not.toContain('User');
    expect(fromCalls).not.toContain('Brokerage');
  });
});

describe('POST /api/broker/join — code validation', () => {
  it('rejects a missing code with 400 and does not look up Brokerage', async () => {
    const res = await POST(req({}));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invite code required' });
    expect(fromCalls).not.toContain('Brokerage');
  });

  it('rejects a code longer than 64 characters before lookup', async () => {
    const res = await POST(req({ code: 'A'.repeat(65) }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid invite code' });
    expect(fromCalls).not.toContain('Brokerage');
  });

  it('rejects characters outside A-Z0-9_- before lookup', async () => {
    const res = await POST(req({ code: 'ACME!' }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid invite code' });
    expect(fromCalls).not.toContain('Brokerage');
  });

  it('normalizes whitespace and case before the joinCode lookup', async () => {
    queueOnboardedUser();
    queueBrokerage();
    queueJoinWritePath(null);

    const res = await POST(req({ code: '  acme-1  ' }));
    expect(res.status).toBe(201);
    expect(eqCalls.find((c) => c.table === 'User' && c.column === 'clerkId')?.value).toBe('clerk_joiner');
    expect(eqCalls.find((c) => c.table === 'Brokerage' && c.column === 'joinCode')?.value).toBe('ACME-1');
  });
});

describe('POST /api/broker/join — user and brokerage gates', () => {
  it('404s when the authenticated clerk user has no User row', async () => {
    queueFor('User').push({ data: null });

    const res = await POST(req({ code: 'ACME-1' }));
    expect(res.status).toBe(404);
    expect(fromCalls).not.toContain('Brokerage');
    expect(insertCalls).toEqual([]);
  });

  it('403s before brokerage lookup when the user has not finished onboarding', async () => {
    queueFor('User').push({ data: { id: 'u_joiner', onboard: false } });

    const res = await POST(req({ code: 'ACME-1' }));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Complete onboarding before joining a brokerage' });
    expect(fromCalls).not.toContain('Brokerage');
  });

  it('404s an unknown code without inserting a membership', async () => {
    queueOnboardedUser();
    queueFor('Brokerage').push({ data: null });

    const res = await POST(req({ code: 'NOPE-1' }));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Invalid invite code' });
    expect(insertCalls.find((c) => c.table === 'BrokerageMembership')).toBeUndefined();
    expect(checkSeatCapacityMock).not.toHaveBeenCalled();
  });

  it('403s a suspended brokerage without inserting a membership', async () => {
    queueOnboardedUser();
    queueBrokerage({ status: 'suspended' });

    const res = await POST(req({ code: 'ACME-1' }));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'This brokerage is currently suspended' });
    expect(insertCalls.find((c) => c.table === 'BrokerageMembership')).toBeUndefined();
    expect(notifyBrokerMock).not.toHaveBeenCalled();
  });
});

describe('POST /api/broker/join — membership, deny-list, seats', () => {
  it('returns 200 alreadyMember without a second insert', async () => {
    queueOnboardedUser();
    queueBrokerage();
    queueFor('BrokerageMembership').push({ data: { id: 'mem_1', role: 'realtor_member' } });

    const res = await POST(req({ code: 'ACME-1' }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ brokerageName: 'Acme Realty', alreadyMember: true });
    expect(insertCalls.find((c) => c.table === 'BrokerageMembership')).toBeUndefined();
    expect(checkSeatCapacityMock).not.toHaveBeenCalled();
    expect(fromCalls).not.toContain('BrokerageRemoval');
    expect(
      eqCalls.filter((c) => c.table === 'BrokerageMembership' && c.column === 'brokerageId').map((c) => c.value),
    ).toEqual(['brk_1']);
    expect(
      eqCalls.filter((c) => c.table === 'BrokerageMembership' && c.column === 'userId').map((c) => c.value),
    ).toEqual(['u_joiner']);
  });

  it('403s a removed user and does not recreate the membership', async () => {
    queueOnboardedUser();
    queueBrokerage();
    queueFor('BrokerageMembership').push({ data: null });
    queueFor('BrokerageRemoval').push({ data: { brokerageId: 'brk_1' } });

    const res = await POST(req({ code: 'ACME-1' }));
    expect(res.status).toBe(403);
    const json = (await res.json()) as { error: string };
    expect(json.error).toMatch(/removed/i);
    expect(insertCalls.find((c) => c.table === 'BrokerageMembership')).toBeUndefined();
    expect(checkSeatCapacityMock).not.toHaveBeenCalled();
    expect(notifyBrokerMock).not.toHaveBeenCalled();
    expect(eqCalls.filter((c) => c.table === 'BrokerageRemoval' && c.column === 'brokerageId').map((c) => c.value)).toEqual([
      'brk_1',
    ]);
    expect(eqCalls.filter((c) => c.table === 'BrokerageRemoval' && c.column === 'userId').map((c) => c.value)).toEqual([
      'u_joiner',
    ]);
  });

  it('402s when the brokerage is at its seat cap and does not insert', async () => {
    queueOnboardedUser();
    queueBrokerage();
    queueFor('BrokerageMembership').push({ data: null });
    queueFor('BrokerageRemoval').push({ data: null });
    checkSeatCapacityMock.mockResolvedValue({
      ok: false,
      usage: { plan: 'team', seatLimit: 5, used: 5, members: 5, pendingInvites: 0 },
      needed: 1,
    });

    const res = await POST(req({ code: 'ACME-1' }));
    expect(res.status).toBe(402);
    expect(checkSeatCapacityMock).toHaveBeenCalledWith('brk_1', 1);
    expect(insertCalls.find((c) => c.table === 'BrokerageMembership')).toBeUndefined();
    expect(notifyBrokerMock).not.toHaveBeenCalled();
  });

  it('treats a duplicate-key membership insert as already-member 200', async () => {
    queueOnboardedUser();
    queueBrokerage();
    queueFor('BrokerageMembership').push({ data: null });
    queueFor('BrokerageRemoval').push({ data: null });
    queueFor('BrokerageMembership').push({
      data: null,
      error: { code: '23505', message: 'duplicate key value violates unique constraint' },
    });

    const res = await POST(req({ code: 'ACME-1' }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ brokerageName: 'Acme Realty', alreadyMember: true });
    expect(notifyBrokerMock).not.toHaveBeenCalled();
    expect(syncBrokerageSeatBillingMock).not.toHaveBeenCalled();
  });

  it('500s a non-duplicate membership insert failure without billing or notify', async () => {
    queueOnboardedUser();
    queueBrokerage();
    queueFor('BrokerageMembership').push({ data: null });
    queueFor('BrokerageRemoval').push({ data: null });
    queueFor('BrokerageMembership').push({
      data: null,
      error: { code: '57014', message: 'statement timeout' },
    });

    const res = await POST(req({ code: 'ACME-1' }));
    expect(res.status).toBe(500);
    expect(notifyBrokerMock).not.toHaveBeenCalled();
    expect(syncBrokerageSeatBillingMock).not.toHaveBeenCalled();
  });
});

describe('POST /api/broker/join — write path and space adopt', () => {
  it('inserts realtor_member, bills, notifies, and 201s', async () => {
    queueOnboardedUser();
    queueBrokerage();
    queueJoinWritePath(null);

    const res = await POST(req({ code: 'ACME-1' }));
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ brokerageName: 'Acme Realty' });

    const membership = insertCalls.find((c) => c.table === 'BrokerageMembership');
    expect(membership?.values).toEqual({
      brokerageId: 'brk_1',
      userId: 'u_joiner',
      role: 'realtor_member',
    });
    expect(checkSeatCapacityMock).toHaveBeenCalledWith('brk_1', 1);
    expect(syncBrokerageSeatBillingMock).toHaveBeenCalledWith('brk_1');
    expect(notifyBrokerMock).toHaveBeenCalledWith(
      expect.objectContaining({
        brokerageId: 'brk_1',
        type: 'member_joined',
        metadata: { userId: 'u_joiner', method: 'join_code' },
      }),
    );
    expect(auditMock).toHaveBeenCalled();
  });

  it('adopts an unlinked Space with a race-safe brokerageId IS NULL update', async () => {
    queueOnboardedUser();
    queueBrokerage();
    queueJoinWritePath({ id: 'sp_1', brokerageId: null });

    const res = await POST(req({ code: 'ACME-1' }));
    expect(res.status).toBe(201);

    expect(eqCalls.filter((c) => c.table === 'Space' && c.column === 'ownerId').map((c) => c.value)).toEqual([
      'u_joiner',
    ]);
    expect(updateCalls.filter((c) => c.table === 'Space')).toEqual([
      { table: 'Space', payload: { brokerageId: 'brk_1' } },
    ]);
    expect(eqCalls.filter((c) => c.table === 'Space' && c.column === 'id').map((c) => c.value)).toEqual(['sp_1']);
    expect(isCalls).toEqual([{ table: 'Space', column: 'brokerageId', value: null }]);
  });

  it('does not overwrite a Space already linked to another brokerage', async () => {
    queueOnboardedUser();
    queueBrokerage();
    queueJoinWritePath({ id: 'sp_1', brokerageId: 'brk_other' });

    const res = await POST(req({ code: 'ACME-1' }));
    expect(res.status).toBe(201);
    expect(updateCalls.filter((c) => c.table === 'Space')).toEqual([]);
    expect(isCalls).toEqual([]);
  });
});
