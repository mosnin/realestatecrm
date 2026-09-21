/**
 * Custom-plugin register/list/update gates.
 *
 * IDOR (no-workspace 404, foreign PATCH/DELETE scoped 404) already lives in
 * the tenant-idor suites. These tests lock the remaining blast-radius
 * boundaries: SSRF at register/update, the 20-plugin cap, header-name
 * tokenisation, and never echoing the write-only auth secret.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

vi.mock('@/lib/api-auth', () => ({
  requireSpaceOwner: vi.fn(),
}));

const assertPublicHttpTarget = vi.fn(async () => ({ ok: true as const }));
vi.mock('@/lib/net/ssrf-guard', () => ({
  assertPublicHttpTarget: (...a: unknown[]) => assertPublicHttpTarget(...(a as [])),
}));

type TableResult = { data?: unknown; error?: unknown; count?: number };

const tableQueues: Record<string, TableResult[]> = {};
const eqCalls: { table: string; column: string; value: unknown }[] = [];
const insertCalls: { table: string; values: unknown }[] = [];
const updateCalls: { table: string; values: unknown }[] = [];
const fromTables: string[] = [];

function seed(table: string, ...results: TableResult[]) {
  tableQueues[table] = (tableQueues[table] ?? []).concat(results);
}

function nextResult(table: string): TableResult {
  const q = tableQueues[table];
  if (q && q.length > 0) return q.shift() as TableResult;
  return { data: null, error: null, count: 0 };
}

function makeChain(table: string) {
  const chain: Record<string, unknown> = {};
  for (const m of ['select', 'order', 'limit', 'in', 'delete', 'upsert', 'not', 'is', 'neq']) {
    chain[m] = vi.fn(() => chain);
  }
  chain.eq = vi.fn((column: string, value: unknown) => {
    eqCalls.push({ table, column, value });
    return chain;
  });
  chain.insert = vi.fn((values: unknown) => {
    insertCalls.push({ table, values });
    return chain;
  });
  chain.update = vi.fn((values: unknown) => {
    updateCalls.push({ table, values });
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

import { GET, POST } from '@/app/api/plugins/route';
import { PATCH } from '@/app/api/plugins/[id]/route';
import { requireSpaceOwner } from '@/lib/api-auth';

const mockRequireSpaceOwner = vi.mocked(requireSpaceOwner);

const SPACE = { id: 'space_caller', slug: 'jane', name: 'Jane', ownerId: 'u_caller' } as never;

beforeEach(() => {
  vi.clearAllMocks();
  for (const k of Object.keys(tableQueues)) delete tableQueues[k];
  eqCalls.length = 0;
  insertCalls.length = 0;
  updateCalls.length = 0;
  fromTables.length = 0;
  mockRequireSpaceOwner.mockResolvedValue({ userId: 'u_caller', space: SPACE });
  assertPublicHttpTarget.mockResolvedValue({ ok: true });
});

function jsonReq(url: string, body: unknown, method = 'POST') {
  return new NextRequest(url, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function validCreate(extra: Record<string, unknown> = {}) {
  return {
    slug: 'jane',
    name: 'mls-lookup',
    description: 'Look up comps when the realtor asks about a listing.',
    url: 'https://api.example.com/mls',
    ...extra,
  };
}

describe('POST /api/plugins', () => {
  it('returns 400 for a missing slug before auth or SSRF', async () => {
    const res = await POST(jsonReq('http://localhost/api/plugins', { name: 'mls-lookup' }));

    expect(res.status).toBe(400);
    expect(mockRequireSpaceOwner).not.toHaveBeenCalled();
    expect(assertPublicHttpTarget).not.toHaveBeenCalled();
    expect(fromTables).toEqual([]);
  });

  it('propagates requireSpaceOwner deny before SSRF or CustomPlugin', async () => {
    mockRequireSpaceOwner.mockResolvedValue(
      NextResponse.json({ error: 'Forbidden' }, { status: 403 }),
    );

    const res = await POST(jsonReq('http://localhost/api/plugins', validCreate()));

    expect(res.status).toBe(403);
    expect(assertPublicHttpTarget).not.toHaveBeenCalled();
    expect(fromTables).toEqual([]);
    expect(insertCalls).toEqual([]);
  });

  it('rejects an invalid name before SSRF or insert', async () => {
    const res = await POST(
      jsonReq('http://localhost/api/plugins', validCreate({ name: 'MLS Lookup!' })),
    );

    expect(res.status).toBe(400);
    expect(assertPublicHttpTarget).not.toHaveBeenCalled();
    expect(fromTables).toEqual([]);
    expect(insertCalls).toEqual([]);
  });

  it('rejects a short description before SSRF or insert', async () => {
    const res = await POST(
      jsonReq('http://localhost/api/plugins', validCreate({ description: 'too short' })),
    );

    expect(res.status).toBe(400);
    expect(assertPublicHttpTarget).not.toHaveBeenCalled();
    expect(insertCalls).toEqual([]);
  });

  it('rejects a URL the SSRF guard refuses and does not count or insert', async () => {
    assertPublicHttpTarget.mockResolvedValueOnce({
      ok: false,
      reason: 'private address',
    } as never);

    const res = await POST(
      jsonReq('http://localhost/api/plugins', validCreate({ url: 'http://127.0.0.1/admin' })),
    );

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(String(body.error)).toMatch(/can't be used/i);
    expect(assertPublicHttpTarget).toHaveBeenCalledWith('http://127.0.0.1/admin');
    expect(fromTables).toEqual([]);
    expect(insertCalls).toEqual([]);
  });

  it('rejects a header name that could smuggle CR/LF before insert', async () => {
    const res = await POST(
      jsonReq(
        'http://localhost/api/plugins',
        validCreate({ authHeaderName: 'X-Api\nInjected', authHeaderValue: 'sekrit' }),
      ),
    );

    expect(res.status).toBe(400);
    expect(fromTables).toEqual([]);
    expect(insertCalls).toEqual([]);
  });

  it('rejects a header name without a value (and the reverse) before insert', async () => {
    const nameOnly = await POST(
      jsonReq('http://localhost/api/plugins', validCreate({ authHeaderName: 'Authorization' })),
    );
    expect(nameOnly.status).toBe(400);

    const valueOnly = await POST(
      jsonReq('http://localhost/api/plugins', validCreate({ authHeaderValue: 'Bearer x' })),
    );
    expect(valueOnly.status).toBe(400);

    expect(insertCalls).toEqual([]);
  });

  it('returns 409 at 20 plugins and does not insert a 21st', async () => {
    seed('CustomPlugin', { count: 20 });

    const res = await POST(jsonReq('http://localhost/api/plugins', validCreate()));

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(String(body.error)).toMatch(/limit of 20/i);
    expect(fromTables).toEqual(['CustomPlugin']);
    expect(insertCalls).toEqual([]);
    expect(eqCalls.filter((c) => c.table === 'CustomPlugin' && c.column === 'spaceId').map((c) => c.value)).toEqual([
      'space_caller',
    ]);
  });

  it('inserts a space-scoped plugin and returns hasAuth without the secret', async () => {
    seed('CustomPlugin', { count: 3 });
    seed('CustomPlugin', {
      data: {
        id: 'plug_1',
        name: 'mls-lookup',
        description: 'Look up comps when the realtor asks about a listing.',
        url: 'https://api.example.com/mls',
        method: 'POST',
        enabled: true,
        createdAt: '2026-09-21T00:00:00.000Z',
      },
    });

    const res = await POST(
      jsonReq(
        'http://localhost/api/plugins',
        validCreate({ authHeaderName: 'Authorization', authHeaderValue: 'Bearer sekrit' }),
      ),
    );

    expect(res.status).toBe(201);
    expect(insertCalls).toHaveLength(1);
    expect(insertCalls[0]?.table).toBe('CustomPlugin');
    const row = insertCalls[0]?.values as {
      spaceId: string;
      name: string;
      url: string;
      method: string;
      authHeader: { name: string; value: string } | null;
    };
    expect(row).toMatchObject({
      spaceId: 'space_caller',
      name: 'mls-lookup',
      url: 'https://api.example.com/mls',
      method: 'POST',
      authHeader: { name: 'Authorization', value: 'Bearer sekrit' },
    });

    const body = await res.json();
    expect(body.plugin.hasAuth).toBe(true);
    expect(JSON.stringify(body)).not.toMatch(/sekrit/);
    expect(body.plugin.authHeader).toBeUndefined();
  });

  it('returns 409 on a duplicate name and does not leak internals', async () => {
    seed('CustomPlugin', { count: 1 });
    seed('CustomPlugin', { data: null, error: { code: '23505', message: 'duplicate key' } });

    const res = await POST(jsonReq('http://localhost/api/plugins', validCreate()));

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'You already have a plugin with that name.' });
  });
});

describe('GET /api/plugins', () => {
  it('returns 400 without a slug before auth', async () => {
    const res = await GET(new NextRequest('http://localhost/api/plugins'));

    expect(res.status).toBe(400);
    expect(mockRequireSpaceOwner).not.toHaveBeenCalled();
    expect(fromTables).toEqual([]);
  });

  it('lists plugins with hasAuth and never echoes the header value', async () => {
    seed('CustomPlugin', {
      data: [
        {
          id: 'plug_1',
          name: 'mls-lookup',
          description: 'Look up comps when the realtor asks about a listing.',
          url: 'https://api.example.com/mls',
          method: 'POST',
          authHeader: { name: 'Authorization', value: 'Bearer sekrit' },
          enabled: true,
          createdAt: '2026-09-21T00:00:00.000Z',
        },
        {
          id: 'plug_2',
          name: 'open-webhook',
          description: 'Post a note to the office Slack channel.',
          url: 'https://hooks.example.com/slack',
          method: 'POST',
          authHeader: null,
          enabled: true,
          createdAt: '2026-09-20T00:00:00.000Z',
        },
      ],
    });

    const res = await GET(new NextRequest('http://localhost/api/plugins?slug=jane'));

    expect(res.status).toBe(200);
    expect(eqCalls.filter((c) => c.column === 'spaceId').map((c) => c.value)).toEqual(['space_caller']);
    const body = await res.json();
    expect(body.plugins).toEqual([
      {
        id: 'plug_1',
        name: 'mls-lookup',
        description: 'Look up comps when the realtor asks about a listing.',
        url: 'https://api.example.com/mls',
        method: 'POST',
        hasAuth: true,
        enabled: true,
        createdAt: '2026-09-21T00:00:00.000Z',
      },
      {
        id: 'plug_2',
        name: 'open-webhook',
        description: 'Post a note to the office Slack channel.',
        url: 'https://hooks.example.com/slack',
        method: 'POST',
        hasAuth: false,
        enabled: true,
        createdAt: '2026-09-20T00:00:00.000Z',
      },
    ]);
    expect(JSON.stringify(body)).not.toMatch(/sekrit|authHeader/);
  });
});

describe('PATCH /api/plugins/[id]', () => {
  const params = { params: Promise.resolve({ id: 'plug_1' }) };

  it('rejects a URL the SSRF guard refuses and does not update', async () => {
    assertPublicHttpTarget.mockResolvedValueOnce({
      ok: false,
      reason: 'link-local address',
    } as never);

    const res = await PATCH(
      jsonReq(
        'http://localhost/api/plugins/plug_1?slug=jane',
        { url: 'http://169.254.169.254/latest/meta-data' },
        'PATCH',
      ),
      params,
    );

    expect(res.status).toBe(400);
    expect(assertPublicHttpTarget).toHaveBeenCalledWith('http://169.254.169.254/latest/meta-data');
    expect(updateCalls).toEqual([]);
    expect(fromTables).toEqual([]);
  });

  it('rejects a crafted auth header name before update', async () => {
    const res = await PATCH(
      jsonReq(
        'http://localhost/api/plugins/plug_1?slug=jane',
        { authHeaderName: 'X-Api Header', authHeaderValue: 'x' },
        'PATCH',
      ),
      params,
    );

    expect(res.status).toBe(400);
    expect(updateCalls).toEqual([]);
  });
});
