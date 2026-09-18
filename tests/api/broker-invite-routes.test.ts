/**
 * Behavioral tests for POST /api/broker/invite and /invite/bulk.
 *
 * These are the owner/admin invitation surfaces: a non-owner must not mint
 * admin seats, a pending/expired invite must not be confused, and seat
 * capacity must count only invites that would actually consume a seat.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

type BrokerRole = 'broker_owner' | 'broker_admin' | 'realtor_member';

const brokerCtx = {
  brokerage: { id: 'brk_1', name: 'Acme Realty' },
  membership: { role: 'broker_owner' as BrokerRole },
  dbUserId: 'u_owner',
};

const {
  requireBrokerMock,
  checkRateLimitMock,
  checkSeatCapacityMock,
  sendBrokerageInvitationMock,
  auditMock,
} = vi.hoisted(() => ({
  requireBrokerMock: vi.fn(),
  checkRateLimitMock: vi.fn(async () => ({ allowed: true })),
  checkSeatCapacityMock: vi.fn(async () => ({
    ok: true,
    usage: { plan: 'team' as const, seatLimit: 5, used: 1, members: 1, pendingInvites: 0 },
  })),
  sendBrokerageInvitationMock: vi.fn(async () => undefined),
  auditMock: vi.fn(async () => undefined),
}));

vi.mock('@clerk/nextjs/server', () => ({
  auth: vi.fn(async () => ({ userId: 'clerk_owner' })),
}));
vi.mock('@/lib/permissions', () => ({ requireBroker: requireBrokerMock }));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: checkRateLimitMock }));
vi.mock('@/lib/brokerage-seats', () => ({ checkSeatCapacity: checkSeatCapacityMock }));
vi.mock('@/lib/email', () => ({ sendBrokerageInvitation: sendBrokerageInvitationMock }));
vi.mock('@/lib/audit', () => ({ audit: auditMock }));

type Terminal = {
  data?: unknown;
  error?: { message?: string; code?: string } | null;
  count?: number | null;
};

const queues: Record<string, Terminal[]> = {};
const fromCalls: string[] = [];
const insertCalls: Array<{ table: string; values: unknown }> = [];
const eqCalls: Array<{ table: string; column: string; value: unknown }> = [];
const gtCalls: Array<{ table: string; column: string; value: unknown }> = [];

function queueFor(table: string): Terminal[] {
  if (!queues[table]) queues[table] = [];
  return queues[table];
}

function nextTerminal(table: string): Terminal {
  return queueFor(table).shift() ?? { data: null, error: null, count: 0 };
}

vi.mock('@/lib/supabase', () => {
  function makeChain(table: string): Record<string, unknown> {
    const chain: Record<string, unknown> = {};
    chain.select = vi.fn(() => chain);
    chain.in = vi.fn(() => chain);
    chain.eq = vi.fn((column: string, value: unknown) => {
      eqCalls.push({ table, column, value });
      return chain;
    });
    chain.gt = vi.fn((column: string, value: unknown) => {
      gtCalls.push({ table, column, value });
      return chain;
    });
    chain.insert = vi.fn((values: unknown) => {
      insertCalls.push({ table, values });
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

import { POST as invitePost } from '@/app/api/broker/invite/route';
import { POST as bulkPost } from '@/app/api/broker/invite/bulk/route';

function inviteReq(body: unknown, path = '/api/broker/invite'): NextRequest {
  return new NextRequest(`http://localhost${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

function seatOk() {
  return {
    ok: true as const,
    usage: { plan: 'team' as const, seatLimit: 5, used: 1, members: 1, pendingInvites: 0 },
  };
}

function seatFull() {
  return {
    ok: false as const,
    usage: { plan: 'team' as const, seatLimit: 5, used: 5, members: 5, pendingInvites: 0 },
    needed: 1,
  };
}

beforeEach(() => {
  for (const key of Object.keys(queues)) delete queues[key];
  fromCalls.length = 0;
  insertCalls.length = 0;
  eqCalls.length = 0;
  gtCalls.length = 0;
  brokerCtx.membership.role = 'broker_owner';
  requireBrokerMock.mockReset();
  requireBrokerMock.mockImplementation(async () => brokerCtx);
  checkRateLimitMock.mockReset();
  checkRateLimitMock.mockResolvedValue({ allowed: true });
  checkSeatCapacityMock.mockReset();
  checkSeatCapacityMock.mockResolvedValue(seatOk());
  sendBrokerageInvitationMock.mockReset();
  auditMock.mockReset();
});

describe('POST /api/broker/invite — auth and validation', () => {
  it('403s when requireBroker throws and does not read Invitation', async () => {
    requireBrokerMock.mockRejectedValue(new Error('Forbidden: broker access required'));

    const res = await invitePost(inviteReq({ email: 'a@x.com', roleToAssign: 'realtor_member' }));
    expect(res.status).toBe(403);
    expect(fromCalls).not.toContain('Invitation');
    expect(insertCalls).toEqual([]);
  });

  it('rejects an invalid email before rate-limit or insert', async () => {
    const res = await invitePost(inviteReq({ email: 'not-an-email', roleToAssign: 'realtor_member' }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Valid email required' });
    expect(checkRateLimitMock).not.toHaveBeenCalled();
    expect(fromCalls).not.toContain('Invitation');
  });

  it('rejects an overlong email instead of truncating it', async () => {
    const email = `${'a'.repeat(315)}@x.com`;
    expect(email.length).toBeGreaterThan(320);

    const res = await invitePost(inviteReq({ email, roleToAssign: 'realtor_member' }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Email must be 320 characters or fewer' });
    expect(fromCalls).not.toContain('Invitation');
  });

  it('rejects an invalid role instead of defaulting to realtor_member', async () => {
    const res = await invitePost(inviteReq({ email: 'a@x.com', roleToAssign: 'superadmin' }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid role' });
    expect(fromCalls).not.toContain('Invitation');
  });

  it('forbids a non-owner from inviting a broker_admin', async () => {
    brokerCtx.membership.role = 'broker_admin';

    const res = await invitePost(inviteReq({ email: 'a@x.com', roleToAssign: 'broker_admin' }));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Only the brokerage owner can invite admins' });
    expect(checkRateLimitMock).not.toHaveBeenCalled();
    expect(insertCalls.find((c) => c.table === 'Invitation')).toBeUndefined();
  });

  it('rate-limits by db user after validation and before Invitation lookup', async () => {
    checkRateLimitMock.mockResolvedValue({ allowed: false });

    const res = await invitePost(inviteReq({ email: 'a@x.com', roleToAssign: 'realtor_member' }));
    expect(res.status).toBe(429);
    expect(checkRateLimitMock).toHaveBeenCalledWith('broker:invite:u_owner', 100, 3600);
    expect(fromCalls).not.toContain('Invitation');
  });
});

describe('POST /api/broker/invite — pending cap, member, seats', () => {
  it('429s when 100 non-expired pending invites already exist', async () => {
    queueFor('Invitation').push({ count: 100, data: null });

    const res = await invitePost(inviteReq({ email: 'a@x.com', roleToAssign: 'realtor_member' }));
    expect(res.status).toBe(429);
    expect(eqCalls.filter((c) => c.table === 'Invitation' && c.column === 'brokerageId').map((c) => c.value)).toEqual([
      'brk_1',
    ]);
    expect(eqCalls.filter((c) => c.table === 'Invitation' && c.column === 'status').map((c) => c.value)).toEqual([
      'pending',
    ]);
    expect(gtCalls.filter((c) => c.table === 'Invitation' && c.column === 'expiresAt')).toHaveLength(1);
    expect(insertCalls.find((c) => c.table === 'Invitation')).toBeUndefined();
  });

  it('409s when the email already belongs to a member of this brokerage', async () => {
    queueFor('Invitation').push({ count: 2, data: null });
    queueFor('User').push({ data: { id: 'u_member' } });
    queueFor('BrokerageMembership').push({ data: { id: 'mem_1' } });

    const res = await invitePost(inviteReq({ email: 'Member@Acme.com', roleToAssign: 'realtor_member' }));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'This person is already a member of your brokerage' });
    expect(eqCalls.filter((c) => c.table === 'User' && c.column === 'email').map((c) => c.value)).toEqual([
      'member@acme.com',
    ]);
    expect(
      eqCalls.filter((c) => c.table === 'BrokerageMembership' && c.column === 'brokerageId').map((c) => c.value),
    ).toEqual(['brk_1']);
    expect(
      eqCalls.filter((c) => c.table === 'BrokerageMembership' && c.column === 'userId').map((c) => c.value),
    ).toEqual(['u_member']);
    expect(insertCalls.find((c) => c.table === 'Invitation')).toBeUndefined();
    expect(checkSeatCapacityMock).not.toHaveBeenCalled();
  });

  it('returns the existing non-expired pending invite and resends instead of inserting', async () => {
    const existing = {
      id: 'inv_existing',
      token: 'tok_existing',
      email: 'alex@acme.com',
      roleToAssign: 'realtor_member',
      brokerageId: 'brk_1',
    };
    queueFor('Invitation').push({ count: 1, data: null });
    queueFor('User').push({ data: null }); // no existing user
    queueFor('Invitation').push({ data: existing });
    queueFor('User').push({ data: { name: 'Pat Owner' } });

    const res = await invitePost(inviteReq({ email: 'alex@acme.com', roleToAssign: 'realtor_member' }));
    expect(res.status).toBe(200);
    const json = (await res.json()) as { duplicate: boolean; invitation: { id: string } };
    expect(json.duplicate).toBe(true);
    expect(json.invitation.id).toBe('inv_existing');
    expect(insertCalls.find((c) => c.table === 'Invitation')).toBeUndefined();
    expect(checkSeatCapacityMock).not.toHaveBeenCalled();
    expect(sendBrokerageInvitationMock).toHaveBeenCalledWith(
      expect.objectContaining({
        toEmail: 'alex@acme.com',
        token: 'tok_existing',
        roleToAssign: 'realtor_member',
        inviterName: 'Pat Owner',
      }),
    );
    expect(eqCalls.filter((c) => c.table === 'Invitation' && c.column === 'status').map((c) => c.value)).toEqual([
      'pending',
      'pending',
    ]);
    expect(gtCalls.filter((c) => c.table === 'Invitation' && c.column === 'expiresAt')).toHaveLength(2);
  });

  it('creates a new invite when the only matching pending row is expired (lookup miss)', async () => {
    const created = {
      id: 'inv_new',
      token: 'tok_new',
      email: 'alex@acme.com',
      roleToAssign: 'realtor_member',
    };
    queueFor('Invitation').push({ count: 1, data: null });
    queueFor('User').push({ data: null });
    queueFor('Invitation').push({ data: null }); // .gt(expiresAt) filtered the expired row out
    queueFor('User').push({ data: { name: 'Pat Owner' } });
    queueFor('Invitation').push({ data: created });

    const res = await invitePost(inviteReq({ email: 'alex@acme.com', roleToAssign: 'realtor_member' }));
    expect(res.status).toBe(201);
    expect(insertCalls.find((c) => c.table === 'Invitation')?.values).toEqual({
      brokerageId: 'brk_1',
      email: 'alex@acme.com',
      roleToAssign: 'realtor_member',
      invitedById: 'u_owner',
    });
    expect(eqCalls.filter((c) => c.table === 'Invitation' && c.column === 'status').map((c) => c.value)).toEqual([
      'pending',
      'pending',
    ]);
    expect(gtCalls.filter((c) => c.table === 'Invitation' && c.column === 'expiresAt')).toHaveLength(2);
  });

  it('402s when a genuinely new invite would exceed the seat cap', async () => {
    queueFor('Invitation').push({ count: 1, data: null });
    queueFor('User').push({ data: null });
    queueFor('Invitation').push({ data: null });
    checkSeatCapacityMock.mockResolvedValue(seatFull());

    const res = await invitePost(inviteReq({ email: 'new@acme.com', roleToAssign: 'realtor_member' }));
    expect(res.status).toBe(402);
    const json = (await res.json()) as { code: string };
    expect(json.code).toBe('seat_limit');
    expect(checkSeatCapacityMock).toHaveBeenCalledWith('brk_1', 1);
    expect(insertCalls.find((c) => c.table === 'Invitation')).toBeUndefined();
    expect(sendBrokerageInvitationMock).not.toHaveBeenCalled();
  });

  it('201s a new owner-issued admin invite scoped to the caller brokerage', async () => {
    const created = {
      id: 'inv_admin',
      token: 'tok_admin',
      email: 'admin@acme.com',
      roleToAssign: 'broker_admin',
    };
    queueFor('Invitation').push({ count: 0, data: null });
    queueFor('User').push({ data: null });
    queueFor('Invitation').push({ data: null });
    queueFor('User').push({ data: { name: 'Pat Owner', email: 'pat@acme.com' } });
    queueFor('Invitation').push({ data: created });

    const res = await invitePost(inviteReq({ email: '  Admin@Acme.com  ', roleToAssign: 'broker_admin' }));
    expect(res.status).toBe(201);
    expect(insertCalls.find((c) => c.table === 'Invitation')?.values).toEqual({
      brokerageId: 'brk_1',
      email: 'admin@acme.com',
      roleToAssign: 'broker_admin',
      invitedById: 'u_owner',
    });
    expect(sendBrokerageInvitationMock).toHaveBeenCalledWith(
      expect.objectContaining({
        toEmail: 'admin@acme.com',
        token: 'tok_admin',
        roleToAssign: 'broker_admin',
        brokerageName: 'Acme Realty',
      }),
    );
  });
});

describe('POST /api/broker/invite/bulk — batch gates', () => {
  it('403s when requireBroker throws', async () => {
    requireBrokerMock.mockRejectedValue(new Error('Forbidden'));
    const res = await bulkPost(inviteReq({ entries: [{ email: 'a@x.com' }] }, '/api/broker/invite/bulk'));
    expect(res.status).toBe(403);
    expect(fromCalls).not.toContain('Invitation');
  });

  it('400s an empty batch before rate-limit', async () => {
    const res = await bulkPost(inviteReq({ entries: [] }, '/api/broker/invite/bulk'));
    expect(res.status).toBe(400);
    expect(checkRateLimitMock).not.toHaveBeenCalled();
  });

  it('400s more than 50 entries before rate-limit', async () => {
    const entries = Array.from({ length: 51 }, (_, i) => ({ email: `u${i}@x.com` }));
    const res = await bulkPost(inviteReq({ entries }, '/api/broker/invite/bulk'));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Max 50 invitations per batch' });
    expect(checkRateLimitMock).not.toHaveBeenCalled();
  });

  it('consumes one shared invite token per entry and 429s before Invitation lookup', async () => {
    checkRateLimitMock
      .mockResolvedValueOnce({ allowed: true })
      .mockResolvedValueOnce({ allowed: true })
      .mockResolvedValueOnce({ allowed: false });

    const res = await bulkPost(
      inviteReq(
        {
          entries: [{ email: 'a@x.com' }, { email: 'b@x.com' }, { email: 'c@x.com' }],
        },
        '/api/broker/invite/bulk',
      ),
    );
    expect(res.status).toBe(429);
    expect(checkRateLimitMock).toHaveBeenCalledTimes(3);
    expect(checkRateLimitMock).toHaveBeenCalledWith('broker:invite:u_owner', 100, 3600);
    expect(fromCalls).not.toContain('Invitation');
  });

  it('rejects an invalid explicit role per row instead of defaulting to realtor_member', async () => {
    queueFor('Invitation').push({ count: 0, data: null }); // pending capacity
    queueFor('User').push({ data: { name: 'Pat' } }); // inviter only — invalid role is not a seat candidate

    const res = await bulkPost(
      inviteReq({ entries: [{ email: 'a@x.com', role: 'superadmin' }] }, '/api/broker/invite/bulk'),
    );
    expect(res.status).toBe(201);
    const json = (await res.json()) as {
      sent: number;
      errors: number;
      results: Array<{ email: string; status: string; error?: string }>;
    };
    expect(json.sent).toBe(0);
    expect(json.errors).toBe(1);
    expect(json.results[0]).toEqual({ email: 'a@x.com', status: 'error', error: 'Invalid role' });
    expect(insertCalls.find((c) => c.table === 'Invitation')).toBeUndefined();
    expect(checkSeatCapacityMock).not.toHaveBeenCalled();
  });

  it('rejects an overlong email per row instead of truncating', async () => {
    const email = `${'a'.repeat(315)}@x.com`;
    queueFor('Invitation').push({ count: 0, data: null });
    queueFor('User').push({ data: { name: 'Pat' } });

    const res = await bulkPost(inviteReq({ entries: [{ email }] }, '/api/broker/invite/bulk'));
    expect(res.status).toBe(201);
    const json = (await res.json()) as { results: Array<{ status: string; error?: string }> };
    expect(json.results[0]?.status).toBe('error');
    expect(json.results[0]?.error).toMatch(/320/);
    expect(insertCalls.find((c) => c.table === 'Invitation')).toBeUndefined();
  });

  it('checks seat capacity against only syntactically valid new emails', async () => {
    queueFor('Invitation').push({ count: 0, data: null });
    // Promise.all: User.in + Invitation.in
    queueFor('User').push({
      data: [
        { id: 'u_member', email: 'member@acme.com' },
        { id: 'u_new', email: 'new@acme.com' },
      ],
    });
    queueFor('Invitation').push({ data: [{ email: 'pending@acme.com' }] });
    queueFor('BrokerageMembership').push({ data: [{ userId: 'u_member' }] });
    checkSeatCapacityMock.mockResolvedValue(seatFull());

    const res = await bulkPost(
      inviteReq(
        {
          entries: [
            { email: 'not-an-email' },
            { email: 'member@acme.com' },
            { email: 'pending@acme.com' },
            { email: 'new@acme.com' },
            { email: 'new@acme.com' },
          ],
        },
        '/api/broker/invite/bulk',
      ),
    );
    expect(res.status).toBe(402);
    expect(checkSeatCapacityMock).toHaveBeenCalledWith('brk_1', 1);
    expect(insertCalls.find((c) => c.table === 'Invitation')).toBeUndefined();
    expect(
      eqCalls.filter((c) => c.table === 'Invitation' && c.column === 'brokerageId').map((c) => c.value),
    ).toEqual(['brk_1', 'brk_1']);
    expect(eqCalls.filter((c) => c.table === 'Invitation' && c.column === 'status').map((c) => c.value)).toEqual([
      'pending',
      'pending',
    ]);
    expect(
      eqCalls.filter((c) => c.table === 'BrokerageMembership' && c.column === 'brokerageId').map((c) => c.value),
    ).toEqual(['brk_1']);
    expect(gtCalls.filter((c) => c.table === 'Invitation' && c.column === 'expiresAt')).toHaveLength(2);
  });

  it('records a per-row error when a non-owner tries to invite an admin', async () => {
    brokerCtx.membership.role = 'broker_admin';
    queueFor('Invitation').push({ count: 0, data: null });
    queueFor('User').push({ data: [] });
    queueFor('Invitation').push({ data: [] });
    queueFor('User').push({ data: { name: 'Admin' } });

    const res = await bulkPost(
      inviteReq({ entries: [{ email: 'a@x.com', role: 'broker_admin' }] }, '/api/broker/invite/bulk'),
    );
    expect(res.status).toBe(201);
    const json = (await res.json()) as { results: Array<{ status: string; error?: string }> };
    expect(json.results[0]).toEqual({
      email: 'a@x.com',
      status: 'error',
      error: 'Only the owner can invite admins',
    });
    expect(insertCalls.find((c) => c.table === 'Invitation')).toBeUndefined();
  });

  it('treats an expired pending invite as absent and inserts a new row', async () => {
    const created = { id: 'inv_bulk', token: 'tok_bulk', email: 'fresh@acme.com' };
    queueFor('Invitation').push({ count: 0, data: null });
    queueFor('User').push({ data: [] });
    queueFor('Invitation').push({ data: [] }); // precheck .gt(expiresAt) miss
    queueFor('User').push({ data: { name: 'Pat' } });
    queueFor('User').push({ data: null }); // per-row existing user
    queueFor('Invitation').push({ data: null }); // per-row pending .gt miss
    queueFor('Invitation').push({ data: created });

    const res = await bulkPost(
      inviteReq({ entries: [{ email: 'fresh@acme.com' }] }, '/api/broker/invite/bulk'),
    );
    expect(res.status).toBe(201);
    const json = (await res.json()) as { sent: number; results: Array<{ status: string }> };
    expect(json.sent).toBe(1);
    expect(json.results[0]?.status).toBe('sent');
    expect(insertCalls.find((c) => c.table === 'Invitation')?.values).toEqual({
      brokerageId: 'brk_1',
      email: 'fresh@acme.com',
      roleToAssign: 'realtor_member',
      invitedById: 'u_owner',
    });
    expect(eqCalls.filter((c) => c.table === 'Invitation' && c.column === 'status').map((c) => c.value)).toEqual([
      'pending',
      'pending',
      'pending',
    ]);
    expect(gtCalls.filter((c) => c.table === 'Invitation' && c.column === 'expiresAt')).toHaveLength(3);
    expect(sendBrokerageInvitationMock).toHaveBeenCalledWith(
      expect.objectContaining({ toEmail: 'fresh@acme.com', token: 'tok_bulk' }),
    );
  });
});
