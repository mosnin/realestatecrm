/**
 * PATCH/DELETE /api/spaces — workspace ownership, billing-pool hijack, slug,
 * and HTTPS privacy URL.
 *
 * brokerageId routes credit spend to a brokerage pool (lib/billing/account.ts).
 * The route must only write it when the space owner has a BrokerageMembership
 * for that id. Slug changes and privacyPolicyUrl are attacker-controlled
 * strings that must be validated before the Space row is updated.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const auth = vi.fn(async () => ({ userId: 'clerk_caller' }));
const getSpaceForUser = vi.fn();
const audit = vi.fn(async () => undefined);

vi.mock('@clerk/nextjs/server', () => ({
  auth: () => auth(),
}));

vi.mock('@/lib/space', () => ({
  getSpaceForUser: (...args: unknown[]) => getSpaceForUser(...args),
}));

vi.mock('@/lib/audit', () => ({
  audit: (...args: unknown[]) => audit(...args),
}));

type TableResult = { data?: unknown; error?: unknown };

const tableQueues: Record<string, TableResult[]> = {};
const eqCalls: { table: string; column: string; value: unknown }[] = [];
const updateCalls: { table: string; payload: unknown }[] = [];
const upsertCalls: { table: string; payload: unknown }[] = [];
const deleteCalls: { table: string }[] = [];
const fromTables: string[] = [];

function seed(table: string, ...results: TableResult[]) {
  tableQueues[table] = (tableQueues[table] ?? []).concat(results);
}

function nextResult(table: string): TableResult {
  const q = tableQueues[table];
  if (q && q.length > 0) return q.shift() as TableResult;
  return { data: null, error: null };
}

function makeChain(table: string) {
  const chain: Record<string, unknown> = {};
  for (const m of ['select', 'order', 'limit', 'in', 'not', 'is', 'neq']) {
    chain[m] = vi.fn(() => chain);
  }
  chain.eq = vi.fn((column: string, value: unknown) => {
    eqCalls.push({ table, column, value });
    return chain;
  });
  chain.update = vi.fn((payload: unknown) => {
    updateCalls.push({ table, payload });
    return chain;
  });
  chain.upsert = vi.fn((payload: unknown) => {
    upsertCalls.push({ table, payload });
    return chain;
  });
  chain.delete = vi.fn(() => {
    deleteCalls.push({ table });
    return chain;
  });
  chain.maybeSingle = vi.fn(() => Promise.resolve(nextResult(table)));
  chain.single = vi.fn(() => Promise.resolve(nextResult(table)));
  (chain as { then: unknown }).then = (resolve: (v: unknown) => unknown) =>
    Promise.resolve(nextResult(table)).then(resolve);
  return chain;
}

vi.mock('@/lib/supabase', () => ({
  supabase: {
    from: vi.fn((table: string) => {
      fromTables.push(table);
      return makeChain(table);
    }),
  },
}));

import { DELETE, PATCH } from '@/app/api/spaces/route';

const CALLER_SPACE = {
  id: 'space_caller',
  slug: 'jane',
  name: 'Jane Realty',
  emoji: '🏠',
  createdAt: '2026-01-01T00:00:00.000Z',
  ownerId: 'user_owner',
};

beforeEach(() => {
  vi.clearAllMocks();
  for (const k of Object.keys(tableQueues)) delete tableQueues[k];
  eqCalls.length = 0;
  updateCalls.length = 0;
  upsertCalls.length = 0;
  deleteCalls.length = 0;
  fromTables.length = 0;
  auth.mockResolvedValue({ userId: 'clerk_caller' });
  getSpaceForUser.mockResolvedValue(CALLER_SPACE);
});

function patchReq(body: unknown) {
  return new NextRequest('http://localhost/api/spaces', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

function deleteReq(body: unknown) {
  return new NextRequest('http://localhost/api/spaces', {
    method: 'DELETE',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function eqOn(table: string, column: string) {
  return eqCalls.filter((c) => c.table === table && c.column === column);
}

function seedOwnedSpace() {
  seed('Space', { data: [CALLER_SPACE] });
}

function seedSettingsOk() {
  seed('SpaceSetting', { data: [{ spaceId: CALLER_SPACE.id }], error: null });
}

describe('PATCH /api/spaces', () => {
  it('returns 401 when signed out before Space lookup', async () => {
    auth.mockResolvedValue({ userId: null as unknown as string });

    const res = await PATCH(patchReq({ slug: 'jane', brokerageId: 'bk_victim' }));

    expect(res.status).toBe(401);
    expect(fromTables).toEqual([]);
    expect(getSpaceForUser).not.toHaveBeenCalled();
  });

  it('returns 400 for invalid JSON before Space lookup', async () => {
    const res = await PATCH(patchReq('{'));

    expect(res.status).toBe(400);
    expect(fromTables).toEqual([]);
  });

  it('rejects a non-HTTPS privacyPolicyUrl before Space lookup', async () => {
    const http = await PATCH(patchReq({ slug: 'jane', privacyPolicyUrl: 'http://evil.example/policy' }));
    expect(http.status).toBe(400);
    expect(await http.json()).toEqual({ error: 'Privacy policy URL must use HTTPS' });

    const junk = await PATCH(patchReq({ slug: 'jane', privacyPolicyUrl: 'not-a-url' }));
    expect(junk.status).toBe(400);
    expect(await junk.json()).toEqual({ error: 'Privacy policy URL is not a valid URL' });

    expect(fromTables).toEqual([]);
    expect(updateCalls).toEqual([]);
  });

  it('returns 403 when the slug is not the caller workspace and does not update', async () => {
    seed('Space', {
      data: [{ ...CALLER_SPACE, id: 'space_victim', slug: 'victim', ownerId: 'user_victim' }],
    });

    const res = await PATCH(patchReq({ slug: 'victim', name: 'Taken' }));

    expect(res.status).toBe(403);
    expect(updateCalls).toEqual([]);
    expect(upsertCalls).toEqual([]);
  });

  it('ignores brokerageId when the space owner is not a member of that brokerage', async () => {
    seedOwnedSpace();
    seed('BrokerageMembership', { data: null });
    seedSettingsOk();

    const res = await PATCH(patchReq({ slug: 'jane', brokerageId: 'bk_victim' }));

    expect(res.status).toBe(200);
    expect(updateCalls).toEqual([]);
    expect(eqOn('BrokerageMembership', 'brokerageId').map((c) => c.value)).toEqual(['bk_victim']);
    expect(eqOn('BrokerageMembership', 'userId').map((c) => c.value)).toEqual(['user_owner']);
    const setting = upsertCalls.find((c) => c.table === 'SpaceSetting');
    expect(setting?.payload).toMatchObject({ spaceId: 'space_caller' });
    expect(setting?.payload).not.toHaveProperty('brokerageId');
  });

  it('sets brokerageId only after a membership exists for the space owner', async () => {
    seedOwnedSpace();
    seed('BrokerageMembership', { data: { userId: 'user_owner' } });
    seed('Space', { data: [{ ...CALLER_SPACE, brokerageId: 'bk_real' }] });
    seedSettingsOk();

    const res = await PATCH(patchReq({ slug: 'jane', brokerageId: 'bk_real' }));

    expect(res.status).toBe(200);
    expect(updateCalls).toEqual([{ table: 'Space', payload: { brokerageId: 'bk_real' } }]);
    expect(eqOn('Space', 'slug').map((c) => c.value)).toContain('jane');
    expect(eqOn('BrokerageMembership', 'userId').map((c) => c.value)).toEqual(['user_owner']);
    const body = await res.json();
    expect(body.brokerageId).toBe('bk_real');
  });

  it('rejects an invalid or reserved newSlug before uniqueness lookup', async () => {
    seedOwnedSpace();
    seedOwnedSpace();
    seedOwnedSpace();

    const short = await PATCH(patchReq({ slug: 'jane', newSlug: 'ab' }));
    expect(short.status).toBe(400);

    const reserved = await PATCH(patchReq({ slug: 'jane', newSlug: 'admin' }));
    expect(reserved.status).toBe(400);

    const dirty = await PATCH(patchReq({ slug: 'jane', newSlug: 'New Space' }));
    expect(dirty.status).toBe(400);

    expect(updateCalls).toEqual([]);
    expect(eqCalls.filter((c) => c.table === 'Space' && c.column === 'slug' && c.value !== 'jane')).toEqual([]);
  });

  it('returns 409 when the new slug is already taken', async () => {
    seedOwnedSpace();
    seed('Space', { data: { id: 'space_other' } });

    const res = await PATCH(patchReq({ slug: 'jane', newSlug: 'taken-slug' }));

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'That slug is already taken' });
    expect(updateCalls).toEqual([]);
  });

  it('upserts only the notification fields present in the body', async () => {
    seedOwnedSpace();
    seedSettingsOk();

    const res = await PATCH(patchReq({ slug: 'jane', notifications: false }));

    expect(res.status).toBe(200);
    expect(updateCalls).toEqual([]);
    expect(upsertCalls).toHaveLength(1);
    expect(upsertCalls[0]?.payload).toEqual({
      id: expect.any(String),
      spaceId: 'space_caller',
      notifications: false,
    });
  });
});

describe('DELETE /api/spaces', () => {
  it('returns 401 when signed out', async () => {
    auth.mockResolvedValue({ userId: null as unknown as string });

    const res = await DELETE(deleteReq({ slug: 'jane' }));

    expect(res.status).toBe(401);
    expect(fromTables).toEqual([]);
    expect(deleteCalls).toEqual([]);
  });

  it('returns 403 for a foreign slug and does not delete', async () => {
    seed('Space', {
      data: [{ ...CALLER_SPACE, id: 'space_victim', slug: 'victim', ownerId: 'user_victim' }],
    });

    const res = await DELETE(deleteReq({ slug: 'victim' }));

    expect(res.status).toBe(403);
    expect(deleteCalls).toEqual([]);
    expect(audit).not.toHaveBeenCalled();
  });

  it('audits then deletes only the caller workspace slug', async () => {
    seedOwnedSpace();
    seed('Space', { data: null, error: null });

    const res = await DELETE(deleteReq({ slug: 'jane' }));

    expect(res.status).toBe(200);
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({
        actorClerkId: 'clerk_caller',
        action: 'DELETE',
        resource: 'Space',
        resourceId: 'space_caller',
        spaceId: 'space_caller',
      }),
    );
    expect(deleteCalls).toEqual([{ table: 'Space' }]);
    expect(eqOn('Space', 'slug').map((c) => c.value)).toEqual(['jane', 'jane']);
    await expect(res.json()).resolves.toEqual({ success: true });
  });
});
