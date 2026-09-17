/**
 * Public invitation token lookup + remaining accept gates.
 *
 * GET /api/invitations/[token] is unauthenticated. A guessed token used to be
 * an enumeration oracle (invitee email, role, brokerage) with no throttle, and
 * the lookup historically selected `*`. These tests lock:
 *   - invalid tokens 400 before rate-limit or DB
 *   - IP throttle `invite:token:{ip}` 429 before Invitation lookup
 *   - unknown token 404
 *   - response is the public field set only — extra columns on the row
 *     (invitedById, brokerageId, raw Brokerage) never leave the handler
 *
 * POST deny-list is covered in invitation-accept-denylist.test.ts. This file
 * locks the rest of the accept chain: auth, expiry, email match, seats,
 * already-a-member, and suspended brokerage — none of which may insert a
 * BrokerageMembership.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const { authMock, checkRateLimitMock, getClientIpMock, checkSeatCapacityMock } = vi.hoisted(
  () => ({
    authMock: vi.fn(async () => ({ userId: 'clerk_123' })),
    checkRateLimitMock: vi.fn(async () => ({ allowed: true })),
    getClientIpMock: vi.fn(() => '203.0.113.10'),
    checkSeatCapacityMock: vi.fn(async () => ({ ok: true })),
  }),
);

vi.mock('@clerk/nextjs/server', () => ({
  auth: authMock,
  currentUser: vi.fn(async () => null),
}));

vi.mock('@/lib/audit', () => ({ audit: vi.fn(async () => undefined) }));
vi.mock('@/lib/broker-notify', () => ({ notifyBroker: vi.fn(async () => undefined) }));
vi.mock('@/lib/notification-voice', () => ({
  notificationForMemberJoined: vi.fn(() => ({ title: 't', description: 'd' })),
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: checkRateLimitMock,
  getClientIp: getClientIpMock,
}));
vi.mock('@/lib/brokerage-seats', () => ({
  checkSeatCapacity: checkSeatCapacityMock,
}));
vi.mock('@/lib/billing/brokerage-seat-billing', () => ({
  syncBrokerageSeatBilling: vi.fn(() => undefined),
}));

type Terminal = { data?: unknown; error?: unknown };
const queues: Record<string, Terminal[]> = {};
const insertCalls: Array<{ table: string; values: unknown }> = [];
const updateCalls: Array<{ table: string; values: unknown }> = [];
const fromCalls: string[] = [];

function queueFor(table: string) {
  if (!queues[table]) queues[table] = [];
  return queues[table];
}

vi.mock('@/lib/supabase', () => {
  function makeChain(table: string): Record<string, unknown> {
    fromCalls.push(table);
    const q = queueFor(table);
    const terminal = q.shift() ?? { data: null, error: null };
    const chain: Record<string, unknown> = {};
    chain.select = vi.fn(() => chain);
    chain.eq = vi.fn(() => chain);
    chain.update = vi.fn((values: unknown) => {
      updateCalls.push({ table, values });
      return chain;
    });
    chain.insert = vi.fn((values: unknown) => {
      insertCalls.push({ table, values });
      return chain;
    });
    chain.upsert = vi.fn(() => chain);
    chain.maybeSingle = vi.fn(() => Promise.resolve(terminal));
    chain.single = vi.fn(() => Promise.resolve(terminal));
    chain.then = (resolve: (v: Terminal) => unknown) => Promise.resolve(terminal).then(resolve);
    return chain;
  }
  return { supabase: { from: vi.fn((table: string) => makeChain(table)) } };
});

import { GET, POST } from '@/app/api/invitations/[token]/route';

const FUTURE = () => new Date(Date.now() + 86_400_000).toISOString();
const PAST = () => new Date(Date.now() - 86_400_000).toISOString();

function getReq() {
  return new Request('http://localhost/api/invitations/tok_abc', { method: 'GET' });
}
function postReq() {
  return new Request('http://localhost/api/invitations/tok_abc', { method: 'POST' });
}
const params = (token = 'tok_abc') => Promise.resolve({ token });

beforeEach(() => {
  vi.clearAllMocks();
  for (const k of Object.keys(queues)) delete queues[k];
  insertCalls.length = 0;
  updateCalls.length = 0;
  fromCalls.length = 0;
  authMock.mockResolvedValue({ userId: 'clerk_123' });
  checkRateLimitMock.mockResolvedValue({ allowed: true });
  getClientIpMock.mockReturnValue('203.0.113.10');
  checkSeatCapacityMock.mockResolvedValue({ ok: true });
});

describe('GET /api/invitations/[token] — public lookup', () => {
  it('rejects an empty token with 400 before rate-limit or Invitation lookup', async () => {
    const res = await GET(getReq(), { params: params('') });
    expect(res.status).toBe(400);
    expect(checkRateLimitMock).not.toHaveBeenCalled();
    expect(fromCalls).toEqual([]);
  });

  it('rejects a token longer than 200 characters before rate-limit or DB', async () => {
    const res = await GET(getReq(), { params: params('t'.repeat(201)) });
    expect(res.status).toBe(400);
    expect(checkRateLimitMock).not.toHaveBeenCalled();
    expect(fromCalls).toEqual([]);
  });

  it('rate-limits token enumeration by client IP before looking up Invitation', async () => {
    checkRateLimitMock.mockResolvedValueOnce({ allowed: false });

    const res = await GET(getReq(), { params: params() });
    expect(res.status).toBe(429);
    expect(checkRateLimitMock).toHaveBeenCalledWith('invite:token:203.0.113.10', 10, 60);
    expect(fromCalls).toEqual([]);
  });

  it('returns 404 for an unknown token after the rate-limit check', async () => {
    queueFor('Invitation').push({ data: null, error: null });

    const res = await GET(getReq(), { params: params() });
    expect(res.status).toBe(404);
    expect(checkRateLimitMock).toHaveBeenCalledOnce();
    expect(fromCalls).toEqual(['Invitation']);
  });

  it('returns only public fields even when the row carries sensitive extras', async () => {
    queueFor('Invitation').push({
      data: {
        id: 'inv_1',
        status: 'pending',
        email: 'new.hire@example.com',
        roleToAssign: 'realtor_member',
        expiresAt: FUTURE(),
        brokerageId: 'brk_secret',
        invitedById: 'owner_db_secret',
        token: 'tok_abc',
        Brokerage: {
          name: 'Acme Realty',
          logoUrl: 'https://cdn.example/logo.png',
          stripeCustomerId: 'cus_secret',
        },
      },
      error: null,
    });

    const res = await GET(getReq(), { params: params() });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({
      id: 'inv_1',
      status: 'pending',
      email: 'new.hire@example.com',
      roleToAssign: 'realtor_member',
      expiresAt: expect.any(String),
      brokerageName: 'Acme Realty',
      logoUrl: 'https://cdn.example/logo.png',
    });
    expect(body).not.toHaveProperty('brokerageId');
    expect(body).not.toHaveProperty('invitedById');
    expect(body).not.toHaveProperty('token');
    expect(body).not.toHaveProperty('Brokerage');
    expect(JSON.stringify(body)).not.toContain('brk_secret');
    expect(JSON.stringify(body)).not.toContain('owner_db_secret');
    expect(JSON.stringify(body)).not.toContain('cus_secret');
  });
});

describe('POST /api/invitations/[token] — accept gates beyond deny-list', () => {
  it('returns 401 before Invitation lookup when the caller is signed out', async () => {
    authMock.mockResolvedValueOnce({ userId: null });

    const res = await POST(postReq(), { params: params() });
    expect(res.status).toBe(401);
    expect(fromCalls).toEqual([]);
    expect(insertCalls).toEqual([]);
  });

  it('rejects an oversized token with 400 after auth and does not look up Invitation', async () => {
    const res = await POST(postReq(), { params: params('t'.repeat(201)) });
    expect(res.status).toBe(400);
    expect(fromCalls).toEqual([]);
    expect(insertCalls).toEqual([]);
  });

  it('blocks an email mismatch with 403 and does not insert a membership', async () => {
    queueFor('Invitation').push({
      data: {
        id: 'inv_1',
        status: 'pending',
        email: 'invitee@example.com',
        roleToAssign: 'realtor_member',
        expiresAt: FUTURE(),
        brokerageId: 'brk_1',
        invitedById: 'owner_db',
      },
      error: null,
    });
    queueFor('Brokerage').push({ data: { id: 'brk_1', status: 'active' }, error: null });
    queueFor('User').push({ data: { id: 'user_db_1', email: 'other@example.com' }, error: null });

    const res = await POST(postReq(), { params: params() });
    expect(res.status).toBe(403);
    const json = (await res.json()) as { error: string };
    expect(json.error).toMatch(/different email/i);
    expect(insertCalls.find((c) => c.table === 'BrokerageMembership')).toBeUndefined();
  });

  it('marks an expired invite expired and returns 410 without creating a membership', async () => {
    queueFor('Invitation').push({
      data: {
        id: 'inv_expired',
        status: 'pending',
        email: 'ok@example.com',
        roleToAssign: 'realtor_member',
        expiresAt: PAST(),
        brokerageId: 'brk_1',
        invitedById: 'owner_db',
      },
      error: null,
    });

    const res = await POST(postReq(), { params: params() });
    expect(res.status).toBe(410);
    expect(updateCalls.find((c) => c.table === 'Invitation')?.values).toEqual({ status: 'expired' });
    expect(insertCalls.find((c) => c.table === 'BrokerageMembership')).toBeUndefined();
  });

  it('refuses a suspended brokerage with 403 and does not insert a membership', async () => {
    queueFor('Invitation').push({
      data: {
        id: 'inv_1',
        status: 'pending',
        email: 'ok@example.com',
        roleToAssign: 'realtor_member',
        expiresAt: FUTURE(),
        brokerageId: 'brk_1',
        invitedById: 'owner_db',
      },
      error: null,
    });
    queueFor('Brokerage').push({ data: { id: 'brk_1', status: 'suspended' }, error: null });

    const res = await POST(postReq(), { params: params() });
    expect(res.status).toBe(403);
    expect(insertCalls.find((c) => c.table === 'BrokerageMembership')).toBeUndefined();
  });

  it('is idempotent when the user is already a member — no second membership insert', async () => {
    queueFor('Invitation').push({
      data: {
        id: 'inv_1',
        status: 'pending',
        email: 'ok@example.com',
        roleToAssign: 'realtor_member',
        expiresAt: FUTURE(),
        brokerageId: 'brk_1',
        invitedById: 'owner_db',
      },
      error: null,
    });
    queueFor('Brokerage').push({ data: { id: 'brk_1', status: 'active' }, error: null });
    queueFor('User').push({ data: { id: 'user_db_1', email: 'ok@example.com' }, error: null });
    queueFor('BrokerageMembership').push({ data: { id: 'mem_existing' }, error: null });

    const res = await POST(postReq(), { params: params() });
    expect(res.status).toBe(200);
    expect(insertCalls.find((c) => c.table === 'BrokerageMembership')).toBeUndefined();
    expect(updateCalls.find((c) => c.table === 'Invitation')?.values).toEqual({ status: 'accepted' });
  });

  it('returns 402 when the brokerage is at its seat cap and does not insert a membership', async () => {
    checkSeatCapacityMock.mockResolvedValueOnce({ ok: false });
    queueFor('Invitation').push({
      data: {
        id: 'inv_1',
        status: 'pending',
        email: 'ok@example.com',
        roleToAssign: 'realtor_member',
        expiresAt: FUTURE(),
        brokerageId: 'brk_1',
        invitedById: 'owner_db',
      },
      error: null,
    });
    queueFor('Brokerage').push({ data: { id: 'brk_1', status: 'active' }, error: null });
    queueFor('User').push({ data: { id: 'user_db_1', email: 'ok@example.com' }, error: null });
    queueFor('BrokerageMembership').push({ data: null, error: null });
    queueFor('BrokerageRemoval').push({ data: null, error: null });

    const res = await POST(postReq(), { params: params() });
    expect(res.status).toBe(402);
    expect(checkSeatCapacityMock).toHaveBeenCalledWith('brk_1', 0);
    expect(insertCalls.find((c) => c.table === 'BrokerageMembership')).toBeUndefined();
  });
});
